import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeKV, makeEnv, apiRequest } from './helpers/mockKV.js';
import { makeMailboxNamespace, makeDOEnv } from './helpers/mockDO.js';
import {
  mailboxStore, mailboxStoreForKey, eraseMailboxes,
  handleMsgSend, handleMsgPoll, handleSealedSend, handleSealedPoll, handleSealedAck,
} from '../_worker.js';

// Stage-1 step 2 (2026-11-13): the Durable Object backend behind the same
// MailboxStore surface. These tests pin: the store contract against the DO
// implementation (real MailboxDO class on in-memory storage), drain
// migration from KV on first access, backend selection (flag + binding,
// KV default, KV fallback), and the queue handlers running unchanged
// against the DO backend — the plan's "suite must pass on both backends"
// requirement at the layers this step touches.
beforeEach(() => {
  globalThis._msgDedup = new Map();
  globalThis._sealedDedup = new Map();
});

const req = (b) => apiRequest('/api/x', b);

describe.each([['KV', makeEnv], ['Durable Object', makeDOEnv]])('%s scoped sealed receipts', (_, createEnv) => {
  const id = 'shared001';
  const send = (env, envelope) => handleSealedSend({ to: id, envelope }, env, req({}));
  const poll = async env => (await handleSealedPoll({ id, ackMode: 'ids' }, env, req({}))).json();
  const ack = (env, ackIds) => handleSealedAck({ id, ackMode: 'ids', ackIds }, env, req({}));

  it('keeps new mail when the first device confirms after a second device polls', async () => {
    const env = createEnv();
    await send(env, 'first');
    const a = await poll(env);
    await send(env, 'next');
    const b = await poll(env);
    expect(b.messages.map(m => m.envelope)).toEqual(['first', 'next']);
    const ids = a.messages.map(m => m.ackId);
    expect((await ack(env, ids)).status).toBe(200);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['next']);
    expect(b.messages[0].ackId).toBe(ids[0]);
    expect((await (await ack(env, ids)).json()).kept).toBe(1);
    await send(env, 'third');
    await ack(env, b.messages.map(m => m.ackId));
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['third']);
  });

  it('keeps only unconfirmed rows even for pre-upgrade entries with equal timestamps', async () => {
    const env = createEnv();
    const store = mailboxStore(env, 'sealed', id);
    await store.writeQueue(JSON.stringify(['left', 'middle', 'right'].map(envelope => ({ envelope, ts: 7 }))), 300);
    const { messages } = await poll(env);
    expect(new Set(messages.map(m => m.ackId)).size).toBe(3);
    const ids = [messages[0].ackId, messages[2].ackId];
    expect((await (await ack(env, ids)).json()).kept).toBe(1);
    expect((await poll(env)).messages).toEqual([messages[1]]);
    expect((await (await ack(env, [messages[1].ackId])).json()).kept).toBe(0);
    expect(await store.readQueue()).toBeNull();
  });

  it('rejects an invalid receipt without falling back to legacy deletion', async () => {
    const env = createEnv();
    await send(env, 'keep');
    const { messages } = await poll(env);
    for (const ids of [undefined, null, [], 'bad', ['bad'], Array(101).fill('a'.repeat(32))]) {
      expect((await ack(env, ids)).status).toBe(400);
    }
    expect((await handleSealedAck({ id, ackIds: [] }, env, req({}))).status).toBe(400);
    expect((await poll(env)).messages).toEqual(messages);
  });

  it('does not extend a partial batch beyond the poll grace period or shorten a later deposit', async () => {
    const env = createEnv();
    const store = mailboxStore(env, 'sealed', id);
    vi.useFakeTimers();
    try {
      await send(env, 'saved');
      await send(env, 'retry');
      const { messages } = await poll(env);
      vi.advanceTimersByTime(10000);
      await ack(env, [messages[0].ackId]);
      vi.advanceTimersByTime(289000);
      expect(JSON.parse(await store.readQueue()).q.map(m => m.envelope)).toEqual(['retry']);
      vi.advanceTimersByTime(1000);
      expect(await store.readQueue()).toBeNull();
      await send(env, 'before');
      const before = await poll(env);
      await send(env, 'later');
      await ack(env, [before.messages[0].ackId]);
      vi.advanceTimersByTime(301000);
      expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['later']);
    } finally { vi.useRealTimers(); }
  });

  it('a scoped poll does not enlarge an old client’s pending confirmation', async () => {
    const env = createEnv();
    await send(env, 'old');
    const legacy = await (await handleSealedPoll({ id }, env, req({}))).json();
    expect(legacy.messages).toEqual([{ envelope: 'old', ts: expect.any(Number) }]);
    await send(env, 'new');
    const both = await poll(env);
    expect(both.messages).toHaveLength(2);
    await handleSealedAck({ id }, env, req({}));
    // Retry the old ACK before the next poll can install a new marker.
    await handleSealedAck({ id }, env, req({}));
    expect((await poll(env)).messages).toEqual([both.messages[1]]);
  });

  it('retains the grace deadline for partial confirmations across client versions', async () => {
    const env = createEnv();
    const store = mailboxStore(env, 'sealed', id);
    vi.useFakeTimers();
    try {
      await send(env, 'one');
      await send(env, 'two');
      const { messages } = await poll(env);
      await handleSealedPoll({ id }, env, req({}));
      vi.advanceTimersByTime(10000);
      await ack(env, [messages[0].ackId]);
      vi.advanceTimersByTime(290000);
      expect((await poll(env)).messages).toEqual([]);

      await send(env, 'old');
      await handleSealedPoll({ id }, env, req({}));
      await send(env, 'new');
      await poll(env);
      vi.advanceTimersByTime(10000);
      await handleSealedAck({ id }, env, req({}));
      expect(JSON.parse(await store.readQueue()).q.map(m => m.envelope)).toEqual(['new']);
      vi.advanceTimersByTime(290000);
      expect((await poll(env)).messages).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a same-millisecond deposit after a scoped receipt removes the legacy high-water row', async () => {
    const env = createEnv();
    vi.useFakeTimers();
    try {
      await send(env, 'one');
      await send(env, 'two');
      await handleSealedPoll({ id }, env, req({}));
      const { messages } = await poll(env);
      await ack(env, [messages[1].ackId]);
      await send(env, 'three');
      await handleSealedAck({ id }, env, req({}));
      expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['three']);
    } finally { vi.useRealTimers(); }
  });

  it('preserves a racing deposit during the poll claim and ignores stale acknowledgements', async () => {
    const env = createEnv();
    const store = mailboxStore(env, 'sealed', id);
    vi.useFakeTimers();
    try {
      await store.appendQueue({ envelope: 'one' }, 604800);
      const [one] = JSON.parse(await store.readQueue()).q;
      await store.appendQueue({ envelope: 'two' }, 604800);
      await store.claimPoll(0, 300, one.ackId);
      vi.advanceTimersByTime(301000);
      expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['one', 'two']);
      for (let i = 0; i < 2; i++) {
        expect((await (await handleSealedAck({ id }, env, req({}))).json()).kept).toBe(2);
      }
      await ack(env, [one.ackId]);
      await store.appendQueue({ envelope: 'one' }, 604800);
      await ack(env, [one.ackId]);
      expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['two', 'one']);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the exact rows on a failed partial ACK and accepts the same IDs on retry', async () => {
    const env = createEnv();
    await send(env, 'saved');
    await send(env, 'waiting');
    const { messages } = await poll(env);
    const ids = [messages[0].ackId];
    const storage = env.MAILBOX_DO?.instances.get(id).state.storage ?? env.KV;
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('write failed'));
    const response = await ack(env, ids);
    expect(response.status).toBe(500);
    expect((await response.json()).code).toBe('ACK_FAILED');
    expect((await poll(env)).messages).toEqual(messages);
    expect((await (await ack(env, ids)).json()).kept).toBe(1);
  });

  it('retries a legacy confirmation with the original marker after a failed write', async () => {
    const env = createEnv();
    const store = mailboxStore(env, 'sealed', id);
    const legacy = [{ envelope: 'old', ts: 1 }, { envelope: 'new', ts: 2 }];
    await store.writeQueue(JSON.stringify(legacy), 300);
    await store.writeHwm('1', 300);
    const storage = env.MAILBOX_DO?.instances.get(id).state.storage ?? env.KV;
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('failed to commit'));
    expect((await handleSealedAck({ id }, env, req({}))).status).toBe(500);
    expect(await store.readHwm()).toBe('1');
    expect((await handleSealedAck({ id }, env, req({}))).status).toBe(200);
    expect(await store.readHwm()).toBeNull();
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['new']);
  });

  it('withholds a legacy batch if the relay cannot record its confirmation boundary', async () => {
    const env = createEnv();
    await send(env, 'old');
    const storage = env.MAILBOX_DO?.instances.get(id).state.storage ?? env.KV;
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('failed to claim'));
    const failed = await handleSealedPoll({ id }, env, req({}));
    expect(failed.status).toBe(503);
    expect((await failed.json()).messages).toBeUndefined();
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['old']);
  });

  it('withholds a legacy batch cleared by another reader before the poll claim', async () => {
    const env = createEnv();
    await send(env, 'already confirmed');
    const storage = env.MAILBOX_DO?.instances.get(id).state.storage ?? env.KV;
    const queueKey = env.MAILBOX_DO ? 'sealed:queue' : 'sealed:' + id;
    const get = storage.get.bind(storage);
    vi.spyOn(storage, 'get').mockImplementation(async key => {
      const snapshot = await get(key);
      if (key === queueKey) await storage.delete(key);
      return snapshot;
    });
    const result = await handleSealedPoll({ id }, env, req({}));
    expect(result.status).toBe(503);
    expect((await result.json()).messages).toBeUndefined();
  });
});

