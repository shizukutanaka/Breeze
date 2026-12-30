import { describe, expect, it, vi } from 'vitest';
import { createDisappearing, encodeExpiry, decodeExpiry, expired, liveRecords, filterBackupExpiry } from '../src/app/disappearing.js';

function harness() {
  let now = 2000, blocked = false;
  const contacts = new Map([['peer', { id: 'peer', pubB64: 'peer', disappearSeconds: 30, sigPub: 'pinned' }]]), records = new Map();
  let active = { ...contacts.get('peer') }, tick;
  const D = { ms: { SEC: 1000 }, now: () => now, myId: () => 'me', active: () => active,
    getContact: async id => structuredClone(contacts.get(id)), putContact: vi.fn(async c => { contacts.set(c.id, structuredClone(c)); return true; }),
    all: async () => [...records.values()], contacts: async () => [...contacts.values()], del: vi.fn(async id => records.delete(id)),
    putMessage: async r => records.set(r.msgId, r), blobs: new Set(), revoke: vi.fn(), document: { querySelectorAll: () => [] },
    clearReply: vi.fn(), pruneTransfers: vi.fn(), render: vi.fn(), blocked: () => blocked, dbg: vi.fn(), toast: vi.fn(), t: k => k,
    dom: () => null, changed: vi.fn(), targets: async () => ['peer'], caps: async () => ['expiry-v1'], decrypt: async text => text,
    checkMs: 10000, floor: () => 600000, schedule: vi.fn((fn, ms) => { tick = fn; return ms; }), cancel: vi.fn(),
  };
  const policy = createDisappearing(D);
  return { D, policy, contacts, records, active: () => active, switchTo: c => { active = c; }, time: t => { now = t; }, block: v => { blocked = v; }, tick: () => tick() };
}
const meta = { authenticated: true, ts: 1000, msgId: 'me:1000', disappearAt: 31000 };

describe('reference-only reply quotes', () => {
  const reply = { msgId: 'peer:1', text: 'stale snapshot' };
  const source = { msgId: reply.msgId, contactId: 'peer', text: 'original' };
  function chat(original) {
    const h = harness(), elements = [];
    Object.assign(h.D, {
      signal: new AbortController().signal,
      getMessage: vi.fn(async () => original),
      safeMsgId: id => id.replace(/[^a-z0-9:]/g, ''),
      sliceNoSplit: (text, length) => text.slice(0, length),
      document: {
        createElement: () => ({ dataset: {}, textContent: '', remove: vi.fn() }),
        querySelectorAll: () => elements,
      },
    });
    const bind = (ref = reply) => h.policy.bindQuote({ querySelector: () => null, prepend: el => elements.push(el) }, 'peer', ref);
    return { ...h, elements, bind };
  }
  it('ignores legacy text and updates all quotes without relying on the original being rendered', async () => {
    const h = chat(source);
    await h.bind(); await h.bind();
    expect(h.elements.map(el => el.textContent)).toEqual(['original', 'original']);
    h.policy.updateQuotes({ ...source, contactId: 'foreign', text: 'unrelated' });
    expect(h.elements[0].textContent).toBe('original');
    h.policy.updateQuotes({ ...source, text: 'a'.repeat(90) });
    expect(h.elements.map(el => el.textContent)).toEqual(['a'.repeat(80), 'a'.repeat(80)]);
    h.policy.updateQuotes({ ...source, deleted: true });
    expect(h.elements.map(el => el.textContent)).toEqual(['deleted', 'deleted']);
  });
  it.each([undefined, { ...source, msgId: 'wrong' }, { ...source, contactId: 'other' }, { ...source, disappearAt: 2000 }])('does not show an unavailable source: %j', async original => {
    const h = chat(original);
    await h.bind();
    expect(h.elements[0]).toMatchObject({ hidden: true, textContent: '' });
  });
  it('ignores invalid or expired references before reading from disk', async () => {
    const h = chat(source);
    await h.bind({ ...reply, msgId: 'peer:1!' });
    await h.bind({ ...reply, disappearAt: 2000 });
    expect(h.D.getMessage).not.toHaveBeenCalled();
  });
  it('never overwrites a newer deletion with an in-flight read', async () => {
    const h = chat(source), pending = h.bind();
    h.policy.updateQuotes({ ...source, deleted: true });
    await pending;
    expect(h.elements[0].textContent).toBe('deleted');
  });
  it('resolves a late source once without reverting a subsequent deletion on duplicate delivery', async () => {
    const h = chat(undefined);
    await h.bind();
    h.policy.updateQuotes(source, true);
    expect(h.elements[0].textContent).toBe('original');
    h.policy.updateQuotes({ ...source, deleted: true });
    h.policy.updateQuotes(source, true);
    expect(h.elements[0].textContent).toBe('deleted');
  });
  it('does not display an in-flight read after account teardown', async () => {
    const h = chat(source), pending = h.bind();
    h.policy.clear();
    await pending;
    expect(h.elements[0].textContent).toBe('');
  });
  it('removes the quote on source expiry even if the peer omitted the deadline', async () => {
    const h = chat({ ...source, disappearAt: 2001 });
    await h.bind();
    h.time(2001); await h.policy.sweep();
    expect(h.elements[0].remove).toHaveBeenCalledOnce();
  });
  it('strips legacy snapshots from backups and imports without changing the input', () => {
    const record = { msgId: 'me:2', replyTo: reply };
    expect(filterBackupExpiry({ messages: [record] }).messages).toEqual([{ msgId: 'me:2', replyTo: { msgId: reply.msgId } }]);
    expect(record.replyTo.text).toBe('stale snapshot');
  });
});

