import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sendGroupFile } from '../src/app/group-file.js';
import { createStickersUI } from '../src/app/stickers.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function harness({ relays = [false], direct = false, encrypt = async () => 'cipher' } = {}) {
  const rows = new Map(), appended = [], toasts = [], statuses = [];
  const contact = { id: 'group', isGroup: true, members: relays.map((_, i) => ({ id: 'member' + i, pubB64: 'pub' + i })) };
  const relaySend = vi.fn(async id => relays[Number(id.slice(6))]);
  const _skDist = new Set();
  const distributeSenderKey = vi.fn(async (gid, pub) => _skDist.add(gid + ':' + pub));
  const deps = { myId: 'alice', myPubB64: 'alice-pub', myName: 'Alice', _expiryModule: null, _groupLive: null,
    _retryStore: { guard: (_, allowed) => allowed || (() => true) },
    _isSecondaryDevice: false, peers: direct ? { pub0: { connected: true, dc: { readyState: 'open', send: vi.fn() } } } : {},
    distributeSenderKey, _skDist, _isOffline: false, encryptGroupMsg: encrypt, _groupAuthor: { sign: async () => ({}) },
    _dbg: vi.fn(), _poolMap: async (xs, n, fn) => Promise.all(xs.map(fn)), relaySend,
    _directAck: { expect: () => Promise.resolve(true) }, CONFIG: { PROTOCOL_VERSION: 5 }, _p2pDirectStat: vi.fn(), updateMsgStatus: vi.fn(),
  };
  const start = html.indexOf('  async function _sendGroupTransport(');
  const transport = new Function('D', `const {${Object.keys(deps).join(',')}} = D;${html.slice(start, html.indexOf('  // Devices of a CONTACT', start))};return _sendGroupTransport;`)(deps);
  const D = { correctedNow: () => 1000, lastTs: () => 0, setLastTs() {}, myId: () => 'alice', myName: () => 'Alice',
    compressImage: async f => f, bufToB64: ab => Buffer.from(ab).toString('base64'), sendGroupTransport: transport,
    dbPut: vi.fn(async (store, row) => { if (store === 'messages') rows.set(row.msgId, { ...row }); return true; }),
    dbGet: vi.fn(async (store, id) => store === 'contacts' && id === contact.id ? structuredClone(contact) : null),
    appendMsg: (...args) => appended.push(args), updateMsgStatus: async (ts, state, id, msgId, _, { pending }) => {
      statuses.push(state); const row = rows.get(msgId); row.failed = state === 'failed'; row.dep = state === 'deposited';
      if (pending) row.groupPending = pending;
    }, renderContacts() {}, showToast: (...args) => toasts.push(args), t: x => x, dbg: vi.fn(),
  };
  const file = new File(['private group attachment'], 'private.txt', { type: 'text/plain' });
  return { D, rows, appended, toasts, statuses, relaySend, distributeSenderKey, contact, send: retry => sendGroupFile(D, contact, retry ? null : file, retry) };
}

