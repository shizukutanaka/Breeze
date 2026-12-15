import { describe, it, expect, vi } from 'vitest';
import { makeKV, makeEnv, apiRequest } from './helpers/mockKV.js';
import {
  mailboxStore, mailboxStoreForKey, listMailboxKeys, eraseMailboxes,
  handleSealedSend, handleSealedPoll, handleSealedAck,
} from '../_worker.js';

// Stage-1 step 1 (2026-11-13): the MailboxStore is the seam every queue
// read/write now goes through, ahead of the per-recipient Durable Object
// implementation. These tests pin the KV-backed implementation's contract:
// exact key layout (the on-disk format does not change in this step),
// kv*-helper success/failure semantics, and TTL pass-through.
describe('MailboxStore (KV-backed)', () => {
  it('binds queue, hwm and dropped to the family key layout', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', 'user42');
    expect(mb.queueKey).toBe('sealed:user42');
    await mb.writeQueue('[{"envelope":"e","ts":1}]', 7 * 24 * 3600);
    await mb.writeHwm('1', 300);
    await mb.writeDropped('2', 7 * 24 * 3600);
    expect(env.KV.store.get('sealed:user42')).toBe('[{"envelope":"e","ts":1}]');
    expect(env.KV.store.get('sealed:user42:hwm')).toBe('1');
    expect(env.KV.store.get('sealed:user42:dropped')).toBe('2');
    expect(await mb.readQueue()).toBe('[{"envelope":"e","ts":1}]');
    expect(await mb.readHwm()).toBe('1');
    expect(await mb.readDropped()).toBe('2');
  });

  it('plain and sealed families are independent mailboxes', async () => {
    const env = makeEnv();
    await mailboxStore(env, 'inbox', 'user42').writeQueue('plain', 60);
    await mailboxStore(env, 'sealed', 'user42').writeQueue('sealed', 60);
    expect(await mailboxStore(env, 'inbox', 'user42').readQueue()).toBe('plain');
    expect(await mailboxStore(env, 'sealed', 'user42').readQueue()).toBe('sealed');
  });

  it('reads of absent keys return null; deletes are idempotent-true', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'inbox', 'ghost');
    expect(await mb.readQueue()).toBeNull();
    expect(await mb.readHwm()).toBeNull();
    expect(await mb.readDropped()).toBeNull();
    expect(await mb.deleteQueue()).toBe(true);
    expect(await mb.deleteHwm()).toBe(true);
    expect(await mb.deleteDropped()).toBe(true);
  });

  it('writeQueue records the caller TTL on the KV entry', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'inbox', 'user42');
    const before = Date.now();
    await mb.writeQueue('v', 300);
    const exp = env.KV.exp.get('inbox:user42');
    expect(exp).toBeGreaterThanOrEqual(before + 300 * 1000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 300 * 1000);
  });

  it('mailboxStoreForKey binds to a listed key name (deletion sweep)', async () => {
    const kv = makeKV({ 'inbox:peer9': '[{"from":"x"}]', 'inbox:peer9:hwm': '5' });
    const env = { KV: kv };
    const mb = mailboxStoreForKey(env, 'inbox:peer9');
    expect(await mb.readQueue()).toBe('[{"from":"x"}]');
    expect(await mb.readHwm()).toBe('5');
    await mb.writeQueue('[]', 60);
    expect(kv.store.get('inbox:peer9')).toBe('[]');
    await mb.deleteQueue();
    expect(kv.store.has('inbox:peer9')).toBe(false);
  });

  it('listMailboxKeys returns the family incl. satellites, nothing else', async () => {
    const kv = makeKV({
      'inbox:a': '[]', 'inbox:a:hwm': '1', 'inbox:b': '[]',
      'sealed:a': '[]', 'grp:t': '{}',
    });
    const env = { KV: kv };
    const names = await listMailboxKeys(env, 'inbox');
    expect(new Set(names)).toEqual(new Set(['inbox:a', 'inbox:a:hwm', 'inbox:b']));
  });

  it('eraseMailboxes deletes exactly the five mailbox keys', async () => {
    const kv = makeKV({
      'inbox:u1': '[]', 'inbox:u1:hwm': '9', 'inbox:u1:dropped': '2',
      'sealed:u1': '[]', 'sealed:u1:hwm': '9', 'sealed:u1:dropped': '3',
      'inbox:u2': '[]', 'prekey:u1': '{}', 'presence:u1': '{}',
    });
    const env = { KV: kv };
    const results = eraseMailboxes(env, 'u1');
    expect(results).toHaveLength(6);
    expect(await Promise.all(results)).toEqual([true, true, true, true, true, true]);
    for (const k of ['inbox:u1', 'inbox:u1:hwm', 'inbox:u1:dropped', 'sealed:u1', 'sealed:u1:hwm', 'sealed:u1:dropped']) {
      expect(kv.store.has(k), k).toBe(false);
    }
    // Untouched: another user's mailbox and non-mailbox keys of the same user.
    expect(kv.store.has('inbox:u2')).toBe(true);
    expect(kv.store.has('prekey:u1')).toBe(true);
    expect(kv.store.has('presence:u1')).toBe(true);
  });

  it('KV failures surface as null / false, never as throws', async () => {
    const boom = {
      async get() { throw new Error('kv down'); },
      async put() { throw new Error('kv down'); },
      async delete() { throw new Error('kv down'); },
    };
    const mb = mailboxStore({ KV: boom }, 'sealed', 'u1');
    expect(await mb.readQueue()).toBeNull();
    expect(await mb.writeQueue('v', 60)).toBe(false);
    expect(await mb.deleteQueue()).toBe(false);
    expect(await mb.readHwm()).toBeNull();
    expect(await mb.writeHwm('1', 60)).toBe(false);
    expect(await mb.deleteHwm()).toBe(false);
    expect(await mb.readDropped()).toBeNull();
    expect(await mb.writeDropped('1', 60)).toBe(false);
    expect(await mb.deleteDropped()).toBe(false);
  });
});

