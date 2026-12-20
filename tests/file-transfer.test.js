import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createFileTransfer } from '../src/app/file-transfer.js';
import { createDisappearing, decodeExpiry } from '../src/app/disappearing.js';
import { newVault, sealVaultRecord, openVaultRecord } from '../src/app/vault.js';

function fixture() {
  let now = 1000;
  const frames = [], contact = { id: 'peer', pubB64: 'peer' }, meta = { ts: 1000, msgId: 'me:1000', disappearAt: 31000, authenticated: true };
  let files;
  const D = { now: () => now, ms: { MIN: 60000, SEC: 1000 }, config: { FILE_MAX: 1024, CHUNK_SIZE: 3 },
    permit: async () => true, peers: () => ({ peer: { dc: { readyState: 'open', send: p => { frames.push(p); if (p instanceof ArrayBuffer) { const v = new DataView(p); if (v.getUint32(16) === v.getUint32(20) - 1) queueMicrotask(() => files.acknowledge(contact, Array.from(new Uint8Array(p).subarray(0, 16), x => x.toString(16).padStart(2, '0')).join(''))); } } } } }),
    myId: () => 'me', myPub: () => 'me', myName: () => 'Me', encrypt: async x => x, expect: async () => true, wait: async () => {}, base64: x => Buffer.from(x).toString('base64'),
    progress: () => ({ remove() {} }), accept: vi.fn(async () => {}), dbg: vi.fn(),
    active: () => contact, timestamp: () => 1000, prepare: async () => ({ meta }), compress: async f => f,
    relayMax: 100, relay: vi.fn(async () => true), fanOut: vi.fn(), save: vi.fn(), releaseManifest: vi.fn(),
    toast: vi.fn(), t: x => x, group: vi.fn(), failed: vi.fn(),
  };
  files = createFileTransfer(D);
  return { D, contact, meta, frames, time: n => { now = n; }, files };
}
const file = () => Object.assign(new Blob(['abcdefg'], { type: 'text/plain' }), { name: 'private.txt' });
function legacyChunkFrame(name, data = 'abc') {
  const fileId = new Uint8Array(16), encodedName = new TextEncoder().encode(name), mime = new TextEncoder().encode('text/plain'), bytes = new TextEncoder().encode(data);
  const frame = new ArrayBuffer(28 + encodedName.length + mime.length + bytes.length), view = new DataView(frame), b = new Uint8Array(frame);
  b.set(fileId); view.setUint32(16, 0); view.setUint32(20, 1); view.setUint16(24, encodedName.length); view.setUint16(26, mime.length);
  b.set(encodedName, 28); b.set(mime, 28 + encodedName.length); b.set(bytes, 28 + encodedName.length + mime.length);
  return frame;
}
afterEach(() => vi.useRealTimers());
describe('file handoff honesty', () => {
  it('starts the completion ACK deadline after a slow transfer finishes writing', async () => {
    vi.useFakeTimers(); const h = fixture();
    h.D.wait = async () => { await vi.advanceTimersByTimeAsync(6000); };
    expect(await h.files.binary(h.contact, file(), h.meta)).toBe(true);
  });
  it('does not acknowledge a binary file until persistence succeeds', async () => {
    const sender = fixture(), receiver = fixture();
    await sender.files.binary(sender.contact, file(), sender.meta);
    const opened = decodeExpiry(JSON.parse(sender.frames[0]).payload, { ts: 1000 }, 1000);
    receiver.files.manifest(receiver.contact, opened.body, opened);
    receiver.D.accept.mockRejectedValue(new Error('disk full'));
    for (const frame of sender.frames.filter(f => f instanceof ArrayBuffer)) await receiver.files.chunk(receiver.contact, frame);
    expect(receiver.frames).toEqual([]);
    expect(receiver.D.dbg).toHaveBeenCalledWith(expect.any(Error), 'binary-receive');
  });
  it.each(['block', 'key', 'recipient', 'identity', 'cleanup'])('cancels a %s change during encryption before deposit', async change => {
    const h = fixture(); h.D.peers = () => ({});
    h.D.encrypt = async () => {
      if (change === 'block') h.contact.blocked = true;
      if (change === 'key') h.contact.pubB64 = 'replacement';
      if (change === 'recipient') h.D.active = () => ({ id: 'other', pubB64: 'other' });
      if (change === 'identity') h.D.myPub = () => 'other-account';
      if (change === 'cleanup') h.files.clear();
      return 'ciphertext';
    };
    expect(await h.files.send(file())).toBe(false);
    expect(h.D.relay).not.toHaveBeenCalled();
    expect(h.D.save).not.toHaveBeenCalled();
    expect(h.D.fanOut).not.toHaveBeenCalled();
  });
  it.each([false, undefined])('keeps an unconfirmed relay result %s visibly failed and retryable', async result => {
    const h = fixture(); h.D.peers = () => ({}); h.D.relay.mockResolvedValue(result);
    expect(await h.files.send(file())).toBe(false);
    expect(h.D.save.mock.calls[0][4]).toMatchObject({ failed: true });
    expect(h.D.failed).toHaveBeenCalledOnce();
    expect(h.D.fanOut).not.toHaveBeenCalled();
    expect(h.D.toast).toHaveBeenCalledWith('toastSendFail', 'error');
    const args = h.D.relay.mock.calls[0];
    expect(args[4]).toBe(true); expect(args[5]()).toBe(true);
  });
  it('passes a live cancellation guard through relay sealing and attestation', async () => {
    const h = fixture(); h.D.peers = () => ({});
    h.D.relay.mockImplementation(async (...args) => { h.contact.blocked = true; expect(args[5]()).toBe(false); return false; });
    expect(await h.files.send(file())).toBe(false);
    expect(h.D.save).not.toHaveBeenCalled();
  });
  it('does not call chunk writes a confirmed direct delivery', async () => {
    vi.useFakeTimers(); const h = fixture();
    Object.assign(h.meta, { authenticated: false, disappearAt: undefined });
    h.D.peers = () => ({ peer: { dc: { readyState: 'open', send() {} } } });
    const sending = h.files.send(file());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await sending).toBe(true);
    expect(h.D.relay).toHaveBeenCalledOnce();
    expect(h.D.save.mock.calls[0][4]).toMatchObject({ dep: true });
  });
});
describe('timed binary manifest and immutable deadlines', () => {
  it('acknowledges the authenticated manifest before sending chunks and verifies completion', async () => {
    vi.useFakeTimers(); const h = fixture();
    expect(await h.files.binary(h.contact, file(), h.meta)).toBe(true);
    const envelope = JSON.parse(h.frames[0]), opened = decodeExpiry(envelope.payload, { ts: 1000 }, 1000);
    expect(opened).toMatchObject({ kind: 'manifest', disappearAt: 31000 });
    const receiver = fixture();
    await receiver.files.chunk(receiver.contact, h.frames[1]); expect(receiver.D.accept).not.toHaveBeenCalled();
    expect(receiver.files.manifest(receiver.contact, opened.body, opened)).toBe(true);
    for (const packet of h.frames.slice(1)) await receiver.files.chunk(receiver.contact, packet);
    expect(receiver.D.accept).toHaveBeenCalledOnce();
    expect(receiver.D.accept.mock.calls[0][3]).toEqual({ msgId: 'me:1000', disappearAt: 31000 });
    expect(JSON.parse(receiver.D.accept.mock.calls[0][1])).toEqual({ type: 'file', name: 'private.txt', mime: 'text/plain', data: Buffer.from('abcdefg').toString('base64') });
    receiver.files.clear();
  });
  it('does not buffer early or expired chunks, or accept a bad digest', async () => {
    vi.useFakeTimers(); const h = fixture(); await h.files.binary(h.contact, file(), h.meta);
    const opened = decodeExpiry(JSON.parse(h.frames[0]).payload, { ts: 1000 }, 1000), receiver = fixture();
    expect(receiver.files.manifest(receiver.contact, 'bad json', opened)).toBe(false);
    expect(receiver.files.manifest(receiver.contact, opened.body, { ...opened, authenticated: false })).toBe(false);
    const body = JSON.parse(opened.body); body.sha256 = '0'.repeat(64);
    expect(receiver.files.manifest(receiver.contact, JSON.stringify(body), opened)).toBe(true);
    for (const p of h.frames.slice(1)) await receiver.files.chunk(receiver.contact, p);
    expect(receiver.D.accept).not.toHaveBeenCalled();
    expect(receiver.files.manifest(receiver.contact, opened.body, opened)).toBe(true);
    receiver.time(31000);
    for (const p of h.frames.slice(1)) await receiver.files.chunk(receiver.contact, p);
    expect(receiver.D.accept).not.toHaveBeenCalled(); receiver.files.clear();
  });
  it('refuses timed legacy binary, missing manifest ACKs and expired in-flight sends', async () => {
    const h = fixture();
    expect(await h.files.binary(h.contact, file(), { ...h.meta, authenticated: false })).toBe(false); expect(h.frames).toHaveLength(0);
    h.D.expect = async () => false; expect(await h.files.binary(h.contact, file(), h.meta)).toBe(false); expect(h.frames.every(p => typeof p === 'string')).toBe(true);
    h.D.expect = async () => true; h.D.wait = async () => h.time(31000);
    expect(await h.files.binary(h.contact, file(), h.meta)).toBe(false); expect(h.frames.every(p => typeof p === 'string')).toBe(true);
  });
  it('keeps the deadline through relay fallback and linked-device fanout', async () => {
    const h = fixture(); h.D.peers = () => ({});
    expect(await h.files.send(file())).toBe(true);
    expect(h.D.relay.mock.calls[0][1]).toMatchObject({ disappearAt: 31000 });
    expect(h.D.fanOut.mock.calls[0][4]).toMatchObject({ disappearAt: 31000 });
    expect(h.D.save).toHaveBeenCalledOnce();
  });
  it('keeps truncated names well-formed and consistent across manifests and chunks', async () => {
    const exchange = async original => {
      const timed = fixture(), named = Object.assign(new Blob(['abcdefg'], { type: 'text/plain' }), { name: original });
      expect(await timed.files.binary(timed.contact, named, timed.meta)).toBe(true);
      const opened = decodeExpiry(JSON.parse(timed.frames[0]).payload, { ts: 1000 }, 1000);
      const manifestName = JSON.parse(opened.body).name;
      const sender = fixture(), receiver = fixture(), meta = { ...sender.meta, authenticated: false, disappearAt: undefined };
      expect(await sender.files.binary(sender.contact, named, meta)).toBe(true);
      for (const packet of sender.frames.filter(f => f instanceof ArrayBuffer)) await receiver.files.chunk(receiver.contact, packet);
      expect(receiver.D.accept).toHaveBeenCalledOnce();
      const receivedName = JSON.parse(receiver.D.accept.mock.calls[0][1]).name;
      receiver.files.clear();
      return { manifestName, receivedName };
    };
    const boundary = await exchange('a'.repeat(254) + '😀' + 'x');
    expect(boundary.manifestName).toBe('a'.repeat(254));
    expect(boundary.manifestName).toHaveLength(254);
    expect(boundary.manifestName.isWellFormed()).toBe(true);
    expect(boundary.receivedName).toBe(boundary.manifestName);
    expect(boundary.receivedName).not.toContain('\ufffd');
    for (const unchanged of ['b'.repeat(255), 'short.txt']) {
      const result = await exchange(unchanged);
      expect(result.manifestName).toBe(unchanged);
      expect(result.receivedName).toBe(unchanged);
    }
  });
  it('caps handcrafted legacy chunk names at 255 characters', async () => {
    const receiver = fixture();
    await receiver.files.chunk(receiver.contact, legacyChunkFrame('x'.repeat(900)));
    expect(receiver.D.accept).toHaveBeenCalledOnce();
    const receivedName = JSON.parse(receiver.D.accept.mock.calls[0][1]).name;
    expect(receivedName).toBe('x'.repeat(255));
    expect(receivedName).toHaveLength(255);
  });
  it('does not split a surrogate pair when capping a handcrafted legacy chunk name', async () => {
    const receiver = fixture(), original = 'a'.repeat(254) + '😀' + 'x';
    await receiver.files.chunk(receiver.contact, legacyChunkFrame(original));
    expect(receiver.D.accept).toHaveBeenCalledOnce();
    const receivedName = JSON.parse(receiver.D.accept.mock.calls[0][1]).name;
    expect(receivedName).toBe('a'.repeat(254));
    expect(receivedName).toHaveLength(254);
    expect(receivedName.isWellFormed()).toBe(true);
    expect(receivedName).not.toContain('\ufffd');
  });
  it.each(['b'.repeat(255), 'short.txt'])('leaves an in-range handcrafted legacy chunk name unchanged: %s', async expected => {
    const receiver = fixture();
    await receiver.files.chunk(receiver.contact, legacyChunkFrame(expected));
    expect(receiver.D.accept).toHaveBeenCalledOnce();
    expect(JSON.parse(receiver.D.accept.mock.calls[0][1]).name).toBe(expected);
  });
});

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const start = html.indexOf('else if (fileData) {');
const render = new Function('fileData', 'meta', '_blobUrls', '_expiry', 'CONFIG', 'esc', '_dbg',
  "let content = ''; if (false) {} " + html.slice(start, html.indexOf('// v3.1: Poll message', start)) + '; return content;');