it('serializes overlapping confirmations and a deposit in the same Durable Object', async () => {
  const env = makeDOEnv();
  const store = mailboxStore(env, 'sealed', 'serial001');
  await store.appendQueue({ envelope: 'one' }, 300);
  await store.appendQueue({ envelope: 'two' }, 300);
  const [a, b] = JSON.parse(await store.readQueue()).q;
  await Promise.all([store.acknowledge([a.ackId]), store.appendQueue({ envelope: 'three' }, 300), store.acknowledge([b.ackId])]);
  expect(JSON.parse(await store.readQueue()).q.map(m => m.envelope)).toEqual(['three']);
});

describe('MailboxStore (DO-backed)', () => {
  it('round-trips queue, hwm and dropped through DO storage, KV untouched', async () => {
    const env = makeDOEnv();
    const mb = mailboxStore(env, 'sealed', 'user42');
    expect(mb.queueKey).toBe('sealed:user42');
    expect(await mb.writeQueue('[{"envelope":"e","ts":1}]', 7 * 24 * 3600)).toBe(true);
    expect(await mb.writeHwm('1', 300)).toBe(true);
    expect(await mb.writeDropped('2', 7 * 24 * 3600)).toBe(true);
    expect(await mb.readQueue()).toBe('[{"envelope":"e","ts":1}]');
    expect(await mb.readHwm()).toBe('1');
    expect(await mb.readDropped()).toBe('2');
    // Nothing landed in KV — the DO holds the mailbox now.
    expect(env.KV.store.size).toBe(0);
    const storage = env.MAILBOX_DO.instances.get('user42').state.storage.map;
    expect(storage.get('sealed:queue').v).toBe('[{"envelope":"e","ts":1}]');
    expect(storage.get('sealed:hwm').v).toBe('1');
    expect(storage.get('sealed:dropped').v).toBe('2');
  });

  it('both families share ONE DO instance per recipient', async () => {
    const env = makeDOEnv();
    await mailboxStore(env, 'inbox', 'user42').writeQueue('plain', 60);
    await mailboxStore(env, 'sealed', 'user42').writeQueue('sealed', 60);
    expect(env.MAILBOX_DO.instances.size).toBe(1);
    const storage = env.MAILBOX_DO.instances.get('user42').state.storage.map;
    expect(storage.get('inbox:queue').v).toBe('plain');
    expect(storage.get('sealed:queue').v).toBe('sealed');
    await mailboxStore(env, 'inbox', 'someoneelse').writeQueue('x', 60);
    expect(env.MAILBOX_DO.instances.size).toBe(2);
  });

  it('reads of absent slots return null; deletes are idempotent-true', async () => {
    const env = makeDOEnv();
    const mb = mailboxStore(env, 'inbox', 'ghost');
    expect(await mb.readQueue()).toBeNull();
    expect(await mb.readHwm()).toBeNull();
    expect(await mb.readDropped()).toBeNull();
    expect(await mb.deleteQueue()).toBe(true);
    expect(await mb.deleteHwm()).toBe(true);
    expect(await mb.deleteDropped()).toBe(true);
  });

  it('honours the caller TTL: an already-expired entry reads as absent', async () => {
    const env = makeDOEnv();
    const mb = mailboxStore(env, 'inbox', 'user42');
    await mb.writeQueue('stale', 0); // exp = now → expired on read
    expect(await mb.readQueue()).toBeNull();
    await mb.writeQueue('fresh', 3600);
    expect(await mb.readQueue()).toBe('fresh');
    await mb.writeQueue('forever'); // no TTL → no expiry recorded
    const entry = env.MAILBOX_DO.instances.get('user42').state.storage.map.get('inbox:queue');
    expect(entry.exp).toBeNull();
    expect(await mb.readQueue()).toBe('forever');
  });

  it('mailboxStoreForKey routes to the named recipient\'s DO (deletion sweep)', async () => {
    const env = makeDOEnv();
    await mailboxStore(env, 'inbox', 'peer9').writeQueue('[{"from":"x"}]', 60);
    const mb = mailboxStoreForKey(env, 'inbox:peer9');
    expect(await mb.readQueue()).toBe('[{"from":"x"}]');
    await mb.deleteQueue();
    expect(await mailboxStore(env, 'inbox', 'peer9').readQueue()).toBeNull();
  });

  it('DO failures surface as null / false, never as throws', async () => {
    const env = makeDOEnv();
    env.MAILBOX_DO = { idFromName: (n) => ({ name: n }), get: () => { throw new Error('do down'); } };
    const mb = mailboxStore(env, 'sealed', 'u1');
    expect(await mb.readQueue()).toBeNull();
    expect(await mb.writeQueue('v', 60)).toBe(false);
    expect(await mb.deleteQueue()).toBe(false);
  });
});