describe('sealed KV updates with overlapping requests', () => {
  const id = 'overlap01';
  const key = 'sealed:' + id;
  const req = apiRequest('/api/sealed/poll', {});
  const poll = async env => (await handleSealedPoll({ id, ackMode: 'ids' }, env, req)).json();
  const ack = (env, ackIds) => handleSealedAck({ id, ackMode: 'ids', ackIds }, env, req);
  function staleQueueRead(env, snapshot) {
    const get = env.KV.get.bind(env.KV);
    env.KV.get = async k => {
      if (k !== key) return get(k);
      env.KV.get = get;
      return snapshot;
    };
  }

  it.each([false, true])('preserves a deposit that commits during confirmation (partial=%s)', async partial => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'stored' }, 604800);
    if (partial) await mb.appendQueue({ envelope: 'retry' }, 604800);
    const { messages } = await poll(env);
    const before = await mb.readQueue();
    await mb.appendQueue({ envelope: 'new' }, 604800);
    // A read issued before the deposit finishes returns the previous snapshot.
    staleQueueRead(env, before);
    const response = await ack(env, [messages[0].ackId]);
    expect(response.status).toBe(200);
    const expected = partial ? ['retry', 'new'] : ['new'];
    expect((await response.json()).kept).toBe(expected.length);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(expected);
  });

  it('does not resurrect a row confirmed by another reader', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    for (const envelope of ['a', 'b', 'c']) await mb.appendQueue({ envelope }, 604800);
    const { messages } = await poll(env);
    const before = await mb.readQueue();
    await ack(env, [messages[0].ackId]);
    staleQueueRead(env, before);
    await ack(env, [messages[1].ackId]);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['c']);
  });

  it('does not overwrite new mail when the poll claim sees an older snapshot', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'first' }, 604800);
    const older = await mb.readQueue();
    await mb.appendQueue({ envelope: 'new' }, 604800);
    const get = env.KV.get.bind(env.KV);
    let reads = 0;
    env.KV.get = async k => k === key && ++reads === 2 ? older : get(k);
    const batch = await poll(env);
    expect(batch.messages.map(m => m.envelope)).toEqual(['first', 'new']);
    expect((await poll(env)).messages).toEqual(batch.messages);
  });

  it('reports a conflicting confirmation for retry instead of losing an accepted update', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    for (const envelope of ['a', 'b', 'c']) await mb.appendQueue({ envelope }, 604800);
    const { messages } = await poll(env);
    const ids = messages.slice(0, 2).map(m => m.ackId);
    const results = await Promise.all(ids.map(receipt => ack(env, [receipt])));
    const pending = (await poll(env)).messages.map(m => m.ackId);
    for (const [i, response] of results.entries()) {
      if (response.ok) {
        expect(pending).not.toContain(ids[i]);
      } else {
        expect((await response.json()).code).toBe('ACK_FAILED');
        expect(pending).toContain(ids[i]);
        expect((await ack(env, [ids[i]])).ok).toBe(true);
      }
    }
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['c']);
  });

  it('leaves a changing mailbox untouched when every confirmation read is stale', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'pending' }, 604800);
    const { messages } = await poll(env);
    const get = env.KV.get.bind(env.KV);
    let reads = 0;
    env.KV.get = async k => {
      if (k !== key) return get(k);
      const snapshot = JSON.parse(await get(k));
      return JSON.stringify({ ...snapshot, rc: ++reads });
    };
    const response = await ack(env, [messages[0].ackId]);
    expect(response.status).toBe(500);
    expect(reads).toBeLessThanOrEqual(4);
    env.KV.get = get;
    expect((await poll(env)).messages).toEqual(messages);
  });

  it('retries a deposit blocked by an ACK without blocking another mailbox', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'old' }, 604800);
    const { messages } = await poll(env);
    const deleting = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const del = env.KV.delete.bind(env.KV);
    env.KV.delete = async k => {
      deleting.resolve();
      await resume.promise;
      await del(k);
    };
    const pending = ack(env, [messages[0].ackId]);
    await deleting.promise;
    const body = { to: id, envelope: 'waiting' };
    try {
      expect((await handleSealedSend(body, env, req)).status).toBe(500);
      expect((await handleSealedSend({ ...body, to: 'another01' }, env, req)).ok).toBe(true);
    } finally { resume.resolve(); }
    expect((await pending).ok).toBe(true);
    expect((await handleSealedSend(body, env, req)).ok).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['waiting']);
  });

  it('never reports success for a concurrent copy before the first deposit commits', async () => {
    const env = makeEnv();
    const writing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    vi.spyOn(env.KV, 'put').mockImplementationOnce(async () => {
      writing.resolve();
      await resume.promise;
      throw new Error('write failed');
    });
    const body = { to: id, envelope: 'in-flight' };
    const pending = handleSealedSend(body, env, req);
    await writing.promise;
    const copy = await handleSealedSend(body, env, req);
    resume.resolve();
    expect((await pending).status).toBe(500);
    expect(copy.status).toBe(500);
    expect((await handleSealedSend(body, env, req)).ok).toBe(true);
    expect((await (await handleSealedSend(body, env, req)).json()).dedup).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['in-flight']);
  });

  it.each(['send', 'poll'])('keeps a successful deposit across a delayed %s write', async operation => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'first' }, 604800);
    const writing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const put = env.KV.put.bind(env.KV);
    vi.spyOn(env.KV, 'put').mockImplementationOnce(async (...args) => {
      writing.resolve();
      await resume.promise;
      await put(...args);
    });
    const pending = operation === 'send'
      ? mb.appendQueue({ envelope: 'second' }, 604800)
      : mb.claimPoll(0, 300);
    await writing.promise;
    const body = { to: id, envelope: 'later-' + operation };
    const result = await handleSealedSend(body, env, req);
    resume.resolve();
    const completed = await pending;
    expect(operation === 'send' ? completed.ok : completed === 0).toBe(true);
    if (!result.ok) {
      expect((await result.json()).code).toBe('STORE_FAILED');
      expect((await handleSealedSend(body, env, req)).ok).toBe(true);
    }
    const expected = operation === 'send' ? ['first', 'second', body.envelope] : ['first', body.envelope];
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(expected);
  });

  it.each(['put', 'delete'])('reports a clobbered ACK %s for retry', async method => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'saved' }, 604800);
    if (method === 'put') await mb.appendQueue({ envelope: 'waiting' }, 604800);
    const { messages } = await poll(env);
    const ids = [messages[0].ackId];
    const before = await mb.readQueue();
    const commit = env.KV[method].bind(env.KV);
    const put = env.KV.put.bind(env.KV);
    vi.spyOn(env.KV, method).mockImplementationOnce(async (...args) => {
      await commit(...args);
      await put(key, before);
    });
    expect((await ack(env, ids)).status).toBe(500);
    expect((await poll(env)).messages).toEqual(messages);
    expect((await ack(env, ids)).ok).toBe(true);
    expect((await poll(env)).messages).toEqual(messages.slice(1));
  });

  it('does not treat a failed legacy read as permission to clear the queue', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'old' }, 604800);
    await handleSealedPoll({ id }, env, req);
    await mb.appendQueue({ envelope: 'new' }, 604800);
    const get = env.KV.get.bind(env.KV);
    env.KV.get = async k => {
      if (k === key) throw new Error('read unavailable');
      return get(k);
    };
    const response = await handleSealedAck({ id }, env, req);
    env.KV.get = get;
    expect(response.status).toBe(500);
    expect((await handleSealedAck({ id }, env, req)).ok).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['new']);
  });

  it('allows a partial ACK to retry under the one-write-per-second KV limit', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'one' }, 604800);
    await mb.appendQueue({ envelope: 'two' }, 604800);
    const put = env.KV.put.bind(env.KV);
    let lastWrite = 0;
    vi.useFakeTimers();
    try {
      env.KV.put = async (k, value, opts) => {
        if (k === key) {
          if (Date.now() - lastWrite < 1000) throw new Error('KV write rate limited');
          lastWrite = Date.now();
        }
        await put(k, value, opts);
      };
      const { messages } = await poll(env);
      const ids = [messages[0].ackId];
      expect((await ack(env, ids)).status).toBe(500);
      vi.advanceTimersByTime(5000);
      expect((await poll(env)).messages).toEqual(messages);
      expect((await ack(env, ids)).status).toBe(200);
      expect((await poll(env)).messages).toEqual([messages[1]]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['initial', 'pre-write', 'verification'])('never rewrites pending mail from a failed %s read', async stage => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', id);
    await mb.appendQueue({ envelope: 'pending' }, 604800);
    const get = env.KV.get.bind(env.KV);
    const writes = vi.spyOn(env.KV, 'put');
    let reads = 0;
    env.KV.get = async k => {
      if (k === key) {
        reads++;
        const fail = stage === 'verification' ? writes.mock.calls.length > 0 : reads === (stage === 'initial' ? 1 : 2);
        if (fail) {
          env.KV.get = get;
          throw new Error('transient KV read failure');
        }
      }
      return get(k);
    };
    const body = { to: id, envelope: 'retry-' + stage };
    const failed = await handleSealedSend(body, env, req);
    expect(failed.status).toBe(500);
    expect(writes).toHaveBeenCalledTimes(stage === 'verification' ? 1 : 0);
    expect((await handleSealedSend(body, env, req)).status).toBe(200);
    expect(writes).toHaveBeenCalledTimes(1);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['pending', body.envelope]);
  });
});

