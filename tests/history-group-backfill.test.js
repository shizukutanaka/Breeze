import { describe, expect, it, vi } from 'vitest';
import { chunkHistoryRecords, createHistoryReceiver, createHistorySender, groupHistoryAllowed, historyGroup, parseHistoryChunk, HISTORY_GROUP_CHUNK_MAX } from '../src/app/history-sync.js';

const root = Buffer.alloc(32, 1).toString('base64'), device = Buffer.alloc(32, 2).toString('base64'), stranger = Buffer.alloc(32, 3).toString('base64');
const member = pubB64 => ({ id: pubB64.slice(0, 12), pubB64, name: 'Member' });
const group = { id: 'group-history', isGroup: true, name: 'Past group', members: [member(root), member(stranger)], creator: root, localCreated: true, admin: root };
const record = (n, extra = {}) => ({ msgId: 'author:' + n, contactId: group.id, ts: n, text: 'past ' + n, mine: false, authorVerified: n === 1, senderName: 'Author', ...extra });
function setup({ me = device, peer = root, groups = [group], checkpoint = true, consent = true, revoked = [] } = {}) {
  const contacts = new Map(), messages = new Map(), settings = new Map(), identity = new Map();
  const stores = { contacts, messages, settings, identity }, rows = [record(1), record(2)];
  const D = {
    authority: { own: async () => checkpoint ? { root, devices: [{ pub: root }, { pub: device }], revoked } : null, authorPin: async () => consent ? 'authenticated pin' : null },
    myPubB64: () => me, myId: () => me.slice(0, 12), myName: () => 'Me', devices: async () => [peer],
    dbGetAll: async () => groups, collect: async () => rows,
    dbGet: async (s, k) => structuredClone(stores[s].get(k)),
    dbPut: vi.fn(async (s, r, k) => { stores[s].set(k ?? r.id, structuredClone(r)); return true; }),
    dbDel: async (s, k) => stores[s].delete(k),
    insert: vi.fn(async r => { if (messages.has(r.msgId)) return false; messages.set(r.msgId, structuredClone(r)); return true; }),
    decryptFrom: vi.fn(async x => x), encryptFor: vi.fn(async x => x), relaySend: vi.fn(async () => true),
    addContact: vi.fn(), t: k => k, received: vi.fn(), render: vi.fn(), audit: vi.fn(), dbg: vi.fn(),
  };
  const receiver = createHistoryReceiver({ ...D, collect: async id => [...messages.values()].filter(r => r.contactId === id) });
  const envelope = (records = rows, extra = {}) => ({ fromPub: peer, sfFor: group.id, payload: chunkHistoryRecords(records, undefined, historyGroup(group)).chunks[0], hTid: 'transfer', hIdx: 0, hTotal: 1, ...extra });
  return { D, rows, contacts, messages, settings, identity, receiver, envelope };
}

