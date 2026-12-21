import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHistorySender, createHistoryReceiver, HISTORY_PARTIAL_TTL } from '../src/app/history-sync.js';
import { createDeviceLink } from '../src/app/device-link.js';
import * as outbox from '../src/app/outbox.js';

const root = 'r'.repeat(44), device = 'd'.repeat(44), contact = { id: 'peer', pubB64: 'p'.repeat(44), name: 'Peer' };
const record = n => ({ msgId: 'peer:' + n, contactId: contact.id, ts: n + 1, mine: false, text: String(n).repeat(120000) });
const receivers = [];
afterEach(() => { receivers.splice(0).forEach(r => r.stop()); vi.useRealTimers(); });
function world(rows = [record(0), record(1)]) {
  const settings = new Map(), messages = new Map(), contacts = new Map([[contact.id, contact]]), stores = { settings, messages, contacts };
  const D = {
    dbGetAll: vi.fn(async () => [contact]), collect: vi.fn(async () => rows),
    myId: () => root.slice(0, 12), myPubB64: () => root, myName: () => 'Root',
    encryptFor: vi.fn(async text => text), decryptFrom: async text => text, devices: async () => [root],
    keys: async () => [...settings.keys()],
    dbGet: async (s, key) => structuredClone(stores[s].get(key)),
    dbPut: async (s, value, key) => { stores[s].set(key || value.id, structuredClone(value)); return true; },
    dbDel: async (s, key) => stores[s].delete(key),
    insert: async r => { if (messages.has(r.msgId)) return false; messages.set(r.msgId, r); return true; },
    received: vi.fn(), dbg: vi.fn(),
  };
  const receiverDeps = { ...D, collect: async () => [...messages.values()] };
  const receiver = createHistoryReceiver(receiverDeps); receivers.push(receiver);
  D.relaySend = vi.fn(async (_to, msg) => { await receiver.receive(msg); return true; });
  return { D, settings, messages, receiver, receiverDeps, sender: createHistorySender(D) };
}

describe('complete linked history transfers', () => {
  it('retries the injected first-chunk encryption failure and imports both chunks', async () => {
    const h = world(); h.D.encryptFor.mockResolvedValueOnce(null);
    expect(await h.sender.sendHistoryTo(device)).toEqual({ sent: 2, skipped: 0, complete: true });
    expect(h.D.encryptFor).toHaveBeenCalledTimes(3);
    expect([...h.messages.keys()]).toEqual(['peer:0', 'peer:1']);
    expect(h.settings.size).toBe(0);
    expect(h.D.relaySend.mock.calls.map(c => [c[1].hIdx, c[1].hTotal])).toEqual([[0, 2], [1, 2]]);
  });
  it.each(['empty', 'throw'])('aborts after three encryption attempts (%s), not skipping to the next chunk', async mode => {
    const h = world();
    h.D.encryptFor.mockImplementation(async () => { if (mode === 'throw') throw Error('encrypt'); return null; });
    expect(await h.sender.sendHistoryTo(device)).toEqual({ sent: 0, skipped: 0, complete: false });
    expect(h.D.encryptFor).toHaveBeenCalledTimes(3); expect(h.D.relaySend).not.toHaveBeenCalled();
    expect(h.messages.size).toBe(0);
  });
  it('never imports an incomplete assembly, then discards it on timeout without more traffic', async () => {
    vi.useFakeTimers();
    const h = world(); h.D.encryptFor.mockResolvedValue(null).mockImplementationOnce(async text => text);
    expect(await h.sender.sendHistoryTo(device)).toEqual({ sent: 1, skipped: 0, complete: false });
    expect(h.messages.size).toBe(0); expect(h.settings.size).toBe(1);
    await vi.advanceTimersByTimeAsync(HISTORY_PARTIAL_TTL + 60000);
    expect(h.settings.size).toBe(0); expect(h.messages.size).toBe(0);
  });
  it('resumes cleanup after reload and removes pre-deadline-format partials at startup', async () => {
    vi.useFakeTimers();
    const h = world(); h.D.encryptFor.mockResolvedValue(null).mockImplementationOnce(async text => text);
    await h.sender.sendHistoryTo(device); h.receiver.stop();
    h.settings.set('hist:legacy', { parts: { 0: [record(0)] }, total: 2 });
    h.settings.set('unrelated', { keep: true });
    const reloaded = createHistoryReceiver(h.receiverDeps); receivers.push(reloaded);
    await reloaded.receive({ fromPub: 'not-linked' });
    expect(h.settings.has('hist:legacy')).toBe(false);
    await vi.advanceTimersByTimeAsync(HISTORY_PARTIAL_TTL + 60000);
    expect([...h.settings.keys()]).toEqual(['unrelated']); expect(h.messages.size).toBe(0);
  });
  it('does not combine an expired assembly with a late chunk', async () => {
    vi.useFakeTimers();
    const h = world(); await h.sender.sendHistoryTo(device);
    const first = h.D.relaySend.mock.calls[0][1], last = h.D.relaySend.mock.calls[1][1];
    h.messages.clear(); await h.receiver.receive(first);
    vi.setSystemTime(Date.now() + HISTORY_PARTIAL_TTL + 1);
    await h.receiver.receive(last);
    expect(h.messages.size).toBe(0); expect(h.settings.size).toBe(1);
  });
  it.each([false, undefined])('does not count a relay attempt without deposit confirmation (%s)', async result => {
    const h = world(); h.D.relaySend.mockResolvedValue(result);
    expect(await h.sender.sendHistoryTo(device)).toMatchObject({ sent: 0, complete: false });
  });
  it('reports storage/transport errors, empty history, and oversized omissions honestly', async () => {
    const h = world(); h.D.dbGetAll.mockRejectedValueOnce(Error('store'));
    expect(await h.sender.sendHistoryTo(device)).toMatchObject({ complete: false });
    h.D.relaySend.mockRejectedValueOnce(Error('network'));
    expect(await h.sender.sendHistoryTo(device)).toMatchObject({ complete: false });
    expect(await world([]).sender.sendHistoryTo(device)).toEqual({ sent: 0, skipped: 0, complete: true });
    expect(await world([{ ...record(0), text: 'x'.repeat(400000) }]).sender.sendHistoryTo(device)).toEqual({ sent: 0, skipped: 1, complete: false });
  });
  it('serializes simultaneous chunk arrivals without losing either part', async () => {
    const h = world(); await h.sender.sendHistoryTo(device); h.messages.clear();
    await Promise.all(h.D.relaySend.mock.calls.map(c => h.receiver.receive(c[1])));
    expect(h.messages.size).toBe(2); expect(h.settings.size).toBe(0);
  });
});

