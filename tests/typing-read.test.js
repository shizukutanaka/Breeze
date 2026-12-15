import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function slice(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  if (a < 0 || b < 0) throw Error('typing/read markers moved');
  return html.slice(a, b);
}
const read = slice('  function isViewingChat(id)', '  async function _handleIncoming(')
  + slice('    if (_readTimer) { clearTimeout(_readTimer); _readTimer = null; }\n    if (!contact.isGroup', '\n  }\n\n  // MESSAGE RENDERER');
const typing = slice("  _DOM.get('msg-input')?.addEventListener('input', () => {", '\n  // Show typing indicator when received');
function setup(kind, overrides = {}) {
  const dc = { readyState: 'open', send: vi.fn() };
  const stateDC = { readyState: 'open', send: vi.fn() };
  const contact = { id: 'peer', pubB64: 'pub' };
  const signal = vi.fn();
  const w = {
    contact, activeContact: contact, peers: { pub: { dc, stateDC } }, API: '/api',
    _privacyHideTyping: false, _privacyHideReadReceipts: false,
    _settings: { readReceiptDelay: 0 }, _lastTypingSent: 0, _readTimer: null,
    _signal: signal, _dbg: vi.fn(), showReadReceipt: vi.fn(), _lastReadTs: {},
    msgs: [{ msgId: 'peer:100000', ts: 100000, mine: false }],
    ...overrides,
  };
  const run = new Function('w', `
    let { contact, activeContact, peers, API, _privacyHideTyping, _privacyHideReadReceipts,
      _settings, _lastTypingSent, _readTimer, _signal, _dbg, showReadReceipt, _lastReadTs, msgs } = w;
    const myId = 'self', myName = 'Sender', MS = { SEC: 1000 };
    const _dmRoom = id => 'dm:self:' + id;
    const CONFIG = { TYPING_THROTTLE_MS: 3000 }, _charCounter = null;
    const window = { innerWidth: w.width ?? 1024 };
    const _DOM = { get: id => id === 'msg-sidebar' ? w.sidebar : { value: '', addEventListener: (_, fn) => { w.listener = fn; } } };
    ${kind === 'typing' ? typing : ''}
    return {
      fire: ${kind === 'typing' ? '() => w.listener()' : `() => { ${read} }`},
      setActive: value => { activeContact = value; }
    };
  `)(w);
  return { ...run, dc, stateDC, signal, w };
}