describe('expiry-v1 authenticated content', () => {
  it.each([undefined, null, {}, 'invalid', []])('ignores empty or malformed backup messages %s', messages => {
    expect(filterBackupExpiry({ messages })).toEqual({ messages: [], contacts: [] });
  });
  it.each(['text', 'file', 'voice', 'manifest'])('authenticates %s with the same deadline and ignores changed outer expiry', kind => {
    const wire = encodeExpiry('content', meta, kind);
    for (const at of [undefined, 1, Infinity, 999999]) expect(decodeExpiry(wire, { ts: 1000, disappearAt: at }, 2000)).toMatchObject({ body: 'content', disappearAt: 31000, kind, authenticated: true });
    expect(decodeExpiry(wire, { ts: 1001 }, 2000)).toBeNull();
    expect(decodeExpiry(wire, { ts: 1000, fromPub: 'forged' }, 2000)).toBeNull();
    expect(decodeExpiry(wire, { ts: 1000 }, 31000)).toBeNull();
    expect(decodeExpiry(wire, { ts: 1000 }, 30999)).not.toBeNull();
  });
  it.each([null, '31000', -1, 0, Infinity, NaN, 1.5, 32000])('rejects malformed authenticated deadline %s', at => {
    expect(decodeExpiry(encodeExpiry('x', { ...meta, disappearAt: at }, 'text'), { ts: 1000 }, 2000)).toBeNull();
  });
  it('rejects malformed versions, kinds and JSON without displaying the wrapper', () => {
    const wire = encodeExpiry('x', meta, 'text');
    for (const bad of [wire.replace('"v":1', '"v":2'), wire.replace('"text"', '"control"'), wire.slice(0, -1)]) expect(decodeExpiry(bad, { ts: 1000 }, 2000)).toBeNull();
    expect(decodeExpiry(null, {}, 0)).toBeNull();
    expect(decodeExpiry('', {}, 0)).toEqual({ body: '', disappearAt: undefined, authenticated: false });
  });
  it('keeps legacy content unchanged but honors only valid nonexpired outer deadlines', () => {
    expect(encodeExpiry('legacy', {}, 'text')).toBe('legacy');
    expect(decodeExpiry('legacy', { disappearAt: 31000 }, 2000)).toMatchObject({ body: 'legacy', authenticated: false });
    for (const at of [2000, NaN, Infinity, '31000']) expect(decodeExpiry('legacy', { disappearAt: at }, 2000)).toBeNull();
  });
});