const leave = new Function('_blobUrls', html.slice(html.indexOf('_blobUrls.forEach(url => URL.revokeObjectURL(url));'), html.indexOf('_blobUrls.clear();') + '_blobUrls.clear();'.length));
const renderFile = (value, urls, policy = { track() {} }) => render(value, { msgId: 'me:1000', disappearAt: 31000 }, urls, policy, { FILE_MAX: 1024 }, x => x, () => {});

describe('durable attachment bytes', () => {
  it.each([true, false])('persists identical sent/received bytes for authenticated=%s binary frames', async timed => {
    const sender = fixture(), receiver = fixture();
    if (!timed) Object.assign(sender.meta, { disappearAt: undefined, authenticated: false });
    expect(await sender.files.send(file())).toBe(true);
    expect(sender.D.relay).not.toHaveBeenCalled();
    if (timed) {
      const opened = decodeExpiry(JSON.parse(sender.frames[0]).payload, { ts: 1000 }, 1000);
      expect(receiver.files.manifest(receiver.contact, opened.body, opened)).toBe(true);
    }
    for (const frame of sender.frames.filter(f => f instanceof ArrayBuffer)) await receiver.files.chunk(receiver.contact, frame);
    const sent = sender.D.save.mock.calls[0][2], received = receiver.D.accept.mock.calls[0][1];
    expect(sent).toBe(received);
    expect(JSON.parse(sent)).toEqual({ type: 'file', name: 'private.txt', mime: 'text/plain', data: 'YWJjZGVmZw==' });
    const urls = new Set();
    for (const value of [sent, received]) {
      expect(renderFile(JSON.parse(JSON.stringify(value)), urls)).toContain('download="private.txt"');
      const old = [...urls][0];
      expect(await (await fetch(old)).text()).toBe('abcdefg');
      leave(urls);
      await expect(fetch(old)).rejects.toThrow();
      renderFile(value, urls);
      expect([...urls][0]).not.toBe(old);
      expect(await (await fetch([...urls][0])).text()).toBe('abcdefg');
      leave(urls);
    }
  });

  it.each([false, true])('round trips through local storage and expiry removes all bytes (vault=%s)', async enabled => {
    const h = fixture(); await h.files.send(file());
    const record = { ...h.meta, contactId: h.contact.id, text: 'attachment', fileData: h.D.save.mock.calls[0][2] };
    const vault = enabled ? await newVault('a separate strong vault password') : null;
    const seal = value => enabled ? sealVaultRecord(vault.key, vault.manifest, 'breeze-messenger', 'messages', record.msgId, value) : value;
    const open = value => enabled ? openVaultRecord(vault.key, vault.manifest, 'breeze-messenger', 'messages', record.msgId, value) : value;
    const disk = new Map([[record.msgId, JSON.parse(JSON.stringify(await seal(record)))]]);
    const raw = JSON.stringify([...disk.values()]);
    expect(raw.includes('YWJjZGVmZw==')).toBe(!enabled);
    const restored = await open(disk.get(record.msgId));
    expect(restored).toEqual(record);
    let now = 1000;
    const urls = new Set(), policy = createDisappearing({
      now: () => now, dom: () => null, blobs: urls, revoke: URL.revokeObjectURL,
      document: { querySelectorAll: () => [] }, clearReply() {}, blocked: () => false,
      all: () => Promise.all([...disk.values()].map(open)), del: async id => disk.delete(id),
      contacts: async () => [], pruneTransfers() {}, render() {}, dbg: vi.fn(),
    });
    renderFile(restored.fileData, urls, policy);
    const url = [...urls][0];
    expect(await (await fetch(url)).text()).toBe('abcdefg');
    now = record.disappearAt; await policy.sweep();
    expect(disk.size).toBe(0); expect(urls.size).toBe(0);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('keeps empty files openable via the existing relay representation', async () => {
    const h = fixture(), empty = Object.assign(new Blob([]), { name: 'empty.txt' });
    expect(await h.files.send(empty)).toBe(true);
    expect(h.frames).toHaveLength(0); expect(h.D.relay).toHaveBeenCalledOnce();
    const urls = new Set();
    renderFile(h.D.save.mock.calls[0][2], urls);
    expect((await (await fetch([...urls][0])).arrayBuffer()).byteLength).toBe(0);
    leave(urls);
  });

  it('bounds direct transfers and rendering, and reports read/storage errors', async () => {
    const h = fixture(), large = Object.assign(new Blob([new Uint8Array(1025)]), { name: 'large' });
    expect(await h.files.binary(h.contact, large, h.meta)).toBe(false);
    expect(await h.files.send(large)).toBe(false);
    expect(h.frames).toHaveLength(0); expect(h.D.save).not.toHaveBeenCalled();
    const urls = new Set();
    for (const data of ['A'.repeat(1372), Buffer.alloc(1025).toString('base64'), '%invalid', null]) renderFile({ name: 'bad', data }, urls);
    expect(urls.size).toBe(0);
    h.D.save.mockRejectedValue(new Error('storage failure'));
    expect(await h.files.send(file())).toBe(false);
    expect(h.D.toast).toHaveBeenCalledWith('toastSendFail', 'error');
    h.D.base64 = () => { throw new Error('encoding failure'); };
    expect(await h.files.send(file())).toBe(false);
  });
});