describe('MailboxStore backend selection', () => {
  it('defaults to KV even when the DO binding is present', async () => {
    const env = makeEnv(); // no MAILBOX_BACKEND
    env.MAILBOX_DO = makeMailboxNamespace(env);
    await mailboxStore(env, 'inbox', 'user42').writeQueue('kv-value', 60);
    expect(env.KV.store.get('inbox:user42')).toBe('kv-value');
    expect(env.MAILBOX_DO.instances.size).toBe(0);
  });

  it('falls back to KV when MAILBOX_BACKEND=do but the binding is absent', async () => {
    const env = makeEnv({ MAILBOX_BACKEND: 'do' }); // no MAILBOX_DO binding
    const mb = mailboxStore(env, 'inbox', 'user42');
    await mb.writeQueue('kv-value', 60);
    expect(env.KV.store.get('inbox:user42')).toBe('kv-value');
    expect(await mb.readQueue()).toBe('kv-value');
  });
});

describe('drain migration (KV → DO on first access)', () => {
  it('seeds the DO from the KV mailbox, then deletes the KV copies', async () => {
    const kv = makeKV({
      'inbox:u1': '[{"from":"a","ts":1}]', 'inbox:u1:hwm': '5',
      'sealed:u1': '[{"envelope":"e","ts":2}]', 'sealed:u1:hwm': '7', 'sealed:u1:dropped': '3',
      'prekey:u1': '{}',
    });
    const env = { KV: kv, MIN_POW_DIFFICULTY: '8', MAILBOX_BACKEND: 'do' };
    env.MAILBOX_DO = makeMailboxNamespace(env);

    // First access is through the SEALED store — the drain takes over the
    // WHOLE mailbox (both families), not just the family touched.
    expect(await mailboxStore(env, 'sealed', 'u1').readQueue()).toBe('[{"envelope":"e","ts":2}]');
    expect(await mailboxStore(env, 'inbox', 'u1').readQueue()).toBe('[{"from":"a","ts":1}]');
    expect(await mailboxStore(env, 'inbox', 'u1').readHwm()).toBe('5');
    expect(await mailboxStore(env, 'sealed', 'u1').readHwm()).toBe('7');
    expect(await mailboxStore(env, 'sealed', 'u1').readDropped()).toBe('3');

    // KV copies are gone; non-mailbox keys are untouched.
    for (const k of ['inbox:u1', 'inbox:u1:hwm', 'sealed:u1', 'sealed:u1:hwm', 'sealed:u1:dropped']) {
      expect(kv.store.has(k), k).toBe(false);
    }
    expect(kv.store.get('prekey:u1')).toBe('{}');

    // Later writes go to the DO only — no dual-write window reopens.
    await mailboxStore(env, 'inbox', 'u1').writeQueue('[{"from":"b","ts":9}]', 60);
    expect(kv.store.has('inbox:u1')).toBe(false);
    expect(await mailboxStore(env, 'inbox', 'u1').readQueue()).toBe('[{"from":"b","ts":9}]');
  });

  it('eraseMailboxes under the DO backend erases DO and not-yet-drained KV copies', async () => {
    const env = makeDOEnv();
    // Drained mailbox: lives in the DO.
    await mailboxStore(env, 'inbox', 'drained').writeQueue('[]', 60);
    await mailboxStore(env, 'sealed', 'drained').writeQueue('[]', 60);
    // Undrained mailbox: lives only in KV (seeded directly, never accessed).
    env.KV.store.set('inbox:undrained', '[]');
    env.KV.store.set('sealed:undrained:hwm', '9');

    const results = eraseMailboxes(env, 'drained');
    expect(results).toHaveLength(12); // 6 DO + 6 KV belt-and-braces
    expect(await Promise.all(results)).toEqual(Array(12).fill(true));
    expect(await Promise.all(eraseMailboxes(env, 'undrained'))).toEqual(Array(12).fill(true));

    expect(await mailboxStore(env, 'inbox', 'drained').readQueue()).toBeNull();
    expect(await mailboxStore(env, 'sealed', 'drained').readQueue()).toBeNull();
    expect(env.KV.store.has('inbox:undrained')).toBe(false);
    expect(env.KV.store.has('sealed:undrained:hwm')).toBe(false);
  });
});

