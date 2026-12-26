import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { carryBootstrap, createAppOutbox, currentEdit, pendingHeader, pruneExpired, prunePending, syncQueuedMessage } from '../src/app/outbox.js';
import { encodeExpiry } from '../src/app/disappearing.js';
import { outboxWorld, NOW, PEER, ME } from './helpers/outbox-world.js';

describe('queued edits and deletions', () => {
  it('replaces both prepared transports, preserves the deadline and signs only the revised body', async () => {
    const sign = vi.fn(async text => ({ sig: 'signed:' + text, sigPub: 'public' }));
    const w = outboxWorld({ sign });
    const meta = w.item.meta;
    Object.assign(meta, { text: 'hello', authenticated: true, ts: NOW, disappearAt: NOW + 30000, nrn: true, replyTo: { msgId: 'peer:1' } });
    w.item.env = { payload: 'old cipher', acctRoot: 'root', sig: 'old signature' };
    w.item.wire = { payload: 'old sealed data' };
    const record = Object.assign(w.records.get(meta.msgId), { edited: true, text: 'revised' });
    syncQueuedMessage(w.queue, record);
    const [replacement] = w.queue.get(PEER);
    expect(replacement).not.toBe(w.item);
    expect(JSON.stringify(replacement)).not.toMatch(/hello|old/);
    expect(replacement.text).toBe(encodeExpiry('revised', meta, 'text'));
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledWith(replacement.text, PEER);
    expect(JSON.parse(w.peer.dc.send.mock.calls[0][0])).toMatchObject({
      ts: NOW, disappearAt: meta.disappearAt, nrn: true, acctRoot: 'root', sig: 'signed:revised', replyTo: { msgId: 'peer:1' },
    });
  });

  it('only deletes an exact outgoing match, even while preparation is in flight', async () => {
    const w = outboxWorld();
    const deleted = { ...w.records.get(w.item.meta.msgId), deleted: true, text: '' };
    for (const other of [{ mine: false }, { contactId: 'other' }, { msgId: 'other' }, { ts: NOW + 1 }]) {
      expect(syncQueuedMessage(w.queue, { ...deleted, ...other })).toBe(false);
    }
    w.D.encrypt.mockImplementation(async () => {
      syncQueuedMessage(w.queue, deleted);
      return 'stale';
    });
    await w.flush();
    expect(w.queue.get(PEER)).toEqual([]);
    expect(w.peer.dc.send).not.toHaveBeenCalled();
  });

  it.each(['direct', 'relay'])('catches a missed deletion broadcast during %s handoff', async route => {
    const w = outboxWorld({ canRelay: () => true });
    const remove = () => { w.records.get(w.item.meta.msgId).deleted = true; };
    if (route === 'direct') w.D.buffer.mockImplementation(async () => remove());
    else {
      w.peer.connected = false;
      w.D.homes.mockImplementation(async () => { remove(); return { homes: [{}] }; });
    }
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
    expect(w.snapshots.at(-1)[0][1]).toEqual([]);
  });

  it.each([true, false])('repairs a stale snapshot after reload (legacy: %s) and retries only the revision', async legacy => {
    const w = outboxWorld();
    w.item.env = { payload: 'old' };
    Object.assign(w.records.get(w.item.meta.msgId), { edited: true, text: 'revised' });
    if (legacy) delete w.item.meta;
    await w.flush();
    expect(w.snapshots.at(-1)[0][1][0].text).toBe('revised');
    await w.flush();
    expect(w.D.encrypt.mock.calls).toEqual([['revised', PEER]]);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
  });

  it('never converts file or confirmed entries to text sends', () => {
    const w = outboxWorld();
    const edited = { ...w.records.get(w.item.meta.msgId), edited: true, text: 'revision' };
    w.item.env = { isFile: true };
    expect(syncQueuedMessage(w.queue, edited)).toBe(false);
    w.item.env = {};
    w.item.handoff = 'deposited';
    expect(syncQueuedMessage(w.queue, edited)).toBe(false);
    expect(w.queue.get(PEER)[0]).toBe(w.item);
  });

  it('carries only a cancelled first message’s public header and only on the original chain', () => {
    const w = outboxWorld();
    const header = { v: 5, t: 'pkm', ik: [1], ek: [2], opkId: 3, pqct: [4] };
    w.item.env = { payload: JSON.stringify({ ...header, msg: JSON.stringify({ v: 4, rk: [5], d: 'cancelled' }) }) };
    const { bootstrap } = syncQueuedMessage(w.queue, { ...w.records.get(w.item.meta.msgId), deleted: true });
    expect(bootstrap).toEqual({ header, rk: [5] });
    const msg = JSON.stringify({ v: 4, rk: [5], d: 'revision' });
    expect(JSON.parse(carryBootstrap(bootstrap, msg))).toEqual({ ...header, msg });
    const rotated = JSON.stringify({ v: 4, rk: [6] });
    expect(carryBootstrap(bootstrap, rotated)).toBe(rotated);
  });

  it('rejects superseded, deleted, expired and misdirected edit signals in the relay retry queue', async () => {
    const w = outboxWorld();
    const edit = { msgId: w.item.meta.msgId, editId: 'revision' };
    const item = { to: PEER.slice(0, 12), edit };
    const record = { ...w.records.get(edit.msgId), ...edit };
    expect(await currentEdit(item, async () => record, w.now)).toBe(true);
    for (const change of [{ editId: 'later' }, { deleted: true }, { disappearAt: NOW }, { contactId: 'other' }, { mine: false }]) {
      expect(await currentEdit(item, async () => ({ ...record, ...change }), w.now)).toBe(false);
    }
  });
});