describe('confirmed group file handoff', () => {
  it('retains failed bytes instead of claiming an unconfirmed send', async () => {
    const h = harness(); expect(await h.send()).toBe(false);
    expect([...h.rows.values()]).toEqual([expect.objectContaining({ failed: true, dep: false, fileData: expect.any(String) })]);
    expect(h.appended[0].at(-1).failed).toBe(true);
    expect(h.relaySend.mock.calls[0][4]).toBe(true);
    expect(h.toasts).toContainEqual(['sendFailed', 'error']);
  });
  it('narrows retries to unconfirmed original members still in the group', async () => {
    const h = harness({ relays: [false, true, false] });
    expect(await h.send()).toBe(false);
    const record = h.rows.get('alice:1000');
    expect(record).toMatchObject({ failed: true, dep: false, groupPending: ['member0', 'member2'] });
    h.contact.members[2] = { id: 'new', pubB64: 'new-pub' };
    h.relaySend.mockClear().mockResolvedValue(true);
    h.distributeSenderKey.mockClear();
    expect(await h.send(record)).toBe(true);
    expect(h.distributeSenderKey.mock.calls).toEqual([['group', 'pub0', true, 3]]);
    expect(h.relaySend.mock.calls.map(([id]) => id)).toEqual(['member0']);
    expect(record).toMatchObject({ failed: false, dep: true, groupPending: [] });
  });
  it('does not retry an old attachment to a new member when all targets left', async () => {
    const h = harness();
    await h.send();
    h.contact.members = [{ id: 'new', pubB64: 'new-pub' }];
    h.relaySend.mockClear().mockResolvedValue(true);
    expect(await h.send(h.rows.get('alice:1000'))).toBe(false);
    expect(h.relaySend).not.toHaveBeenCalled();
  });
  it('accepts a direct persistence ACK without a relay deposit', async () => {
    const h = harness({ direct: true });
    h.distributeSenderKey.mockResolvedValue(undefined);
    expect(await h.send()).toBe(true); expect(h.relaySend).not.toHaveBeenCalled();
    expect(h.statuses).toEqual(['delivered']);
  });
  it('keeps boolean results for cached modules that did not request a report', async () => {
    const h = harness({ relays: [true, false] });
    const send = () => h.D.sendGroupTransport(h.contact, 'file', 1000, 'alice:1000', null, {}, null, true, undefined, { redistribute: true });
    expect(await send()).toBe(false);
    h.relaySend.mockResolvedValue(true);
    expect(await send()).toBe(true);
  });
  it('only deposits to the member whose sender key was confirmed', async () => {
    const h = harness({ relays: [true, true] });
    h.distributeSenderKey.mockResolvedValueOnce(undefined);
    expect(await h.send()).toBe(false);
    expect(h.rows.get('alice:1000').groupPending).toEqual(['member0']);
    expect(h.relaySend.mock.calls.map(([id]) => id)).toEqual(['member1']);
  });
  it('does not report success for an empty group', async () => {
    const h = harness({ relays: [] }); expect(await h.send()).toBe(false); expect(h.statuses).toEqual(['failed']);
  });
  it('keeps a retryable file after encryption fails', async () => {
    const h = harness({ encrypt: async () => null }); expect(await h.send()).toBe(false);
    expect([...h.rows.values()][0].failed).toBe(true); expect(h.relaySend).not.toHaveBeenCalled();
  });
  it('does not hand off a file that could not be persisted', async () => {
    const h = harness(); h.D.dbPut.mockResolvedValue(false); expect(await h.send()).toBe(false);
    expect(h.appended).toEqual([]); expect(h.relaySend).not.toHaveBeenCalled();
  });
  it('retries the durable record with its original id and bytes without another bubble', async () => {
    let encryptions = 0;
    const h = harness({ encrypt: async () => 'cipher-' + ++encryptions }); await h.send(); const record = { ...h.rows.get('alice:1000') };
    h.relaySend.mockResolvedValue(true); expect(await h.send(record)).toBe(true);
    expect(h.rows.size).toBe(1); expect(h.appended).toHaveLength(1);
    expect(h.rows.get(record.msgId)).toMatchObject({ failed: false, fileData: record.fileData, ts: record.ts });
    expect(record.groupRetry).toBeUndefined();
    expect(h.relaySend.mock.calls.map(call => call[1].payload)).toEqual(['cipher-1', 'cipher-2']);
    expect(h.distributeSenderKey).toHaveBeenLastCalledWith('group', 'pub0', true, 1);
  });
  it('serializes concurrent retry clicks', async () => {
    const h = harness(); await h.send(); const record = { ...h.rows.get('alice:1000') }; let release;
    h.relaySend.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const first = h.send(record); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await h.send(record)).toBe(false); release(true); expect(await first).toBe(true); expect(h.rows.size).toBe(1);
  });
  it('ignores legacy cached envelopes and redistributes only to the current roster', async () => {
    const h = harness(); await h.send(); const record = { ...h.rows.get('alice:1000') };
    delete record.groupPending;
    record.groupRetry = { payload: 'old-file', keys: [
      { pub: 'pub0', envelope: { to: 'member0', payload: 'encrypted-key', isSenderKey: true } },
    ] };
    const current = { ...h.contact, members: [{ id: 'member1', pubB64: 'pub1' }], lastMsg: 'newer', lastMsgAt: 2000 };
    h.D.dbGet.mockResolvedValue(current);
    h.distributeSenderKey.mockClear();
    h.relaySend.mockClear(); h.relaySend.mockResolvedValue(true);
    expect(await h.send(record)).toBe(true);
    expect(h.distributeSenderKey.mock.calls).toEqual([['group', 'pub1', true, 1]]);
    expect(h.relaySend.mock.calls.map(call => call[0])).toEqual(['member1']);
    expect(h.relaySend.mock.calls[0][1].payload).toBe('cipher');
    expect(current).toMatchObject({ lastMsg: 'newer', lastMsgAt: 2000 });
  });
  it('preserves authenticated expiry and refuses retries after expiry, deletion or group removal', async () => {
    const encrypt = vi.fn(async () => 'cipher');
    const h = harness({ encrypt }), ts = Date.now();
    h.D.correctedNow = () => ts;
    h.D.prepare = async () => ({ meta: { ts, msgId: 'alice:' + ts, authenticated: true, disappearAt: ts + 30000 } });
    await h.send();
    const record = { ...h.rows.get('alice:' + ts) };
    await h.send(record);
    expect(encrypt.mock.calls[1][1]).toEqual(encrypt.mock.calls[0][1]);
    for (const patch of [{ disappearAt: ts - 1 }, { deleted: true }, { failed: false }, { msgId: 'other:' + ts }]) {
      expect(await h.send({ ...record, ...patch })).toBe(false);
    }
    h.D.dbGet.mockResolvedValue(null);
    expect(await h.send(record)).toBe(false);
    expect(encrypt).toHaveBeenCalledTimes(2);
  });
  it('checks posting permission again when an attachment is retried', async () => {
    const h = harness();
    await h.send();
    const record = h.rows.get('alice:1000');
    h.D.dbGet.mockResolvedValue({ ...h.contact, announceOnly: true });
    h.relaySend.mockClear();
    expect(await h.send(record)).toBe(false);
    expect(h.relaySend).not.toHaveBeenCalled();
    expect(h.toasts.at(-1)).toEqual(['toastAnnounceOnlySend', 'error']);
    h.D.dbGet.mockResolvedValue({ ...h.contact, announceOnly: true, relayAdmins: ['alice'] });
    h.relaySend.mockResolvedValue(true);
    expect(await h.send(record)).toBe(true);
  });
});