describe('history result UI', () => {
  it.each([[true, true], [1796614723307, true], [false, false], [undefined, false], ['false', false], [-1, false], [0, false]])('recognizes the relay deposit ack format (%s)', async (ack, accepted) => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const start = html.indexOf('      if (resp.ok) {', html.indexOf("const resp = await postAPIRaw('/sealed/send',", html.indexOf('async function relaySend(')));
    const end = html.indexOf('      if (resp.status === 429)', start);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const deposit = new AsyncFunction('resp', 'msgTs', 'deposited', 'window', html.slice(start, end));
    const deposited = vi.fn();
    expect(await deposit(Response.json({ ack }), 1000, deposited, { __breezeOutbox: outbox })).toBe(accepted);
    expect(deposited).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });
  it.each([
    [{ sent: 1, complete: false }, 'histFailed', 'error'],
    [{ sent: 2, complete: true }, 'histSent', 'success'],
    [{ sent: 0, complete: true }, 'histEmpty', 'info'],
  ])('link flow reports %j', async (result, key, level) => {
    const showToast = vi.fn();
    const link = createDeviceLink({
      myId: () => root.slice(0, 12), myPubB64: () => root, showConfirm: async () => true,
      dbGet: async () => undefined, dbPut: async () => true, fetchDeviceList: async () => [root],
      signMessage: async () => 'signed', postAPIRaw: async () => ({ ok: true }), bustDevCache: () => {},
      sendHistoryTo: async () => result, showToast, t: k => k, dbg: vi.fn(),
    });
    await link.linkDevicePub(device);
    expect(showToast).toHaveBeenLastCalledWith(key, level);
  });
  it('manual history requires every sibling transfer to complete', async () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const start = html.indexOf("    if (val === '/history') {"), end = html.indexOf("    if (val.startsWith('/alias '))", start);
    const run = new Function('D', `return (async () => { const { _myOtherDevices, _sendHistoryTo, showToast } = D; const val = '/history', e = { preventDefault() {} }, clearInput = () => {}, t = k => k; ${html.slice(start, end)} })();`);
    const showToast = vi.fn();
    await run({ _myOtherDevices: async () => [root, device], _sendHistoryTo: async pub => ({ sent: 1, complete: pub === root }), showToast });
    expect(showToast).toHaveBeenCalledWith('histFailed', 'error');
  });
});