describe('sealed deposits across independent Workers sharing a KV namespace', () => {
  const id = 'sharedkv1';
  const key = 'sealed:' + id;
  const req = apiRequest('/api/sealed/send', {});
  const poll = async env => (await handleSealedPoll({ id, ackMode: 'ids' }, env, req)).json();

  // Separate bindings bypass the isolate-local guard but see the same data.
  // Hold the first read until another Worker has committed its change.
  function delayedWorker(env) {
    const read = Promise.withResolvers();
    const release = Promise.withResolvers();
    const kv = { ...env.KV };
    kv.get = async k => {
      if (k !== key) return env.KV.get(k);
      const snapshot = await env.KV.get(k);
      kv.get = env.KV.get.bind(env.KV);
      read.resolve();
      await release.promise;
      return snapshot;
    };
    return { env: makeEnv({ KV: kv }), started: read.promise, resume: release.resolve };
  }

  it.each([false, true])('keeps both successful deposits after a delayed read (populated=%s)', async populated => {
    const env = makeEnv();
    const store = mailboxStore(env, 'sealed', id);
    if (populated) await store.appendQueue({ envelope: 'before' }, 604800);
    const slow = delayedWorker(env);
    const late = 'late-' + populated;
    const early = 'early-' + populated;
    const pending = handleSealedSend({ to: id, envelope: late }, slow.env, req);
    await slow.started;
    const first = await handleSealedSend({ to: id, envelope: early }, env, req);
    slow.resume();
    expect(first.status).toBe(200);
    expect((await pending).status).toBe(200);
    const { messages } = await poll(env);
    expect(messages.map(m => m.envelope)).toEqual(populated ? ['before', early, late] : [early, late]);
    expect(messages.at(-1).ts).toBeGreaterThan(messages.at(-2).ts);
    expect(new Set(messages.map(m => m.ackId)).size).toBe(messages.length);
  });

  it('does not bring back confirmed rows or discard a newer legacy poll marker', async () => {
    const env = makeEnv();
    const store = mailboxStore(env, 'sealed', id);
    for (const envelope of ['confirmed', 'polled']) await store.appendQueue({ envelope }, 604800);
    const { messages } = await poll(env);
    const slow = delayedWorker(env);
    const pending = mailboxStore(slow.env, 'sealed', id).appendQueue({ envelope: 'unread' }, 604800);
    await slow.started;
    const ack = await handleSealedAck({ id, ackMode: 'ids', ackIds: [messages[0].ackId] }, env, req);
    const legacy = await handleSealedPoll({ id }, env, req);
    slow.resume();
    expect(ack.ok && legacy.ok && (await pending).ok).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['polled', 'unread']);
    expect((await handleSealedAck({ id }, env, req)).ok).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['unread']);
  });

  it('bounds snapshot retries and leaves a changing queue untouched', async () => {
    const env = makeEnv();
    const store = mailboxStore(env, 'sealed', id);
    const raw = JSON.stringify([{ envelope: 'old', ts: 1 }]);
    await store.writeQueue(raw, 300);
    const get = env.KV.get;
    let reads = 0;
    env.KV.get = async k => k === key ? JSON.stringify({ q: JSON.parse(raw), rc: ++reads }) : get(k);
    const puts = vi.spyOn(env.KV, 'put');
    const body = { to: id, envelope: 'try-later' };
    const result = await handleSealedSend(body, env, req);
    expect(result.status).toBe(500);
    expect((await result.json()).code).toBe('STORE_UNCONFIRMED');
    expect(reads).toBeLessThanOrEqual(4);
    expect(puts).not.toHaveBeenCalled();
    env.KV.get = get;
    expect(await store.readQueue()).toBe(raw);
    expect((await handleSealedSend(body, env, req)).ok).toBe(true);
    expect((await poll(env)).messages.map(m => m.envelope)).toEqual(['old', 'try-later']);
  });

  it('counts overflow only when the deposit actually displaced a row', async () => {
    const env = makeEnv();
    const store = mailboxStore(env, 'sealed', id);
    const rows = Array.from({ length: 100 }, (_, i) => ({ envelope: String(i), ts: i + 1 }));
    await store.writeQueue(JSON.stringify(rows), 604800);
    const put = env.KV.put;
    env.KV.put = async (k, ...args) => {
      if (k === key) throw new Error('rate limited');
      return put(k, ...args);
    };
    expect((await store.appendQueue({ envelope: 'new' }, 604800)).ok).toBe(false);
    env.KV.put = put;
    expect(await store.readDropped()).toBeNull();
    expect((await store.appendQueue({ envelope: 'new' }, 604800)).ok).toBe(true);
    const batch = await poll(env);
    expect(batch.dropped).toBe(1);
    expect(batch.messages.map(m => m.envelope)).toEqual([...rows.slice(1).map(m => m.envelope), 'new']);
  });

  it('does not rewrite or miss a real overflow after a stale verification read', async () => {
    const env = makeEnv();
    const store = mailboxStore(env, 'sealed', id);
    const original = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ envelope: String(i), ts: i + 1 })));
    await store.writeQueue(original, 604800);
    const reads = vi.spyOn(env.KV, 'get');
    const put = env.KV.put;
    let writes = 0;
    env.KV.put = async (k, ...args) => {
      await put(k, ...args);
      if (k === key) {
        writes++;
        reads.mockResolvedValueOnce(original);
      }
    };
    const result = await store.appendQueue({ envelope: 'new' }, 604800);
    expect(result.ok).toBe(true);
    expect(writes).toBe(1);
    expect(JSON.parse(await store.readQueue()).q.at(-1).envelope).toBe('new');
    expect(await store.readDropped()).toBe('1');
  });
});