describe('certified group backfill', () => {
  it('sends groups over the existing encrypted self-sync channel, preserving labels and expiry filtering', async () => {
    const h = setup({ me: root, peer: device });
    h.rows.push(record(3, { disappearAt: Date.now() - 1 }), record(4, { contactId: 'different-group' }));
    expect(await createHistorySender(h.D).sendHistoryTo(device)).toEqual({ sent: 1, skipped: 0, complete: true });
    const [to, msg, pub] = h.D.relaySend.mock.calls[0];
    expect([to, pub]).toEqual([device.slice(0, 12), device]);
    expect(msg).toMatchObject({ selfSync: true, historySync: true, sfFor: group.id });
    expect(msg).not.toHaveProperty('groupId');
    const frame = JSON.parse(msg.payload);
    expect(frame.h).toBe(2); expect(frame.records).toEqual(h.rows.slice(0, 2));
    expect(frame.group).not.toHaveProperty('localCreated'); expect(frame.group).not.toHaveProperty('admin');
    expect(h.D.encryptFor).toHaveBeenCalledWith(msg.payload, device);
    expect(parseHistoryChunk(msg.payload)).toBeNull(); // deployed v1 readers reject h:2 before writing
  });
  it.each([{ checkpoint: false }, { consent: false }, { revoked: [device] }, { groups: [{ ...group, members: [member(stranger)] }] }])('excludes uncertified, revoked or non-member groups (%j)', async options => {
    const h = setup({ ...options, me: root, peer: device });
    expect(await createHistorySender(h.D).sendHistoryTo(device)).toEqual({ sent: 0, skipped: 0, complete: true });
    expect(h.D.encryptFor).not.toHaveBeenCalled();
  });
  it('imports absent records unchanged with no live-message side effects or authority transfer', async () => {
    const h = setup();
    await h.receiver.receive(h.envelope());
    expect([...h.messages.values()]).toEqual(h.rows);
    expect([...h.identity]).toEqual([]); expect([...h.settings]).toEqual([]);
    expect(h.contacts.get(group.id)).toMatchObject({ isGroup: true, members: group.members });
    expect(h.contacts.get(group.id)).not.toHaveProperty('localCreated');
    expect(h.D.received).not.toHaveBeenCalled(); expect(h.D.relaySend).not.toHaveBeenCalled();
    expect(h.D.encryptFor).not.toHaveBeenCalled();
  });
  it('local rows win, including when a live write races the import plan', async () => {
    const h = setup(), local = record(1, { text: 'local wins', authorVerified: false });
    h.messages.set(local.msgId, local);
    h.D.insert.mockImplementation(async r => { h.messages.set(r.msgId, { ...r, text: 'racing local' }); return false; });
    await h.receiver.receive(h.envelope());
    expect(h.messages.get(local.msgId)).toEqual(local);
    expect(h.messages.get(record(2).msgId).text).toBe('racing local');
  });
  it('rechecks expiry on import and never promotes unsigned labels', async () => {
    const h = setup(), records = [record(1, { disappearAt: Date.now() - 1 }), record(2, { authorVerified: false }), record(3, { authorVerified: undefined })];
    await h.receiver.receive(h.envelope(records));
    expect([...h.messages.values()]).toEqual(records.slice(1));
  });
  it('preserves preview expiry, clears it for untimed history and skips expired previews', async () => {
    const h = setup(), deadline = Date.now() + 30000;
    await h.receiver.receive(h.envelope([record(1, { disappearAt: deadline })]));
    expect(h.contacts.get(group.id)).toMatchObject({ lastMsg: 'past 1', lastDisappearAt: deadline });
    await h.receiver.receive(h.envelope([record(2)]));
    expect(h.contacts.get(group.id)).toMatchObject({ lastMsg: 'past 2', lastDisappearAt: undefined });
    await h.receiver.receive(h.envelope([record(3, { disappearAt: Date.now() - 1 })]));
    expect(h.contacts.get(group.id).lastMsg).toBe('past 2');
    expect(h.messages.has(record(3).msgId)).toBe(false);
  });
  it.each([{ checkpoint: false }, { consent: false }, { revoked: [device] }, { peer: stranger }])('rejects incoming groups without certified account membership (%j)', async options => {
    const h = setup(options); await h.receiver.receive(h.envelope()); expect(h.messages.size).toBe(0); expect(h.contacts.size).toBe(0);
  });
  it('cannot redirect group frames, import v1 into groups or overwrite local membership', async () => {
    const h = setup();
    await h.receiver.receive(h.envelope(undefined, { sfFor: 'other' })); expect(h.messages.size).toBe(0);
    h.contacts.set(group.id, { ...group, members: [member(stranger)] });
    await h.receiver.receive(h.envelope()); expect(h.messages.size).toBe(0);
    await h.receiver.receive(h.envelope(undefined, { payload: chunkHistoryRecords(h.rows).chunks[0] })); expect(h.messages.size).toBe(0);
  });
  it('persists partial chunks and binds the assembly to the encrypted group metadata', async () => {
    const h = setup(); await h.receiver.receive(h.envelope([record(1)], { hTotal: 2 })); expect(h.settings.size).toBe(1);
    const other = { ...historyGroup(group), name: 'substituted' };
    await h.receiver.receive(h.envelope([record(2)], { hTotal: 2, hIdx: 1, payload: chunkHistoryRecords([record(2)], undefined, other).chunks[0] }));
    expect(h.messages.size).toBe(0);
    await h.receiver.receive(h.envelope([record(2)], { hTotal: 2, hIdx: 1 }));
    expect([...h.messages.values()]).toEqual(h.rows); expect(h.settings.size).toBe(0);
  });
  it('bounds UTF-8 group frames for the authenticated channel and reports oversized skips', () => {
    const rows = Array.from({ length: 10 }, (_, i) => record(i, { text: '🔒'.repeat(1800) }));
    const packed = chunkHistoryRecords([...rows, record(99, { text: 'x'.repeat(100000) })], undefined, historyGroup(group));
    expect(packed.skipped).toBe(1); expect(packed.chunks.length).toBeGreaterThan(1);
    for (const chunk of packed.chunks) expect(new TextEncoder().encode(chunk).length).toBeLessThanOrEqual(HISTORY_GROUP_CHUNK_MAX);
  });
  it('empty, malformed and failed transports do not import or create groups', async () => {
    const h = setup(); h.rows.length = 0;
    expect(await createHistorySender(h.D).sendHistoryTo(device)).toEqual({ sent: 0, skipped: 0, complete: true });
    for (const payload of ['', '{broken', JSON.stringify({ h: 2, group: { ...group, members: [] }, records: [] })]) await h.receiver.receive(h.envelope([], { payload }));
    h.D.decryptFrom.mockRejectedValue(Error('failed')); await h.receiver.receive(h.envelope());
    expect(h.messages.size).toBe(0); expect(h.contacts.size).toBe(0); expect(h.D.dbg).toHaveBeenCalled();
    expect(await groupHistoryAllowed(group, device, {})).toBe(false);
  });
});