describe('sticker capability discovery recipient binding', () => {
  function stickerHarness(change = () => {}) {
    let contact = { id: 'bob', pubB64: 'bob-pub' }, id = 'alice', pub = 'alice-pub';
    const fallback = vi.fn(), relay = vi.fn(), dbPut = vi.fn();
    const D = { activeContact: () => contact, myId: () => id, myPubB64: () => pub, myName: () => 'Alice',
      correctedNow: () => 1, lastSendTs: () => 0, setLastSendTs() {}, sendTextFallback: fallback,
      fetchMemberCapsBatch: async () => { change({ contact: c => { contact = c; }, identity: () => { id = 'other'; pub = 'other-pub'; } }); return {}; },
      showToast: vi.fn(), t: x => x, dbg: vi.fn(), relaySend: relay, dbPut,
    };
    return { D, fallback, relay, dbPut, send: value => createStickersUI(D).send(value ?? { pack: 'builtin', id: 'wave', emoji: '👋' }) };
  }
  it.each([
    ['chat', h => h.contact({ id: 'carol', pubB64: 'carol-pub' })],
    ['key', h => h.contact({ id: 'bob', pubB64: 'new-key' })],
    ['identity', h => h.identity()],
    ['block', h => h.contact({ id: 'bob', pubB64: 'bob-pub', blocked: true })],
    ['missing contact', h => h.contact(null)],
  ])('cancels if the %s changes during capability discovery', async (_, change) => {
    const h = stickerHarness(change); expect(await h.send()).toBe(false);
    expect(h.fallback).not.toHaveBeenCalled(); expect(h.relay).not.toHaveBeenCalled(); expect(h.dbPut).not.toHaveBeenCalled();
  });
  it('retains the unchanged-recipient fallback', async () => {
    const h = stickerHarness(); expect(await h.send()).toBe(true);
    expect(h.fallback).toHaveBeenCalledWith('👋', expect.any(Function));
  });
  it('does nothing for an invalid sticker', async () => {
    const h = stickerHarness(); expect(await h.send({})).toBe(false); expect(h.fallback).not.toHaveBeenCalled();
  });
  it('fails honestly when capability discovery throws', async () => {
    const h = stickerHarness(); h.D.fetchMemberCapsBatch = async () => { throw new Error('offline'); };
    expect(await h.send()).toBe(false); expect(h.D.showToast).toHaveBeenCalledWith('toastSendFail', 'error');
  });
});