describe('MailboxStore appendQueue / claimPoll (KV tier, D16 stage 2)', () => {
  it('sealed append stores the envelope and confirms it via the read-back', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', 'user42');
    const r = await mb.appendQueue({ envelope: 'env-1' }, 7 * 24 * 3600);
    expect(r.ok).toBe(true);
    const stored = JSON.parse(env.KV.store.get('sealed:user42'));
    expect(stored.q.map((e) => e.envelope)).toEqual(['env-1']);
    expect(stored.q[0].ts).toBe(r.ts);
  });

  it('sealed append under a full clobber reports unconfirmed after the repair rounds', async () => {
    // Every queue put is replaced by the pre-send snapshot (the D16 race
    // tests' clobber): the envelope can never be seen, so the append must
    // say so — { ok: false, unconfirmed: true } — with exactly the
    // stage-1 put count (initial write + SEALED_MAX_REPAIRS repairs).
    const kv = makeKV({ 'sealed:victim': JSON.stringify({ q: [], hwm: null, rc: null }) });
    let queuePuts = 0;
    const origPut = kv.put.bind(kv);
    kv.put = async (k, v, opts) => {
      if (k === 'sealed:victim') { queuePuts++; return origPut(k, JSON.stringify({ q: [], hwm: null, rc: null }), opts); }
      return origPut(k, v, opts);
    };
    const mb = mailboxStore({ KV: kv }, 'sealed', 'victim');
    const r = await mb.appendQueue({ envelope: 'env-x' }, 7 * 24 * 3600);
    expect(r).toEqual({ ok: false, unconfirmed: true });
    expect(queuePuts).toBe(3);
  });

  it('inbox append bumps ts past the hwm and advances it', async () => {
    const kv = makeKV({ 'inbox:user42:hwm': '5000' });
    const env = { KV: kv };
    const mb = mailboxStore(env, 'inbox', 'user42');
    const r = await mb.appendQueue({ from: 'alice', payload: 'ct', ts: 100, id: 'm1' }, 7 * 24 * 3600);
    expect(r).toEqual({ ok: true, ts: 5001 });
    expect(JSON.parse(kv.store.get('inbox:user42'))[0]).toMatchObject({ payload: 'ct', ts: 5001, id: 'm1' });
    expect(kv.store.get('inbox:user42:hwm')).toBe('5001');
  });

  it('claimPoll returns the pending count once and resets it in the stored value', async () => {
    const kv = makeKV({ 'sealed:user42': JSON.stringify({ q: [], hwm: 9, rc: 2 }) });
    const env = { KV: kv };
    const mb = mailboxStore(env, 'sealed', 'user42');
    expect(await mb.claimPoll(9, 300)).toBe(2);
    expect(JSON.parse(kv.store.get('sealed:user42')).rc).toBeNull();
    expect(await mb.claimPoll(9, 300)).toBe(0);
  });

  it('claimPoll on an absent queue claims 0 and writes nothing', async () => {
    const env = makeEnv();
    const mb = mailboxStore(env, 'sealed', 'ghost');
    expect(await mb.claimPoll(1, 300)).toBe(0);
    expect(env.KV.store.has('sealed:ghost')).toBe(false);
  });
});
