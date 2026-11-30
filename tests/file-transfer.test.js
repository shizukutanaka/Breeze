import { describe, expect, it, vi, afterEach } from 'vitest';
import { createFileTransfer } from '../src/app/file-transfer.js';
import { decodeExpiry } from '../src/app/disappearing.js';

function fixture() {
  let now = 1000;
  const frames = [], contact = { id: 'peer', pubB64: 'peer' }, meta = { ts: 1000, msgId: 'me:1000', disappearAt: 31000, authenticated: true };
  const D = { now: () => now, ms: { MIN: 60000 }, config: { FILE_MAX: 1024, CHUNK_SIZE: 3 },
    permit: async () => true, peers: () => ({ peer: { dc: { readyState: 'open', send: p => frames.push(p) } } }),
    myId: () => 'me', myPub: () => 'me', myName: () => 'Me', encrypt: async x => x, expect: async () => true, wait: async () => {}, base64: x => Buffer.from(x).toString('base64'),
    progress: () => ({ remove() {} }), track: vi.fn(), accept: vi.fn(async () => {}), dbg: vi.fn(),
    active: () => contact, timestamp: () => 1000, prepare: async () => ({ meta }), compress: async f => f,
    relayMax: 100, relay: vi.fn(async () => true), fanOut: vi.fn(), save: vi.fn(), releaseManifest: vi.fn(),
    toast: vi.fn(), t: x => x, group: vi.fn(),
  };
  return { D, contact, meta, frames, time: n => { now = n; }, files: createFileTransfer(D) };
}
const file = () => Object.assign(new Blob(['abcdefg'], { type: 'text/plain' }), { name: 'private.txt' });
afterEach(() => vi.useRealTimers());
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
    const href = receiver.D.track.mock.calls[0][1]; URL.revokeObjectURL(href);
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
    expect(h.D.fanOut.mock.calls[0].at(-1)).toMatchObject({ disappearAt: 31000 });
    expect(h.D.save).toHaveBeenCalledOnce();
  });
});
