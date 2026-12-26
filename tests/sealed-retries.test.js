import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sealMeta, unsealMeta } from '../src/crypto/seal.js';
import { createRelayRetryStore } from '../src/app/relay-retry.js';
import * as quota from '../src/app/quota.js';
import * as outbox from '../src/app/outbox.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end));
const ORIGIN = 'https://relay.test';
const OTHER = 'https://other.test';
const subtle = crypto.subtle;
const META = { from: 'sender000001', fromPub: 'sender-public-key', fromName: 'Private sender',
  sig: 'author-signature', sigPub: 'signing-public-key', replyTo: { text: 'Private preview' }, selfSync: true, acctRoot: 'account-root' };

async function world({ caps = ['seal-v2'], contact = true } = {}) {
  const key = await subtle.generateKey('X25519', true, ['deriveBits']);
  const pub = btoa(String.fromCharCode(...new Uint8Array(await subtle.exportKey('raw', key.publicKey))));
  const to = pub.slice(0, 12);
  const payload = { to, ts: 1755000000000, ...META,
    payload: JSON.stringify({ t: 'pkm', ik: [11, 22, 33, 44], ct: 'ratchet ciphertext' }) };
  const state = { caps, status: 200, sealed: 200, plain: 200 };
  const stores = { contacts: new Map(contact ? [[to, { id: to, pubB64: pub }]] : []), settings: new Map(), messages: new Map() };
  const ls = new Map();
  const post = vi.fn(async (path, body, relay = ORIGIN) => {
    if (path === '/prekey/status') return new Response(JSON.stringify({ identityKey: pub, caps: state.caps }), { status: state.status });
    const status = path === '/sealed/send' ? state.sealed : state.plain;
    if (status === 'throw') throw new Error('Offline');
    return new Response(JSON.stringify(state.receipt ?? { ack: state.ack ?? true }), { status, headers: state.headers });
  });
  const seal = vi.fn((...args) => sealMeta(subtle, ...args));
  let timer;
  const deps = {
    window: { __breezeRelayRetry: { createRelayRetryStore }, __breezeOutbox: outbox, __breezeQuota: quota }, _ac: new AbortController(),
    _vault: { isBlocked: () => false }, dbName: 'test', navigator: {},
    _tabChannel: { addEventListener: vi.fn() }, broadcastToTabs: vi.fn(),
    API: ORIGIN + '/api', MS: { SEC: 1000, MIN: 60000, HOUR: 3600000, DAY: 86400000 }, CONFIG: { SEAL_V2_ENABLED: true },
    CAPS_SEAL_V2: 'seal-v2', _settings: {}, myId: META.from, myPubB64: META.fromPub,
    postAPIRaw: (path, body, opts) => opts?.canSend && !opts.canSend() ? null :
      post(path, body, typeof opts === 'string' ? opts : ORIGIN),
    _servingRelayUrl: () => ORIGIN, isOriginRelay: e => e.url === ORIGIN,
    _normalizeRelayUrl: url => new URL(url).origin,
    _parsePeerCaps: data => data?.caps || [], sealMeta: seal,
    correctedNow: Date.now, dbGet: async (store, id) => structuredClone(stores[store]?.get(id)),
    dbPut: vi.fn(async (store, value, id) => stores[store].set(id, structuredClone(value))),
    _deviceRevocation: { allowed: async () => null }, _contactVerify: { permit: async () => true },
    _updateOutboxBadge: vi.fn(), updateMsgStatus: vi.fn(), registerBackgroundSync: vi.fn(),
    _dbg: vi.fn(), _diagBump: vi.fn(), showToast: vi.fn(), announceToSR: vi.fn(), auditLog: vi.fn(), t: s => s,
    setTimeout: vi.fn(fn => { timer = fn; return 1; }), clearTimeout: vi.fn(),
    localStorage: { getItem: id => ls.get(id), removeItem: id => ls.delete(id) },
  };
  const w = new Function(...Object.keys(deps), `
    let _isOffline = false;
    const db = {}, _currentAccountDb = db;
    ${slice('// Broadcast IDs only.', 'function paintMessageChange(')}
    ${slice('const _retryQueue = [];', '// ---- Multi-device (Phase 1) ----')}
    ${slice('const _sealCapsCache = new Map();', '// ONE fan-out')}
    ${slice('// Stage-2 step 6: contacts', 'function scheduleRetry()')}
    ${slice('function scheduleRetry()', '// v3.6: Outbox badge')}
    _contactRelayVerdict = async () => 'ok';
    _contactRelayPost = (entry, path, body) => postAPIRaw(path, body, entry.url);
    return { relaySend, scheduleRetry, _retryQueue, _retryStore, _sealCapsCache, _buildWire, _depositCopy, _loadRetryQueue,
      setOffline: value => { _isOffline = value; } };
  `)(...Object.values(deps));
  return { ...w, ...deps, state, stores, ls, key, pub, to, payload, post, seal,
    retry: async () => { const fn = timer; timer = null; if (fn) await fn(); },
    deposits: () => post.mock.calls.filter(([path]) => path.endsWith('/send')),
    enqueue: item => { w._retryQueue.push(item); w.scheduleRetry(); },
  };
}