describe('outgoing defaults and snapshots', () => {
  it('Off does not negotiate or add a wire wrapper', async () => {
    const h = harness(); h.D.targets = vi.fn();
    expect(await h.policy.prepare({ id: 'p', disappearSeconds: 0 }, 'plain', 1000)).toEqual({ wire: 'plain', meta: { ts: 1000, msgId: 'me:1000' } });
    expect(h.D.targets).not.toHaveBeenCalled();
  });
  it('snapshots the selected chat, timer and timestamp before asynchronous capability work', async () => {
    const h = harness();
    h.D.targets = async () => { h.active().disappearSeconds = 86400; h.switchTo({ id: 'other' }); return ['peer']; };
    const prepared = await h.policy.prepare(h.active(), 'x', 1000);
    expect(prepared.meta.disappearAt).toBe(31000);
    expect(decodeExpiry(prepared.wire, { ts: 1000 }, 2000).body).toBe('x');
    expect((await h.policy.prepare(h.active(), 'y', 2000)).wire).toBe('y');
    expect(prepared.meta.disappearAt).toBe(31000);
  });
  it('discloses unknown or mixed recipients without sending an internal wrapper', async () => {
    const h = harness(); h.D.targets = async () => ['peer', 'legacy']; h.D.caps = async p => p === 'legacy' ? [] : ['expiry-v1'];
    const p = await h.policy.prepare(h.active(), 'x', 1000, 'file');
    expect(p.wire).toBe('x'); expect(p.meta.disappearAt).toBe(31000); expect(p.meta.authenticated).toBe(false);
    expect(h.D.toast).toHaveBeenCalledWith('expiryLegacy', 'warn');
  });
  it('fails closed on capability errors and rejects a send whose original deadline passed', async () => {
    const h = harness(); h.D.caps = async () => { throw new Error('offline'); };
    await expect(h.policy.prepare(h.active(), 'x', 1000)).rejects.toThrow('offline');
    h.time(31000); await expect(h.policy.prepare(h.active(), 'x', 1000)).rejects.toThrow('expired');
  });
  it('uses the injected account DB and preserves contact pins while saving a default', async () => {
    const h = harness(); let click;
    h.D.dom = () => ({ addEventListener: (_e, f) => { click = f; }, querySelector: () => null, setAttribute() {}, classList: { toggle() {} } });
    createDisappearing(h.D);
    await click();
    expect(h.contacts.get('peer')).toMatchObject({ disappearSeconds: 300, sigPub: 'pinned' });
    expect(h.D.changed).toHaveBeenCalledWith('peer');
    h.D.putContact.mockResolvedValueOnce(false); await click();
    expect(h.D.toast).toHaveBeenLastCalledWith('expiryFailed', 'error');
    expect(h.active().disappearSeconds).toBe(300);
  });
});