describe('queue handlers on the DO backend', () => {
  it('sealed send → poll → ack round-trips through the DO', async () => {
    const env = makeDOEnv();
    const send = await handleSealedSend({ to: 'bob00001', envelope: 'ENCRYPTED_PAYLOAD' }, env, req({}));
    expect(send.status).toBe(200);
    const { messages } = await (await handleSealedPoll({ id: 'bob00001' }, env, req({}))).json();
    expect(messages.length).toBe(1);
    expect(messages[0].envelope).toBe('ENCRYPTED_PAYLOAD');
    await handleSealedAck({ id: 'bob00001' }, env, req({}));
    const after = await (await handleSealedPoll({ id: 'bob00001' }, env, req({}))).json();
    expect(after.messages).toEqual([]);
    expect(env.KV.store.has('sealed:bob00001')).toBe(false);
  });

  it('plain send → poll delivers both same-millisecond messages through the DO', async () => {
    const env = makeDOEnv();
    const ts = Date.now();
    const ip = '10.0.0.1';
    await handleMsgSend({ to: 'bob00001', from: 'alice001', payload: 'CT-A', ts }, ip, env, req({}));
    await handleMsgSend({ to: 'bob00001', from: 'alice001', payload: 'CT-B', ts }, ip, env, req({}));
    const poll = await handleMsgPoll({ id: 'bob00001', lastTs: 0 }, env, req({}));
    const { messages } = await poll.json();
    expect(messages.map(m => m.payload)).toEqual(['CT-A', 'CT-B']);
    expect(messages[1].ts).toBeGreaterThan(messages[0].ts); // strict-monotonic bump held on DO storage
  });

  it('a message queued under KV is delivered after the backend flips to DO (handler-level drain)', async () => {
    const kvEnv = makeEnv();
    await handleSealedSend({ to: 'carol001', envelope: 'QUEUED_ON_KV' }, kvEnv, req({}));
    expect(kvEnv.KV.store.has('sealed:carol001')).toBe(true);

    const doEnv = { KV: kvEnv.KV, MIN_POW_DIFFICULTY: '8', MAILBOX_BACKEND: 'do' };
    doEnv.MAILBOX_DO = makeMailboxNamespace(doEnv);
    const { messages } = await (await handleSealedPoll({ id: 'carol001' }, doEnv, req({}))).json();
    expect(messages.length).toBe(1);
    expect(messages[0].envelope).toBe('QUEUED_ON_KV');
    expect(kvEnv.KV.store.has('sealed:carol001')).toBe(false); // drained
  });

  it('D16 stage 2: a duplicate sealed send across isolates dedups in the append op', async () => {
    const env = makeDOEnv();
    const first = await handleSealedSend({ to: 'dave0001', envelope: 'SAME_ENVELOPE' }, env, req({}));
    expect(first.status).toBe(200);
    // A retransmission landing on ANOTHER isolate: its in-memory dedup
    // map is empty, so only the in-op dedup can catch it.
    globalThis._sealedDedup = new Map();
    const second = await handleSealedSend({ to: 'dave0001', envelope: 'SAME_ENVELOPE' }, env, req({}));
    expect(second.status).toBe(200);
    const { messages } = await (await handleSealedPoll({ id: 'dave0001' }, env, req({}))).json();
    expect(messages.map((m) => m.envelope)).toEqual(['SAME_ENVELOPE']);
  });

  it('S08: a pending recovery count is surfaced by exactly one poll, even an empty one', async () => {
    const env = makeDOEnv();
    // Seed a mailbox whose queue is empty but carries rc=2 (the state
    // the ack leaves behind when it carries the count forward).
    const mb = mailboxStore(env, 'sealed', 'erin0001');
    await mb.writeQueue(JSON.stringify({ q: [], hwm: 9, rc: 2 }), 7 * 24 * 3600);
    const first = await (await handleSealedPoll({ id: 'erin0001' }, env, req({}))).json();
    expect(first.messages).toEqual([]);
    expect(first.recovered).toBe(2);
    const second = await (await handleSealedPoll({ id: 'erin0001' }, env, req({}))).json();
    expect(second.recovered).toBeUndefined();
  });
});