describe('queued expiry', () => {
  const header = { v: 5, t: 'pkm', ik: [1], ek: [2], opkId: 3, pqct: [4] };
  const body = JSON.stringify({ v: 4, rk: [5], d: 'current' });
  const first = { ts: NOW - 2, text: 'expired', meta: { disappearAt: NOW }, wire: { sealed: 'expired' },
    env: { payload: JSON.stringify({ ...header, msg: JSON.stringify({ v: 4, rk: [5], d: 'old' }) }) } };
  const next = { ts: NOW, text: 'current', meta: { msgId: ME + ':' + NOW, disappearAt: NOW + 10000 },
    env: { ts: NOW, payload: body }, wire: { sealed: 'stale' } };

  it('recovers only public setup fields from the same unanswered queue on clear', () => {
    const session = { ratchetPub: [5], recvCounter: 0 };
    expect(pendingHeader(session, [first])).toEqual({ ik: [1], ek: [2], opkId: 3, pqct: [4] });
    expect(pendingHeader(session, [next])).toBeUndefined();
    expect(pendingHeader(session, [{ ...first, handoff: 'deposited' }])).toBeUndefined();
    expect(pendingHeader({ ...session, recvCounter: 1 }, [first])).toBeUndefined();
    expect(pendingHeader({ ...session, ratchetPub: [6] }, [first])).toBeUndefined();
    expect(pendingHeader({ ...session, _pkm: {} }, [first])).toBeUndefined();
  });

  it('persists the repaired queue before direct delivery, skipping multiple expired envelopes', async () => {
    const w = outboxWorld({ items: [first, { ...first, ts: NOW - 1, env: { payload: 'expired' } }, next] });
    await w.flush();
    const saved = w.snapshots[0][0][1];
    expect(saved).toHaveLength(1);
    expect(saved[0].wire).toBeUndefined();
    expect(saved[0].meta).toEqual(next.meta);
    expect(JSON.stringify(saved)).not.toMatch(/old|expired|stale/);
    expect(w.peer.dc.send.mock.calls).toEqual([[JSON.stringify(saved[0].env)]]);
    expect(JSON.parse(saved[0].env.payload)).toEqual({ ...header, msg: body });
    expect(w.D.encrypt).not.toHaveBeenCalled();
  });

  it('expires during relay verification without posting or sending the next envelope prematurely', async () => {
    const w = outboxWorld({ items: [{ ...first, meta: { disappearAt: NOW + 1 } }, next], canRelay: () => true, peer: () => null });
    w.D.post.mockImplementationOnce(async (_entry, _path, _body, canSend) => {
      w.advance(1);
      expect(canSend()).toBe(false);
      return null;
    });
    await w.flush();
    expect(w.D.log).not.toHaveBeenCalled();
    expect(w.D.post).toHaveBeenCalledTimes(1);
    const saved = w.queue.get(PEER);
    expect(saved).toHaveLength(1);
    expect(JSON.parse(saved[0].env.payload)).toEqual({ ...header, msg: body });
    await w.flush();
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('rebuilds a sealed relay envelope once and reuses it across retries', async () => {
    const w = outboxWorld({ items: [first, next], canRelay: () => true, peer: () => null });
    w.D.post.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await w.flush();
    w.advance(5000);
    await w.flush();
    expect(w.D.buildWire).toHaveBeenCalledTimes(1);
    expect(JSON.parse(w.D.buildWire.mock.calls[0][1].payload)).toEqual({ ...header, msg: body });
    expect(w.D.post).toHaveBeenCalledTimes(2);
    expect(w.D.post.mock.calls[0][2]).toEqual(w.D.post.mock.calls[1][2]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('hands off to an unprepared item without copying an expired body', async () => {
    const w = outboxWorld({ items: [first, { ...next, env: undefined }], encrypt: vi.fn(async () => body) });
    await w.flush();
    const [saved] = w.snapshots[0][0][1];
    expect(saved.bootstrap).toEqual({ header, rk: [5] });
    expect(saved.wire).toBeUndefined();
    expect(JSON.parse(JSON.parse(w.peer.dc.send.mock.calls[0][0]).payload)).toEqual({ ...header, msg: body });
  });

  it('never repackages a different chain, a malformed envelope or a confirmed first delivery', () => {
    for (const payload of [JSON.stringify({ v: 4, rk: [6] }), 'invalid', 'null']) {
      const survivor = { ...next, env: { payload } };
      const items = [first, survivor];
      expect(pruneExpired(items, NOW)).toBe(true);
      expect(items[0]).toBe(survivor);
    }
    const items = [{ ...first, handoff: 'delivered' }, next];
    pruneExpired(items, NOW);
    expect(items[0]).toBe(next);
  });

  it('retries failed pruning without restoring plaintext or rewriting an idle queue', async () => {
    const items = [first], persist = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await prunePending([items], NOW, persist)).toBe(false);
    expect(items).toEqual([]);
    expect(await prunePending([items], NOW, persist)).toBe(true);
    await prunePending([items], NOW, persist);
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('retries a failed sweep even when the previous cleanup commits during its write', async () => {
    const items = [first, next];
    let commit;
    const pending = prunePending([items], NOW, () => new Promise(resolve => { commit = resolve; }));
    expect(items).toHaveLength(1);
    const later = prunePending([items], next.meta.disappearAt, async () => {
      commit(true);
      await pending;
      return false;
    });
    expect(await later).toBe(false);
    expect(items).toEqual([]);
    const persist = vi.fn().mockResolvedValue(true);
    await prunePending([items], next.meta.disappearAt, persist);
    expect(persist).toHaveBeenCalledOnce();
  });
});

describe('personal outbox without a delivery path', () => {
  it('holds 50 messages overnight without spending attempts, touching storage or preparing ciphertext', async () => {
    let online = false;
    const items = Array.from({ length: 50 }, (_, i) => ({
      text: 'offline ' + i, ts: NOW + i, attempts: i % 5, meta: { msgId: ME + ':' + (NOW + i) },
    }));
    const w = outboxWorld({ items, peer: () => null, canRelay: () => online });
    for (let hour = 0; hour < 12; hour++) {
      w.advance(3600000);
      await w.flush();
    }
    expect(w.queue.get(PEER)).toEqual(items);
    expect(w.D.permit).not.toHaveBeenCalled();
    expect(w.D.db.get).not.toHaveBeenCalled();
    expect(w.D.persist).not.toHaveBeenCalled();
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
    online = true;
    await Promise.all([w.flush(), w.flush(), w.flush()]);
    expect(w.D.post.mock.calls.map(([, , body]) => JSON.parse(body.envelope).ts)).toEqual(items.map(item => item.ts));
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('resumes directly without waiting for a relay and still honors a real retry backoff', async () => {
    const w = outboxWorld();
    w.peer.dc.readyState = 'connecting';
    w.item.attempts = 4;
    w.item.nextAt = NOW + 5000;
    await w.flush();
    w.peer.dc.readyState = 'open';
    w.advance(4999);
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    w.advance(1);
    await w.flush();
    expect(w.peer.dc.send).toHaveBeenCalledOnce();
    expect(w.records.get(w.item.meta.msgId).ack).toBe(true);
  });

  it('uses the configured fallback when the contact has no home, including its cooldown', async () => {
    const relay = { url: 'https://configured.test' };
    const w = outboxWorld({ peer: () => null, canRelay: () => true,
      homes: async () => ({ homes: [] }), fallback: () => [relay] });
    w.D.post.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await w.flush();
    expect(w.D.post.mock.calls[0][0]).toEqual(relay);
    expect(w.item.attempts).toBe(0);
    w.advance(59999);
    await w.flush();
    expect(w.D.post).toHaveBeenCalledOnce();
    w.advance(1);
    await w.flush();
    expect(w.D.post.mock.calls[1][2]).toEqual(w.D.post.mock.calls[0][2]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('does not substitute the fallback for a known home that fails', async () => {
    const fallback = vi.fn(() => [{ url: 'https://configured.test' }]);
    const w = outboxWorld({ peer: () => null, canRelay: () => true, fallback });
    w.D.post.mockResolvedValue(null);
    await w.flush();
    expect(w.D.post).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    expect(w.item.attempts).toBe(1);
  });

  it('keeps a manual retry pending and prunes timed content even with no route', async () => {
    const w = outboxWorld();
    w.peer.connected = false;
    Object.assign(w.item, { attempts: 5, failed: true });
    w.records.get(w.item.meta.msgId).failed = true;
    w.queue.get(PEER).push({ text: 'expired', ts: NOW + 1, meta: { disappearAt: NOW + 500 } });
    await w.delivery.retry(PEER, w.item);
    expect(w.snapshots.at(-1)[0][1][0]).toMatchObject({ failed: false, attempts: 0 });
    w.advance(500);
    await w.flush();
    expect(w.snapshots.at(-1)[0][1]).toEqual([w.item]);
    w.advance(w.D.maxAge);
    await w.flush();
    expect(w.item.failed).toBe(true);
    expect(w.stale).toHaveBeenCalledOnce();
  });

  it.each(['prepare', 'resolve relay', 'post'])('does not lose the last attempt on disconnection during %s', async step => {
    let online = true;
    const w = outboxWorld({ canRelay: () => online, peer: () => null });
    w.item.attempts = 4;
    if (step === 'prepare') w.D.encrypt.mockImplementationOnce(async () => { online = false; return 'ciphertext'; });
    if (step === 'resolve relay') w.D.homes.mockImplementationOnce(async () => { online = false; return { homes: [{ url: 'home' }] }; });
    if (step === 'post') w.D.post.mockImplementationOnce(async () => { online = false; return null; });
    await w.flush();
    expect(w.item.attempts).toBe(4);
    expect(w.item.failed).toBeFalsy();
    expect(w.item.nextAt).toBe(0);
    online = true;
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledOnce();
    expect(w.records.get(w.item.meta.msgId).dep).toBe(true);
    expect(w.queue.get(PEER)).toEqual([]);
  });
});

describe('personal mailbox cooldowns', () => {
  const home = { url: 'https://relay.test' }, other = { url: 'https://other.test' };
  const limited = () => new Response(null, { status: 429 });
  const items = n => Array.from({ length: n }, (_, i) => ({
    ts: NOW + i, text: 'parcel ' + i, attempts: 0, meta: { msgId: ME + ':' + (NOW + i) },
  }));

  it('holds 50 sends after one 429 without writing, preparing or posting the backlog on each tick', async () => {
    const w = outboxWorld({ items: items(50), peer: () => null, canRelay: () => true });
    w.D.post.mockResolvedValueOnce(limited());
    await w.flush();
    expect(w.D.noteQuota).toHaveBeenCalledWith({ notBefore: NOW + 60000 });
    const saved = w.snapshots.at(-1)[0][1];
    expect(saved).toHaveLength(50);
    expect(saved.every(item => !item.failed && !item.attempts)).toBe(true);
    w.delivery.stop();
    w.queue.set(PEER, saved);
    const next = createAppOutbox(w.D);
    const writes = w.snapshots.length;
    for (let tick = 0; tick < 11; tick++) {
      w.advance(5000);
      await next.flush(PEER);
    }
    expect(w.snapshots).toHaveLength(writes);
    expect(w.D.encrypt).toHaveBeenCalledOnce();
    expect(w.D.post).toHaveBeenCalledOnce();
    w.advance(5000);
    await next.flush(PEER);
    expect(w.D.post).toHaveBeenCalledTimes(51);
    expect(w.D.post.mock.calls[1][2]).toEqual(w.D.post.mock.calls[0][2]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('does not exhaust the fifth attempt on repeated 429s and allows a direct ACK during the wait', async () => {
    const w = outboxWorld({ canRelay: () => true });
    w.peer.connected = false;
    w.item.attempts = 4;
    w.D.post.mockImplementation(async () => limited());
    for (let i = 0; i < 6; i++) {
      await w.flush();
      expect(w.item.attempts).toBe(4);
      expect(w.item.failed).toBeFalsy();
      w.advance(i === 5 ? 40000 : 60000);
    }
    w.peer.connected = true;
    await w.flush();
    expect(w.D.post).toHaveBeenCalledTimes(6);
    expect(w.peer.dc.send).toHaveBeenCalledOnce();
    expect(w.records.get(w.item.meta.msgId)).toMatchObject({ ack: true, failed: false });
  });

  it('persists a manual retry without bypassing a pending deadline, and still prunes expired sends', async () => {
    const w = outboxWorld({ items: items(3), peer: () => null, canRelay: () => true });
    const [, failed, timed] = w.queue.get(PEER);
    failed.failed = true;
    failed.attempts = 5;
    timed.meta.disappearAt = NOW + 4000;
    w.D.post.mockResolvedValueOnce(limited());
    await w.flush();
    w.advance(5000);
    await w.delivery.retry(PEER, failed);
    expect(w.D.post).toHaveBeenCalledOnce();
    const saved = w.snapshots.at(-1)[0][1];
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ failed: false, attempts: 0, relayWait: [{ ...home, notBefore: NOW + 60000 }] });
    w.advance(55000);
    await w.flush();
    expect(w.D.post).toHaveBeenCalledTimes(3);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('uses another home immediately and does not ask the busy home again for the next item', async () => {
    const w = outboxWorld({ items: items(2), peer: () => null, canRelay: () => true, homes: async () => ({ homes: [home, other] }) });
    w.D.post.mockResolvedValueOnce(limited());
    await w.flush();
    expect(w.D.post.mock.calls.map(([entry]) => entry)).toEqual([home, other, other]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('keeps a working path available when another home fails during a cooldown', async () => {
    const w = outboxWorld({ peer: () => null, canRelay: () => true, homes: async () => ({ homes: [home, other] }) });
    w.D.post.mockResolvedValueOnce(limited()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await w.flush();
    w.advance(39999);
    await w.flush();
    expect(w.D.post).toHaveBeenCalledTimes(2);
    w.advance(1);
    await w.flush();
    expect(w.D.post.mock.calls.map(([entry]) => entry)).toEqual([home, other, other]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('lets a newly added relay deliver a revision and never retries a deleted item', async () => {
    const w = outboxWorld({ items: items(2), canRelay: () => true, peer: () => null });
    w.D.post.mockResolvedValueOnce(limited());
    await w.flush();
    syncQueuedMessage(w.queue, { ...w.records.get(w.item.meta.msgId), deleted: true });
    const record = w.records.get(ME + ':' + (NOW + 1));
    Object.assign(record, { text: 'revised', edited: true });
    syncQueuedMessage(w.queue, record);
    w.advance(5000);
    await w.flush();
    expect(w.D.post).toHaveBeenCalledOnce();
    w.D.homes.mockResolvedValue({ homes: [home, other] });
    await w.flush();
    expect(w.D.post.mock.calls.map(([entry]) => entry)).toEqual([home, other]);
    expect(w.D.encrypt.mock.calls.map(([body]) => body)).toEqual(['parcel 0', 'revised']);
  });

  it('transfers the deadline to the redundant copy after a direct timeout and a partial relay ACK', async () => {
    const w = outboxWorld({ canRelay: () => true, homes: async () => ({ homes: [home, other], fan: 2 }),
      deposit: vi.fn(async entry => entry === home ? { notBefore: NOW + 60000 } : { ack: true }), queueCopy: vi.fn() });
    w.item.afterDirect = true;
    await w.flush();
    expect(w.D.queueCopy.mock.calls[0][3].relays).toEqual([{ ...home, notBefore: NOW + 60000 }]);
    expect(w.records.get(w.item.meta.msgId).dep).toBe(true);
  });
});

describe('relay fallback after an unconfirmed direct send', () => {
  function pending(overrides = {}) {
    const w = outboxWorld({
      canRelay: () => true, deposit: vi.fn(async () => ({ ok: true, ack: false })),
      noteQuota: vi.fn(), queueCopy: vi.fn(), fallback: () => [{ url: 'origin' }], ...overrides,
    });
    w.item.afterDirect = true;
    w.item.env = { ts: NOW, type: 'msg', payload: 'original', sender: ME };
    return w;
  }

  it('retries directly after a throttled fallback without duplicating the initial direct write', async () => {
    const w = pending({ homes: async () => ({ homes: [] }) });
    w.D.deposit.mockResolvedValueOnce({ notBefore: NOW + 60000 });
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.item.attempts).toBe(0);
    w.advance(5000);
    await w.flush();
    expect(w.peer.dc.send).toHaveBeenCalledOnce();
    expect(w.D.deposit).toHaveBeenCalledOnce();
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it.each(['timer', 'manual'])('requires relay ACK, then allows a direct %s retry', async retry => {
    const w = pending({ homes: async () => ({ homes: [] }) });
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.D.deposit).toHaveBeenCalledTimes(1);
    expect(w.D.deposit.mock.calls[0][0]).toEqual({ url: 'origin' });
    expect(w.D.queueCopy).not.toHaveBeenCalled();
    expect(w.queue.get(PEER)).toHaveLength(1);
    if (retry === 'timer') { w.advance(5000); await w.flush(); }
    else await w.delivery.retry(PEER, w.item);
    expect(w.peer.dc.send.mock.calls).toEqual([[JSON.stringify(w.item.env)]]);
    expect(w.D.deposit).toHaveBeenCalledTimes(1);
    expect(w.records.get(w.item.meta.msgId).ack).toBe(true);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it.each([0, 2])('shares the wire across negotiated copies and fails over only when needed (ACK at %i)', async ackAt => {
    const homes = [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }];
    const w = pending({ homes: async () => ({ homes, fan: 2 }),
      deposit: vi.fn(async entry => ({ ok: true, ack: entry.id === ackAt })) });
    await w.flush();
    const calls = w.D.deposit.mock.calls;
    expect(calls.map(([entry]) => entry)).toEqual(homes.slice(0, Math.max(2, ackAt + 1)));
    for (const [, , wire] of calls) expect(wire).toBe(w.item.wire);
    if (ackAt === 0) {
      expect(w.D.queueCopy).toHaveBeenCalledTimes(1);
      const [to, , , copy] = w.D.queueCopy.mock.calls[0];
      expect(copy.relays).toEqual([homes[1]]);
      expect(copy.wire).toBe(JSON.stringify(w.item.wire));
      expect(await currentEdit({ ...copy, to }, w.D.db.get, w.now)).toBe(true);
      w.records.get(w.item.meta.msgId).editId = 'newer';
      expect(await currentEdit({ ...copy, to }, w.D.db.get, w.now)).toBe(false);
    } else expect(w.D.queueCopy).not.toHaveBeenCalled();
    expect(w.records.get(w.item.meta.msgId).dep).toBe(true);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('stops a pending deposit and later copies if deletion wins the race', async () => {
    const w = pending({ homes: async () => ({ homes: [{}, {}], fan: 2 }) });
    w.D.deposit.mockImplementation(async (_entry, _to, _wire, _payload, canSend) => {
      const record = w.records.get(w.item.meta.msgId);
      syncQueuedMessage(w.queue, { ...record, deleted: true, text: '' });
      expect(canSend()).toBe(false);
      return { ok: false };
    });
    await w.flush();
    expect(w.D.deposit).toHaveBeenCalledTimes(1);
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.D.log).not.toHaveBeenCalled();
  });

  it('flushes a new fallback queued while a previous deposit is in flight without repeating either', async () => {
    const w = pending();
    let second;
    w.D.deposit.mockImplementationOnce(async () => {
      const ts = NOW + 1, msgId = ME + ':' + ts;
      const next = { text: 'second', ts, meta: { msgId }, attempts: 0, afterDirect: true };
      w.records.set(msgId, { ...w.records.get(w.item.meta.msgId), ts, msgId, text: next.text });
      w.queue.get(PEER).push(next);
      second = w.delivery.flush(PEER, next);
      return { ack: true };
    }).mockResolvedValueOnce({ ack: true });
    await w.flush();
    await second;
    expect(w.D.deposit.mock.calls.map(call => call[3].ts)).toEqual([NOW, NOW + 1]);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });
});

describe('reliable outbox', () => {
  it('never copies a legacy quote excerpt into a newly prepared envelope', async () => {
    const w = outboxWorld();
    w.item.meta.replyTo = { msgId: 'peer:1', text: 'private snapshot' };
    await w.flush();
    expect(JSON.parse(w.peer.dc.send.mock.calls[0][0]).replyTo).toEqual({ msgId: 'peer:1', text: 'reply' });
  });
  it.each([false, true])('requires an explicit storage ACK before removing a queued message (file: %s)', async isFile => {
    const post = vi.fn(async () => ({ ok: true, json: async () => ({ ack: true }) }));
    post.mockResolvedValueOnce({ ok: true, json: async () => ({ ack: false }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, dedup: true }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ack: 'false' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: false, ack: true }) });
    const w = outboxWorld({ canRelay: () => true, peer: () => null, post });
    w.item.env = { type: 'msg', ts: NOW, isFile, payload: 'original', sender: ME };
    for (let i = 0; i < 4; i++) {
      await w.flush();
      expect(w.queue.get(PEER)).toEqual([w.item]);
      expect(w.records.get(w.item.meta.msgId).dep).toBeFalsy();
      w.advance(w.item.nextAt - w.now());
    }
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.records.get(w.item.meta.msgId).dep).toBe(true);
    expect(new Set(post.mock.calls.map(([, , body]) => body.envelope)).size).toBe(1);
  });
  it('does nothing for an empty peer queue', async () => {
    const w = outboxWorld({ items: [] });
    await w.flush();
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
  });

  it.each([null, new Error('encryption unavailable')])('retains and persists an entry when encryption fails: %s', async failure => {
    const encrypt = vi.fn(async () => { if (failure instanceof Error) throw failure; return failure; });
    const w = outboxWorld({ encrypt });
    await w.flush();
    expect(w.queue.get(PEER)).toEqual([w.item]);
    expect(w.item.attempts).toBe(1);
    expect(w.snapshots.at(-1)[0][1][0].text).toBe('hello');
    expect(w.peer.dc.send).not.toHaveBeenCalled();
  });

  it('retains a socket exception and retries the same ciphertext, not a new ratchet message', async () => {
    const w = outboxWorld();
    w.peer.dc.send.mockImplementation(() => { throw new Error('closed mid-send'); });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.ack.size).toBe(0);
    const sent = w.peer.dc.send.mock.calls[0][0];
    w.advance(5000);
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.peer.dc.send.mock.calls[1][0]).toBe(sent);
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
  });

  it('a socket write without a storage ACK neither removes nor marks delivered', async () => {
    const w = outboxWorld();
    w.peer.dc.send.mockImplementation(() => {});
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
    expect(w.D.stat).toHaveBeenCalledWith('directNoAck');
  });

  it('single-flights concurrent timer/reconnect flushes through a deferred storage ACK', async () => {
    const w = outboxWorld();
    let sent;
    const didSend = new Promise(resolve => { sent = resolve; });
    w.peer.dc.send.mockImplementation(sent);
    const first = w.flush();
    await didSend;
    const second = w.flush();
    expect(second).toBe(first);
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.ack.resolve(PEER, NOW)).toBe(true);
    await Promise.all([first, second]);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.snapshots.at(-1)[0][1]).toHaveLength(0);
    expect(w.records.get(ME + ':' + NOW).ack).toBe(true);
  });

  it('removes after a successful sealed deposit, but records only deposited', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.D.post).toHaveBeenCalledWith(expect.anything(), '/sealed/send', expect.objectContaining({ to: PEER.slice(0, 12) }), expect.any(Function));
    expect(w.records.get(w.item.meta.msgId)).toMatchObject({ dep: true, failed: false });
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
  });

  it('retains a rejected deposit and its identical sealed wire across reload', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null, post: vi.fn(async () => ({ ok: false, status: 503 })) });
    await w.flush();
    const first = w.D.post.mock.calls[0][2];
    const restored = structuredClone(w.queue.get(PEER));
    w.delivery.stop();
    w.queue.set(PEER, restored);
    const delivery = createAppOutbox(w.D);
    await delivery.flush(PEER);
    expect(w.D.post).toHaveBeenCalledTimes(1);
    w.advance(5000);
    await delivery.flush(PEER);
    expect(w.D.post.mock.calls[1][2]).toEqual(first);
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.D.buildWire).toHaveBeenCalledTimes(1);
    expect(restored[0].attempts).toBe(2);
  });

  it('enforces bounded 5/10/20/40s backoff and marks the exact message failed after five attempts', async () => {
    const w = outboxWorld({ encrypt: vi.fn(async () => null) });
    const neighbor = { msgId: 'neighbor', ts: NOW + 1, mine: true, text: 'not the failed message' };
    w.records.set(neighbor.msgId, neighbor);
    await w.flush();
    for (const delay of [5000, 10000, 20000, 40000]) {
      expect(w.item.nextAt - w.now()).toBe(delay);
      await w.flush();
      const attempts = w.item.attempts;
      w.advance(delay - 1);
      await w.flush();
      expect(w.item.attempts).toBe(attempts);
      w.advance(1);
      await w.flush();
    }
    expect(w.D.encrypt).toHaveBeenCalledTimes(5);
    expect(w.item.failed).toBe(true);
    expect(w.records.get(w.item.meta.msgId).failed).toBe(true);
    expect(w.records.get('neighbor').failed).toBeUndefined();
    w.advance(100000);
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledTimes(5);
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('preserves authenticated original ID, timestamp and deadline on retries and stops at expiry', async () => {
    const meta = { msgId: ME + ':' + NOW, ts: NOW, disappearAt: NOW + 30000, authenticated: true };
    const text = encodeExpiry('timed', meta, 'text');
    const w = outboxWorld({ items: [{ text, meta, ts: NOW, attempts: 0 }] });
    w.peer.dc.send.mockImplementation(() => { throw new Error('socket'); });
    await w.flush();
    w.advance(5000);
    await w.flush();
    for (const [wire] of w.peer.dc.send.mock.calls) expect(JSON.parse(wire)).toMatchObject({ ts: NOW, disappearAt: NOW + 30000 });
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.D.encrypt).toHaveBeenCalledWith(text, PEER);
    expect(w.item.meta).toEqual(meta);
    w.advance(25000);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed retry clickable without broadcasting when its save aborts', async () => {
    const notify = vi.fn();
    const w = outboxWorld({ notify });
    Object.assign(w.item, { attempts: 5, failed: true, nextAt: NOW + 1000 });
    w.D.persist.mockResolvedValueOnce(false);
    await w.delivery.retry(PEER, w.item);
    expect(w.item).toMatchObject({ attempts: 5, failed: true, nextAt: NOW + 1000 });
    expect(notify).not.toHaveBeenCalled();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    await w.delivery.retry(PEER, w.item);
    expect(notify).toHaveBeenCalledOnce();
    expect(w.peer.dc.send).toHaveBeenCalledOnce();
  });

  it('persists a manual retry even while a later send is awaiting a relay receipt', async () => {
    let release, started;
    const posting = new Promise(resolve => { started = resolve; });
    const notify = vi.fn();
    const w = outboxWorld({ peer: () => null, canRelay: () => true, notify, items: [
      { ts: NOW, text: 'retry me', failed: true, attempts: 5, meta: { msgId: ME + ':' + NOW } },
      { ts: NOW + 1, text: 'sending', attempts: 0, meta: { msgId: ME + ':' + (NOW + 1) } },
    ] });
    w.D.post.mockImplementationOnce(() => { started(); return new Promise(resolve => { release = resolve; }); });
    notify.mockImplementation(() => expect(w.snapshots.at(-1)[0][1][0]).toMatchObject({ failed: false, attempts: 0 }));
    const running = w.flush();
    await posting;
    const retry = w.delivery.retry(PEER, w.item);
    await Promise.resolve();
    expect(notify).toHaveBeenCalledOnce();
    release(Response.json({ ok: true, ack: NOW }));
    await Promise.all([running, retry]);
    expect(w.D.post.mock.calls.map(([, , body]) => JSON.parse(body.envelope).ts)).toEqual([NOW + 1, NOW]);
    expect(w.queue.get(PEER)).toEqual([]);
  });

  it('manual retry resets capped attempts, clears failed status and keeps the original deadline/ciphertext', async () => {
    const w = outboxWorld({ items: [{ text: 'retry', ts: NOW, meta: { msgId: ME + ':' + NOW, disappearAt: NOW + 30000 }, failed: true, attempts: 5, env: { ts: NOW, payload: 'original', disappearAt: NOW + 30000 } }] });
    w.records.get(w.item.meta.msgId).failed = true;
    await w.delivery.retry(PEER, w.item);
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.peer.dc.send).toHaveBeenCalledWith(JSON.stringify(w.item.env));
    expect(w.records.get(w.item.meta.msgId)).toMatchObject({ ack: true, failed: false, disappearAt: NOW + 30000 });
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('does not send through a blocked/unverified contact', async () => {
    const w = outboxWorld({ permit: vi.fn(async () => false) });
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.item.attempts).toBe(0);
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('keeps the existing keyboard-accessible failed retry affordance on the matching bubble', async () => {
    const attrs = new Map();
    const el = { setAttribute: (key, val) => attrs.set(key, val), removeAttribute: key => attrs.delete(key) };
    const w = outboxWorld({ encrypt: async () => null, contact: () => ({ pubB64: PEER }),
      dom: () => ({ querySelectorAll: () => [{ dataset: { msgid: ME + ':' + NOW }, querySelector: () => el }] }),
    });
    w.item.attempts = 4;
    await w.flush();
    expect(el.className).toBe('msg-status failed');
    expect(el.textContent).toBe('✗');
    expect(el.title).toBe('sendFailed');
    expect(Object.fromEntries(attrs)).toEqual({ 'data-action': 'retry-msg', role: 'button', tabindex: '0' });
  });

  it('removes from the current queue even when an expiry sweep replaces its array during a send', async () => {
    const w = outboxWorld();
    w.D.buffer.mockImplementation(async () => { w.queue.set(PEER, [...w.queue.get(PEER)]); });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
  });

  it('pin mismatches withhold every copy, never count as a successful deposit', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null, origin: () => false, verdict: async () => 'mismatch' });
    await w.flush();
    expect(w.D.post).not.toHaveBeenCalled();
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it.each([new Response('', { status: 503 }), new Response('invalid'), Response.json({ dedup: true })])('tries the next home after a refused or unconfirmed sealed deposit', async first => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null,
      homes: async () => ({ homes: [{ url: 'https://first.test' }, { url: 'https://second.test' }] }),
      post: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(Response.json({ ack: NOW })),
    });
    await w.flush();
    expect(w.D.post).toHaveBeenCalledTimes(2);
    expect(w.D.post.mock.calls.map(call => call[1])).toEqual(['/sealed/send', '/sealed/send']);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('retains after storage failure without sending unpersisted ciphertext', async () => {
    const w = outboxWorld({ persist: vi.fn(async () => false) });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
  });

  it('does not resend a confirmed handoff if persisting queue removal fails', async () => {
    const w = outboxWorld();
    w.D.persist.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    w.advance(5000);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
  });

  it('cannot continue an old account send after stop during encryption', async () => {
    let finish, started;
    const didStart = new Promise(resolve => { started = resolve; });
    const w = outboxWorld({ encrypt: vi.fn(() => { started(); return new Promise(resolve => { finish = resolve; }); }) });
    const flush = w.flush();
    await didStart;
    w.delivery.stop();
    const snapshots = w.snapshots.length;
    finish('old-account-ciphertext');
    await flush;
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.snapshots).toHaveLength(snapshots);
  });

  it('is bridged, account-stopped, periodically retried and routed through the existing vault-aware settings store', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
    expect(html).toContain("import * as outbox from './src/app/outbox.js?expiry=11'");
    expect(html).toContain('globalThis.__breezeOutbox.createAppOutbox(');
    expect(html).toContain('persist: () => _persistOutbox(accountDb)');
    expect(html).toContain('failed: m.failed, ack: m.ack, dep: m.dep, readAt: m.readAt');
    expect(html).toContain('_outboxDelivery?.stop();');
    expect(html).toContain("for (const pub of _outbox.keys()) flushOutbox(pub).catch");
    expect(html).toContain('env');
    expect(sw).toContain("'/src/app/outbox.js?expiry=11'");
  });
});