describe('deletion, lock and power boundaries', () => {
  it('releases timed URLs even when another tab has already removed the database row', async () => {
    const h = harness(); h.D.blobs.add('blob:private'); h.policy.track('gone', 'blob:private', 2000);
    await h.policy.sweep();
    expect(h.D.revoke).toHaveBeenCalledWith('blob:private'); expect(h.D.blobs.size).toBe(0);
    expect(h.D.clearReply).toHaveBeenCalledWith('gone');
  });
  it('deletes content, owned URLs, excerpts and reply previews through adapters', async () => {
    const h = harness();
    h.records.set('old', { msgId: 'old', contactId: 'peer', ts: 1000, disappearAt: 2000, fileData: 'sensitive' });
    h.records.set('reply', { msgId: 'reply', contactId: 'peer', ts: 900, text: 'safe', replyTo: { msgId: 'old', text: 'sensitive' } });
    Object.assign(h.contacts.get('peer'), { lastMsg: 'sensitive', lastMsgAt: 1000 });
    h.D.blobs.add('blob:owned'); h.policy.track('old', 'blob:owned');
    await h.policy.sweep();
    expect(h.D.del).toHaveBeenCalledWith('old'); expect(h.D.revoke).toHaveBeenCalledWith('blob:owned'); expect(h.D.blobs.size).toBe(0);
    expect(h.records.get('reply').replyTo).toBeUndefined(); expect(h.contacts.get('peer').lastMsg).toBe('safe'); expect(h.D.clearReply).toHaveBeenCalledWith('old');
  });
  it('defers locked disk cleanup, resumes on unlock and uses the power floor', async () => {
    const h = harness(); h.records.set('old', { msgId: 'old', disappearAt: 2000 });
    h.block(true); h.policy.start(); await h.tick(); expect(h.D.del).not.toHaveBeenCalled();
    expect(h.D.schedule).toHaveBeenLastCalledWith(expect.any(Function), 600000);
    h.block(false); await h.policy.sweep(); expect(h.D.del).toHaveBeenCalledWith('old');
    h.policy.clear(); expect(h.D.cancel).toHaveBeenCalled();
  });
  it('keeps exactly one sweep chain when power re-arms during an in-flight sweep', async () => {
    const h = harness(); let floor = 600000, nextId = 1, finishAll;
    const timers = new Map(), allBlocked = new Promise(resolve => { finishAll = resolve; });
    h.D.floor = () => floor;
    h.D.all = vi.fn(() => allBlocked);
    h.D.schedule = vi.fn((fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; });
    h.D.cancel = vi.fn(id => { timers.delete(id); });
    const fire = id => { const entry = timers.get(id); if (!entry) return undefined; timers.delete(id); return entry.fn(); };

    h.policy.powerModeChanged();
    expect(h.D.schedule).not.toHaveBeenCalled();
    h.policy.start();
    expect(timers.size).toBe(1); expect(timers.get(1).ms).toBe(600000);

    const inFlight = fire(1);
    expect(h.D.all).toHaveBeenCalledTimes(1);
    floor = 0; h.policy.powerModeChanged();
    expect(timers.size).toBe(1); expect(timers.get(2).ms).toBe(10000);
    finishAll([]); await inFlight;
    expect(timers.size).toBe(1); expect(timers.has(2)).toBe(true);

    h.D.all = vi.fn(async () => []);
    await fire(2);
    expect(timers.size).toBe(1); expect(timers.has(3)).toBe(true);
    h.policy.clear();
    expect(timers.size).toBe(0);
  });
  it('handles empty stores and read failures without breaking the cleanup chain', async () => {
    const h = harness(); await h.policy.sweep(); expect(h.D.render).not.toHaveBeenCalled();
    h.D.all = async () => { throw new Error('storage'); }; await h.policy.sweep(); expect(h.D.dbg).toHaveBeenCalled();
  });
  it('filters expired and malformed imported content, reply excerpts and contact previews', () => {
    const input = { messages: [{ msgId: 'old', contactId: 'p', ts: 1, disappearAt: 2000 }, { msgId: 'live', replyTo: { msgId: 'old', text: 'secret' } }], contacts: [{ id: 'p', lastMsgAt: 1, lastMsg: 'secret' }] };
    expect(filterBackupExpiry(input, 2000)).toMatchObject({ messages: [{ msgId: 'live' }], contacts: [{ lastMsg: '' }] });
    expect(filterBackupExpiry(input, 2000).messages[0].replyTo).toBeUndefined();
    expect(input.messages).toHaveLength(2);
    expect(liveRecords([{ disappearAt: Infinity }, { disappearAt: 2001 }, {}], 2000)).toHaveLength(2);
    expect(expired({ disappearAt: 2000 }, 2000)).toBe(true); expect(expired(undefined, 2000)).toBe(false);
  });
});