describe.each(['typing', 'read'])('%s DC-first (deployed sender)', kind => {
  it('uses an open DC without a relay copy, even without the connected flag', () => {
    const h = setup(kind);
    h.fire();
    expect(kind === 'typing' ? h.stateDC.send : h.dc.send).toHaveBeenCalledOnce();
    expect(kind === 'typing' ? h.dc.send : h.stateDC.send).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });
  it('falls back to relay with no open channel', () => {
    const h = setup(kind);
    h.dc.readyState = h.stateDC.readyState = 'closed';
    h.fire();
    expect(h.signal).toHaveBeenCalledWith('dm:self:peer', kind, ...(kind === 'read' ? [expect.any(String)] : []));
  });
  it('falls back to relay when send throws', () => {
    const h = setup(kind);
    (kind === 'typing' ? h.stateDC : h.dc).send.mockImplementation(() => { throw Error('closed during send'); });
    h.fire();
    expect(h.signal).toHaveBeenCalledOnce();
    expect(h.w._dbg).toHaveBeenCalled();
  });
  it('preserves privacy and API-unavailable gates', () => {
    const hidden = setup(kind, { _privacyHideTyping: true, _privacyHideReadReceipts: true });
    hidden.fire();
    expect(hidden.dc.send).not.toHaveBeenCalled();
    expect(hidden.stateDC.send).not.toHaveBeenCalled();
    expect(hidden.signal).not.toHaveBeenCalled();
    const offline = setup(kind, { API: '' });
    offline.dc.readyState = offline.stateDC.readyState = 'closed';
    offline.fire();
    expect(offline.signal).not.toHaveBeenCalled();
  });
});
it('typing uses message DC when state DC is closed, and state DC when message DC is closed', () => {
  const h = setup('typing');
  h.stateDC.readyState = 'closed'; h.fire();
  expect(h.dc.send).toHaveBeenCalledOnce();
  const stateOnly = setup('typing');
  stateOnly.dc.readyState = 'closed'; stateOnly.fire();
  expect(stateOnly.stateDC.send).toHaveBeenCalledOnce();
  expect(stateOnly.signal).not.toHaveBeenCalled();
});
it('typing preserves throttle and no-conversation gates', () => {
  const h = setup('typing'); h.fire(); h.fire();
  expect(h.stateDC.send).toHaveBeenCalledOnce();
  h.setActive(null); h.fire();
  expect(h.signal).not.toHaveBeenCalled();
});
it('read never uses the unreliable state DC and keeps the group exclusion', () => {
  const h = setup('read'); h.dc.readyState = 'closed'; h.fire();
  expect(h.stateDC.send).not.toHaveBeenCalled();
  expect(h.signal).toHaveBeenCalledOnce();
  const group = setup('read', { contact: { id: 'group', isGroup: true } }); group.fire();
  expect(group.dc.send).not.toHaveBeenCalled();
  expect(group.signal).not.toHaveBeenCalled();
});
it('read sends only the newest displayed incoming ID on both transports', () => {
  const msgs = [
    { msgId: 'peer:100000', ts: 100000, mine: false },
    { msgId: 'self:101000', ts: 101000, mine: true },
    { msgId: 'peer:102000', ts: 102000, mine: false, deleted: true },
    { msgId: 'peer:99000', ts: 99000, mine: false },
  ];
  const direct = setup('read', { msgs }); direct.fire();
  const receipt = JSON.parse(direct.dc.send.mock.calls[0][0]);
  expect(receipt.upTo).toBe('peer:100000');
  expect(Object.keys(receipt).sort()).toEqual(['sender', 'ts', 'type', 'upTo']);
  const relay = setup('read', { msgs }); relay.dc.readyState = 'closed'; relay.fire();
  expect(JSON.parse(relay.signal.mock.calls[0][2]).upTo).toBe(receipt.upTo);
  const empty = setup('read', { msgs: [] }); empty.fire();
  expect(empty.dc.send).not.toHaveBeenCalled();
});
it('read payload stays bounded regardless of displayed history size', () => {
  const msgs = Array.from({ length: 10000 }, (_, ts) => ({ msgId: 'peer:' + ts, ts, mine: false }));
  const h = setup('read', { msgs }); h.fire();
  expect(h.dc.send.mock.calls[0][0].length).toBeLessThan(256);
  expect(JSON.parse(h.dc.send.mock.calls[0][0]).upTo).toBe('peer:9999');
  const invalid = setup('read', { msgs: [{ msgId: 'x'.repeat(129), ts: 1 }] }); invalid.fire();
  expect(invalid.dc.send).not.toHaveBeenCalled();
});
it('new JSON signals remain harmless to the legacy numeric parser', () => {
  const h = setup('read'); h.dc.readyState = 'closed'; h.fire();
  const data = h.signal.mock.calls[0][2], now = 200000;
  expect(parseInt(data) || now).toBe(now);
  expect(html).toContain('showReadReceipt(contact.id, r.ts || r, r.upTo)');
});
it('signal ingress dispatches legacy numeric and new bounded JSON receipts', () => {
  const source = html.match(/^.*if \(s.type === 'read'\).*$/m)[0];
  const showReadReceipt = vi.fn(), dbg = vi.fn();
  const dispatch = new Function('signals', 'contact', 'showReadReceipt', '_dbg', `for (const s of signals) { ${source} }`);
  dispatch([
    { type: 'read', data: '100001' },
    { type: 'read', data: JSON.stringify({ ts: 200000, upTo: 'peer:100000' }) },
    { type: 'read', data: 'invalid' },
  ], { id: 'peer' }, showReadReceipt, dbg);
  expect(showReadReceipt.mock.calls).toEqual([['peer', 100001, undefined], ['peer', 200000, 'peer:100000']]);
  expect(dbg).toHaveBeenCalledOnce();
});
it('returning to the phone list cancels a pending receipt for the covered chat', async () => {
  vi.useFakeTimers();
  try {
    const classes = new Set(['hidden']);
    const sidebar = { classList: { contains: name => classes.has(name) } };
    const h = setup('read', { width: 375, sidebar, _settings: { readReceiptDelay: 10 } });
    h.fire();
    classes.delete('hidden');
    await vi.runAllTimersAsync();
    expect(h.dc.send).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
    classes.add('hidden');
    h.fire();
    await vi.runAllTimersAsync();
    expect(h.dc.send).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
it('read retains delayed receipt, jitter, cancellation and conversation checks', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    const h = setup('read', { _settings: { readReceiptDelay: 10 } });
    h.fire(); h.fire();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9999);
    expect(h.dc.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.dc.send).toHaveBeenCalledOnce();
    h.fire(); h.setActive(null);
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.dc.send).toHaveBeenCalledOnce();
    expect(h.signal).not.toHaveBeenCalled();
  } finally { random.mockRestore(); vi.useRealTimers(); }
});