function assertSealed(body) {
  const wire = JSON.parse(body.envelope);
  expect(Object.keys(wire).sort()).toEqual(['payload', 'se', 'sv', 'to', 'ts']);
  expect(wire.sv).toBe(2);
  expect(wire.se.ct.length).toBeGreaterThan(0);
  for (const value of [META.from, META.fromPub, META.fromName, META.sig, META.sigPub, META.acctRoot, META.replyTo.text, '11,22,33,44']) {
    expect(JSON.stringify(body)).not.toContain(value);
  }
  expect(JSON.parse(wire.payload).ik).toBeUndefined();
  return wire;
}

describe('deployed sealed sender retries and fallbacks', () => {
  it.each(['blocked', 'replaced', 'unavailable'])('checks the %s contact before retry after reload', async state => {
    const w = await world();
    const item = { to: w.to, sealPub: w.pub, payload: w.payload, attempts: 0 };
    w.stores.settings.set('retryQueue', [item]);
    w.stores.contacts.set(w.to, state === 'unavailable' ? null :
      { id: w.to, pubB64: state === 'replaced' ? 'other' : w.pub, blocked: state === 'blocked' });
    await w._loadRetryQueue();
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w.stores.settings.get('retryQueue')).toEqual(state === 'unavailable' ? [item] : []);
    expect(w.updateMsgStatus).not.toHaveBeenCalled();
  });

  it('checks the original contact for a queued copy to a linked device', async () => {
    const w = await world({ contact: false });
    const root = { id: 'root', pubB64: 'root-public' };
    w.stores.contacts.set(root.id, root);
    w.setOffline(true);
    await w.relaySend(w.to, { ...w.payload, selfSync: false }, w.pub, root);
    expect(w.stores.settings.get('retryQueue')[0].recipientId).toBe(root.id);
    root.blocked = true;
    w.setOffline(false);
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
  });

  it.each(['send', 'retry'])('cancels legacy fallback and late enqueue when blocked during a %s', async kind => {
    const w = await world({ caps: [] });
    const pending = Promise.withResolvers();
    w.post.mockImplementation(async path => path.endsWith('/send') ? pending.promise :
      new Response(JSON.stringify({ identityKey: w.pub, caps: [] })));
    if (kind === 'retry') w.enqueue({ to: w.to, payload: w.payload, sealPub: w.pub, attempts: 0 });
    const flight = kind === 'retry' ? w.retry() : w.relaySend(w.to, w.payload, w.pub);
    await vi.waitFor(() => expect(w.deposits()).toHaveLength(1));
    const canceled = w._retryStore.cancelRecipient(w.to);
    pending.resolve(new Response('{}', { status: 503 }));
    await Promise.all([flight, canceled]);
    expect(w.deposits().map(([path]) => path)).toEqual(['/sealed/send']);
    expect(w._retryQueue).toEqual([]);
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
  });

  it.each(['sealed', 'legacy'])('keeps a %s deletion until a duplicate has a real receipt', async path => {
    const w = await world(path === 'legacy' ? { caps: [] } : {});
    if (path === 'legacy') w.state.sealed = 503;
    const signal = { ...w.payload, isSignal: true };
    w.state.receipt = { ok: true, dedup: true };
    expect(await w.relaySend(w.to, signal, w.pub, undefined, true, undefined, { type: 'delete' })).toBe(false);
    const [saved] = w.stores.settings.get('retryQueue');
    expect(saved).toMatchObject({ to: w.to, attempts: 0, payload: signal, wire: w.deposits()[0][1].envelope });
    expect(saved.edit).toBeUndefined();
    w.state.receipt = { ack: false };
    await w.retry();
    expect(w.stores.settings.get('retryQueue')).toEqual([{ ...saved, attempts: 1, relays: [{ url: ORIGIN, pin: '' }] }]);
    expect(w.updateMsgStatus).not.toHaveBeenCalled();
    w.state.receipt = { ok: true, dedup: true, ack: Date.now() };
    await w.retry();
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
    expect(w.deposits().filter(([p]) => p === '/sealed/send').map(([, body]) => body.envelope))
      .toEqual([saved.wire, saved.wire, saved.wire]);
    if (path === 'legacy') expect(w.deposits().filter(([p]) => p === '/msg/send')).toHaveLength(3);
  });

  it.each(['current', 'superseded', 'expired', 'deleted'])('checks a %s edit against its conversation before retrying a device copy', async state => {
    const w = await world();
    const edit = { contactId: 'g_team', msgId: 'origin:1000', editId: 'revision' };
    const signal = { ...w.payload, groupId: edit.contactId, isSignal: true };
    w.state.receipt = { dedup: true };
    expect(await w.relaySend(w.to, signal, w.pub, undefined, true, undefined, edit)).toBe(false);
    const [saved] = w.stores.settings.get('retryQueue');
    expect(saved.edit).toEqual(edit);
    expect(saved.wire).not.toContain(edit.editId);
    w.stores.messages.set(edit.msgId, { ...edit, mine: true, deleted: state === 'deleted',
      editId: state === 'superseded' ? 'new' : edit.editId, disappearAt: state === 'expired' ? Date.now() : undefined });
    w.state.receipt = { ack: true };
    await w.retry();
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
    expect(w.deposits()).toHaveLength(state === 'current' ? 2 : 1);
    expect(w.deposits().at(-1)[1].envelope).toBe(saved.wire);
  });

  it('never treats a malformed receipt as a successful origin or alternate-home deposit', async () => {
    const w = await world();
    w.state.ack = 'false';
    expect(await w.relaySend(w.to, w.payload, w.pub)).toBe(false);
    expect(await w._depositCopy({ url: OTHER }, w.to, { sv: 2 }, w.payload)).toEqual({ ok: false, ack: false });
    expect(w.updateMsgStatus).not.toHaveBeenCalled();
  });

  it('does nothing with an empty retry queue', async () => {
    const w = await world();
    w.scheduleRetry(); await w.retry();
    expect(w.post).not.toHaveBeenCalled();
  });

  it('preserves the recipient key offline and seals the retry, including the bootstrap identity', async () => {
    const w = await world({ contact: false });
    w.setOffline(true);
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w.post).not.toHaveBeenCalled();
    expect(w._retryQueue[0].sealPub).toBe(w.pub);
    expect(w.stores.settings.get('retryQueue')[0].sealPub).toBe(w.pub);
    w.setOffline(false);
    await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    const [[path, body]] = w.deposits();
    expect(path).toBe('/sealed/send');
    const wire = assertSealed(body);
    expect(await unsealMeta(subtle, w.key.privateKey, wire.se, w.to, w.payload.ts)).toEqual({ ...META, _pkik: [11, 22, 33, 44] });
  });

  it.each([503, 'throw'])('never downgrades a failed capable send (%s), and retries the same wire', async failure => {
    const w = await world();
    w.state.sealed = failure;
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w._retryQueue).toHaveLength(1);
    const first = w.deposits()[0][1];
    assertSealed(first);
    await w.retry();
    expect(w._retryQueue).toHaveLength(1);
    expect(w.deposits().every(([path]) => path === '/sealed/send')).toBe(true);
    w.state.sealed = 200;
    await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    expect(w.deposits().every(([, body]) => body.envelope === first.envelope)).toBe(true);
  });

  it('keeps a failed seal queued without consuming delivery attempts or sending plaintext', async () => {
    const w = await world();
    w.seal.mockResolvedValue(null);
    await w.relaySend(w.to, w.payload, w.pub);
    for (let i = 0; i < 4; i++) await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue[0].attempts).toBe(0);
    w.seal.mockImplementation((...args) => sealMeta(subtle, ...args));
    await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    assertSealed(w.deposits()[0][1]);
  });

  it.each([[], undefined])('retains legacy delivery only after a successful legacy capability answer (%s)', async caps => {
    const w = await world(); w.state.caps = caps;
    w.state.sealed = 503;
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w.deposits().map(([path]) => path)).toEqual(['/sealed/send', '/msg/send']);
    expect(w.deposits()[1][1]).toEqual(w.payload);
    w.enqueue({ to: w.to, payload: w.payload, attempts: 0 });
    await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    expect(w.deposits().at(-1)[0]).toBe('/msg/send');
  });

  it.each([404, 429, 503])('queues an unknown peer on capability HTTP %s rather than guessing legacy', async status => {
    const w = await world(); w.state.status = status;
    await w.relaySend(w.to, w.payload, w.pub);
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue[0].attempts).toBe(0);
    w.state.status = 200;
    await w.retry();
    assertSealed(w.deposits()[0][1]);
  });

  it('does not treat a malformed capability answer as legacy', async () => {
    const w = await world(); w.state.caps = 'seal-v2';
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue).toHaveLength(1);
  });

  it('keeps a known-capable peer sealed after cache expiry and a failed refresh', async () => {
    const w = await world();
    w._sealCapsCache.set(w.to, { ok: true, pub: w.pub, ts: 0 });
    w.state.status = 503;
    w.enqueue({ to: w.to, payload: w.payload, attempts: 0 });
    await w.retry();
    assertSealed(w.deposits()[0][1]);
  });

  it('cannot use an expired negative cache entry to downgrade during an outage', async () => {
    const w = await world();
    w._sealCapsCache.set(w.to, { ok: false, pub: w.pub, ts: 0 });
    w.state.status = 503;
    w.enqueue({ to: w.to, payload: w.payload, attempts: 0 });
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue[0].attempts).toBe(0);
  });

  it('does not downgrade when local sealing is disabled for a capable recipient', async () => {
    const w = await world(); w.CONFIG.SEAL_V2_ENABLED = false;
    await w.relaySend(w.to, w.payload, w.pub);
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue[0].attempts).toBe(0);
  });

  it.each(['malformed JSON', 'wrong identity'])('queues rather than guessing legacy on %s', async kind => {
    const w = await world();
    w.post.mockResolvedValue(new Response(kind === 'malformed JSON' ? '{' : JSON.stringify({ identityKey: 'another-peer', caps: [] })));
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w.deposits()).toEqual([]);
    expect(w._retryQueue).toHaveLength(1);
  });

  it.each(['idb', 'localStorage'])('reseals pre-change ordinary queue entries restored from %s', async source => {
    const w = await world({ contact: false });
    const saved = [{ to: w.to, payload: w.payload, attempts: 2 }];
    if (source === 'idb') w.stores.settings.set('retryQueue', saved);
    else w.ls.set('brz-retry-queue', JSON.stringify(saved));
    await w._loadRetryQueue(); await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    assertSealed(w.deposits()[0][1]);
  });

  it.each(['idb', 'localStorage'])('keeps restored %s entries durable until a confirmed retry', async source => {
    const w = await world();
    const item = { to: w.to, payload: w.payload, sealPub: w.pub, attempts: 1 };
    if (source === 'idb') w.stores.settings.set('retryQueue', [item]);
    else w.ls.set('brz-retry-queue-0', JSON.stringify([item]));
    await w._loadRetryQueue();
    expect(w.stores.settings.get('retryQueue')).toEqual([item]);
    expect(w.ls.size).toBe(0);
    w.state.ack = false;
    await w.retry();
    expect(w.updateMsgStatus).not.toHaveBeenCalled();
    expect(w.stores.settings.get('retryQueue')).toMatchObject([{ attempts: 2 }]);
    w.state.ack = true;
    await w.retry();
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
    expect(w.deposits()[1][1]).toEqual(w.deposits()[0][1]);
    expect(w.updateMsgStatus).toHaveBeenCalledOnce();
  });

  it('keeps the emergency copy if migration to IndexedDB fails', async () => {
    const w = await world();
    const saved = JSON.stringify([{ to: w.to, payload: w.payload, attempts: 1 }]);
    w.ls.set('brz-retry-queue-0', saved);
    w.dbPut.mockResolvedValueOnce(false);
    await w._loadRetryQueue();
    expect(w.ls.get('brz-retry-queue-0')).toBe(saved);
    expect(w._retryQueue).toEqual([]);
  });

  it('leaves a legacy emergency copy for its own account', async () => {
    const w = await world();
    const saved = JSON.stringify([{ to: w.to, payload: { ...w.payload, from: 'other' } }]);
    w.ls.set('brz-retry-queue', saved);
    await w._loadRetryQueue();
    await w.retry();
    expect(w.ls.get('brz-retry-queue')).toBe(saved);
    expect(w.deposits()).toEqual([]);
  });

  it('keeps a monthly quota in the queue and wakes for another mailbox without overtaking its own', async () => {
    const w = await world({ caps: [] });
    w.state.sealed = 429;
    w.state.receipt = { code: 'USAGE_QUOTA_EXCEEDED', quotaScope: 'monthly', retryAfter: 31 * 86400 };
    const start = Date.now();
    await w.relaySend(w.to, w.payload, w.pub);
    const [first] = w.stores.settings.get('retryQueue');
    expect(first.notBefore).toBeGreaterThanOrEqual(start + 31 * w.MS.DAY);
    expect(w.setTimeout.mock.calls.at(-1)[1]).toBe(w.MS.DAY);
    expect(w.deposits().map(([path]) => path)).toEqual(['/sealed/send']);
    expect(w.showToast).toHaveBeenCalledWith('toastQuotaExceeded', 'error');
    w.setOffline(true);
    await w.relaySend(w.to, { ...w.payload, ts: w.payload.ts + 1 }, w.pub);
    expect(w.clearTimeout).not.toHaveBeenCalled();
    const other = 'other0000001';
    w._sealCapsCache.set(other, { ok: false, ts: Date.now() });
    await w.relaySend(other, { ...w.payload, to: other }, w.pub);
    expect(w.clearTimeout).toHaveBeenCalledOnce();
    expect(w.setTimeout.mock.calls.at(-1)[1]).toBe(5000);
    w.setOffline(false);
    w.state.sealed = 200;
    w.state.receipt = { ack: true };
    await w.retry();
    expect(w.deposits().map(([, body]) => body.to)).toEqual([w.to, other]);
    expect(w.stores.settings.get('retryQueue')).toMatchObject([first, { to: w.to, attempts: 0 }]);
  });

  it('shares successive 429s across tabs without consuming a retry or falling back to plain', async () => {
    const w = await world({ caps: [] }), other = await world({ caps: [] });
    other.stores.settings = w.stores.settings;
    w.setOffline(true);
    await w.relaySend(w.to, w.payload, w.pub);
    w.setOffline(false);
    await other._loadRetryQueue();
    w.state.sealed = 429;
    w.state.headers = { 'Retry-After': '60' };
    w.state.receipt = { code: 'MAILBOX_RATE_LIMITED', retryAfter: 30 };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (let round = 0; round < 5; round++) {
        const now = Date.now();
        await w.retry();
        await other.retry();
        expect(w.stores.settings.get('retryQueue')).toMatchObject([{ attempts: 0, notBefore: now + 60_000 }]);
        expect(other._retryQueue[0].notBefore).toBe(now + 60_000);
        clock.mockReturnValue(now + 59_999);
        await other.retry();
        expect(other.deposits()).toHaveLength(0);
        clock.mockReturnValue(now + 60_000);
      }
      expect(w.deposits().map(([path]) => path)).toEqual(Array(5).fill('/sealed/send'));
      other._sealCapsCache.set(w.to, { ok: false, ts: Date.now() });
      await other.retry();
      expect(other.deposits()[0][1]).toEqual(w.deposits()[0][1]);
      expect(w.stores.settings.get('retryQueue')).toEqual([]);
      expect(w.stores.settings.has('deadLetterQueue')).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it('exhausts only the failing relay while its sibling waits, then retries only the failed home manually', async () => {
    const w = await world();
    const deadline = Date.now() + 60_000;
    const failed = { url: ORIGIN, pin: '' }, limited = { url: OTHER, pin: '', notBefore: deadline };
    await w._retryStore.enqueue({ to: w.to, sealPub: w.pub, payload: w.payload, attempts: 0, relays: [failed, limited] });
    w.scheduleRetry();
    w.state.sealed = 503;
    for (let i = 0; i < 4; i++) await w.retry();
    expect(w.deposits().map(([, , relay]) => relay)).toEqual(Array(3).fill(ORIGIN));
    expect(w.stores.settings.get('retryQueue')).toMatchObject([{ notBefore: deadline, attempts: 0 }]);
    w.state.sealed = 200;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline);
    try {
      await w.retry(); await w.retry();
      expect(w.deposits().map(([, , relay]) => relay)).toEqual([ORIGIN, ORIGIN, ORIGIN, OTHER]);
      expect(w.stores.settings.get('deadLetterQueue')).toMatchObject([{ relays: [failed] }]);
      await w._retryStore.requeueFailed(() => w.stores.settings.get('deadLetterQueue'),
        rows => w.stores.settings.set('deadLetterQueue', rows));
      w.scheduleRetry();
      await w.retry();
      expect(w.deposits().at(-1)[2]).toBe(ORIGIN);
      expect(w.stores.settings.get('retryQueue')).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it('persists a rate-limited legacy fallback without sending before Retry-After', async () => {
    const w = await world({ caps: [] });
    w.state.sealed = 503;
    w.state.plain = 429;
    await w.relaySend(w.to, w.payload, w.pub);
    expect(w.stores.settings.get('retryQueue')[0].notBefore).toBeGreaterThan(Date.now());
    expect(w.deposits()).toHaveLength(2);
    await w.retry();
    expect(w.deposits()).toHaveLength(2);
    expect(w._retryQueue[0].attempts).toBe(0);
  });

  it('does not send queued copies to a device revoked before recovery', async () => {
    const w = await world();
    w.setOffline(true);
    await w.relaySend(w.to, w.payload, w.pub);
    w._deviceRevocation.allowed = async () => false;
    w.setOffline(false);
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w.updateMsgStatus).not.toHaveBeenCalled();
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
  });

  it('transfers only the recoverable batch, after saving it with fresh attempts', async () => {
    const queue = [], read = vi.fn(async () => []), write = vi.fn(async () => true);
    const retry = createRelayRetryStore({ queue, read, write, active: () => true, lock: (_, fn) => fn(), log: vi.fn() });
    const failed = Array.from({ length: 51 }, (_, ts) => ({ to: 'recipient', payload: { ts }, attempts: 3, failedAt: 123 }));
    const store = vi.fn(async () => true);
    write.mockResolvedValueOnce(false);
    await expect(retry.requeueFailed(async () => failed, store)).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
    expect(queue).toEqual([]);
    expect(await retry.requeueFailed(async () => failed, store)).toBe(50);
    expect(store).toHaveBeenCalledWith(failed.slice(50));
    expect(write.mock.calls[1][0]).toEqual(queue);
    expect(queue[0]).toEqual({ to: 'recipient', payload: { ts: 0 }, attempts: 0 });
  });

  it('shares only the account and database, and ignores other tabs until both match', async () => {
    const first = await world(), second = await world();
    second.stores.settings = first.stores.settings;
    first.navigator.locks = { request: (_, opts, run) => run() };
    first.state.sealed = 503;
    await first.relaySend(first.to, first.payload, first.pub);
    expect(first.deposits()).toHaveLength(1);
    const scope = { dbName: first.dbName, account: first.myId };
    expect(first.broadcastToTabs).toHaveBeenCalledWith('retry-pending', scope);
    const [, receive] = second._tabChannel.addEventListener.mock.calls[0];
    const notify = data => receive({ data: { type: 'retry-pending', data } });
    await notify({ ...scope, dbName: 'other' });
    await notify({ ...scope, account: 'other' });
    expect(second._retryQueue).toEqual([]);
    await notify(scope);
    expect(second._retryQueue).toEqual(first._retryQueue);
    await second.retry();
    expect(second.deposits()).toEqual(first.deposits());
    expect(first.stores.settings.get('retryQueue')).toEqual([]);
  });

  it('merges another tab’s new work without replaying an already confirmed copy', async () => {
    const first = await world(), second = await world();
    second.stores.settings = first.stores.settings;
    first.setOffline(true);
    await first.relaySend(first.to, first.payload, first.pub);
    await second._loadRetryQueue();
    second.setOffline(true);
    await second.relaySend(second.to, second.payload, second.pub);
    first.setOffline(false);
    await first.retry();
    expect(first.stores.settings.get('retryQueue')).toMatchObject([{ to: second.to }]);
    second.setOffline(false);
    await second.retry();
    expect(second.deposits()).toHaveLength(0);
    await second.retry();
    expect(second.deposits().map(([, body]) => body.to)).toEqual([second.to]);
    expect(first.stores.settings.get('retryQueue')).toEqual([]);
  });

  it('does not spend another retry when a second tab has just attempted the same deposit', async () => {
    const first = await world(), second = await world();
    second.stores.settings = first.stores.settings;
    first.state.sealed = 503;
    await first.relaySend(first.to, first.payload, first.pub);
    await second._loadRetryQueue();
    await first.retry();
    await second.retry();
    expect(second.deposits()).toHaveLength(0);
    expect(second._retryQueue[0].attempts).toBe(1);
    await second.retry();
    expect(second.deposits()[0][1]).toEqual(first.deposits()[0][1]);
    await first.retry();
    expect(first._retryQueue).toEqual([]);
  });

  it('does not start a pending deposit after switching accounts', async () => {
    const w = await world();
    w.setOffline(true);
    await w.relaySend(w.to, w.payload, w.pub);
    w.setOffline(false);
    w._ac.abort();
    await w.retry();
    expect(w.deposits()).toEqual([]);
    expect(w.stores.settings.get('retryQueue')).toMatchObject([{ to: w.to }]);
  });

  it('continues after exhausting one recipient and retains it if dead-letter storage fails', async () => {
    const w = await world();
    const exhausted = { to: w.to, payload: w.payload, sealPub: w.pub, attempts: 3, relays: [{ url: OTHER }] };
    const next = { to: w.to, payload: { ...w.payload, ts: w.payload.ts + 1 }, attempts: 0 };
    w.enqueue(exhausted);
    w.enqueue(next);
    w.dbPut.mockResolvedValueOnce(false);
    await w.retry();
    expect(w.stores.settings.get('retryQueue')).toEqual([next, exhausted]);
    await w.retry();
    expect(w.deposits()[0][1].to).toBe(w.to);
    await w.retry();
    expect(w.stores.settings.get('deadLetterQueue')).toMatchObject([exhausted]);
    expect(w.stores.settings.get('retryQueue')).toEqual([]);
    w.enqueue({ ...exhausted });
    w.enqueue({ ...next });
    await w.retry();
    await w.retry();
    expect(w.deposits()).toHaveLength(2);
  });

  it('keeps a pending deposit in snapshots and prevents a second timer during the request', async () => {
    const w = await world();
    const pending = Promise.withResolvers();
    w.seal.mockImplementationOnce(() => pending.promise);
    const first = { to: w.to, payload: w.payload, sealPub: w.pub, attempts: 0 };
    w.enqueue(first);
    const flight = w.retry();
    await vi.waitFor(() => expect(w.seal).toHaveBeenCalledOnce());
    const newer = { ...w.payload, ts: w.payload.ts + 1 };
    w.setOffline(true);
    await w.relaySend(w.to, newer, w.pub);
    w.setOffline(false);
    expect(w.stores.settings.get('retryQueue')).toMatchObject([first, { payload: newer }]);
    await w.retry();
    expect(w.deposits()).toHaveLength(0);
    pending.resolve(null);
    await flight;
    expect(w._retryQueue.map(item => item.payload.ts)).toEqual([newer.ts, first.payload.ts]);
  });

  it.each(['legacy', 'corrupt'])('reseals %s persisted fan-out wires and owes only unsuccessful relays', async kind => {
    const w = await world();
    w.state.sealed = 503;
    w.enqueue({ to: w.to, payload: w.payload, attempts: 0,
      wire: kind === 'legacy' ? JSON.stringify(w.payload) : '{', relays: [{ url: OTHER, pin: '' }] });
    await w.retry();
    expect(w._retryQueue).toHaveLength(1);
    const first = w.deposits()[0];
    expect(first[2]).toBe(OTHER);
    assertSealed(first[1]);
    expect(w.deposits().every(([path]) => path === '/sealed/send')).toBe(true);
    w.state.sealed = 200;
    await w.retry();
    expect(w._retryQueue).toHaveLength(0);
    expect(w.deposits()[1][1]).toEqual(first[1]);
  });

  it('keeps failed legacy retries queued instead of treating an HTTP error as delivery', async () => {
    const w = await world({ caps: [] });
    w.state.sealed = 503; w.state.plain = 503;
    w.enqueue({ to: w.to, payload: w.payload, attempts: 0 });
    await w.retry();
    expect(w._retryQueue).toHaveLength(1);
  });

  it('uses the same sealed wire on a capable peer alternate-home fallback', async () => {
    const w = await world();
    w.stores.contacts.get(w.to).home = [{ url: ORIGIN, pin: '' }, { url: OTHER, pin: '' }];
    w.post.mockImplementation(async (path, body, relay = ORIGIN) => {
      if (path === '/prekey/status') return new Response(JSON.stringify({ identityKey: w.pub, caps: ['seal-v2'] }));
      return new Response(JSON.stringify({ ack: true }), { status: relay === ORIGIN ? 503 : 200 });
    });
    await w.relaySend(w.to, w.payload, w.pub);
    const posts = w.deposits();
    expect(posts.map(([path]) => path)).toEqual(['/sealed/send', '/sealed/send']);
    expect(posts[1][2]).toBe(OTHER);
    expect(posts[1][1]).toEqual(posts[0][1]);
    assertSealed(posts[1][1]);
    expect(w._retryQueue).toHaveLength(0);
  });
});
