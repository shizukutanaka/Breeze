import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createCallManager } from '../src/app/call.js';

// Mid-call transport drops (D3): connectionState 'disconnected' is a
// transient WebRTC state that usually heals on its own when packets
// resume. The pre-fix handler ended the call on the first 'disconnected',
// so a brief coverage hole on a moving train killed an established call
// instantly and silently. These tests pin the grace behaviour: an
// established call is held open (15s), heals without side effects, and
// only a terminal 'failed' — or a drop that outlives the grace — ends
// it, with an honest 'callDropped' toast. Pre-connect drops keep the
// old immediate-end behaviour.

class FakeEl {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.className = ''; this.textContent = '';
    this.attrs = {}; this.onclick = null;
    this.classList = { add() {}, remove() {}, contains: () => false, toggle() {} };
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { this.children.push(...cs); }
  replaceChildren(frag) { this.children = frag ? [...frag.children] : []; }
  remove() {}
}

const saved = {};
function setGlobal(k, v) {
  if (!(k in saved)) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
}
function restoreGlobals() {
  for (const [k, d] of Object.entries(saved)) {
    if (d === undefined) delete globalThis[k];
    else Object.defineProperty(globalThis, k, d);
    delete saved[k];
  }
}

describe('call transport drop grace (D3)', () => {
  let events, pcs, toasts;
  beforeEach(() => {
    events = []; pcs = []; toasts = [];
    setGlobal('window', globalThis);
    setGlobal('_dbg', () => {});
    setGlobal('showToast', (text, type) => { toasts.push({ text, type }); });
    setGlobal('t', (k) => k);
    setGlobal('_DOM', { get: () => null });
    setGlobal('CONFIG', { CALL_E2E_SIGNAL: false, CALL_TIMEOUT_MS: 60000, ICE_CANDIDATE_POOL_SIZE: 0 });
    setGlobal('MS', { SEC: 1000 });
    setGlobal('API', null);
    setGlobal('_turnCredential', null);
    setGlobal('document', { createElement: (t) => new FakeEl(t), addEventListener() {}, body: new FakeEl('body'), hidden: false });
    setGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
    class FakePC {
      constructor() { this.connectionState = 'new'; this.signalingState = 'stable'; pcs.push(this); }
      addTrack() {} getTransceivers() { return []; }
      async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
      async createAnswer() { return { type: 'answer', sdp: 'v=0' }; }
      async setLocalDescription() {} async setRemoteDescription() {} async addIceCandidate() {}
      close() {}
    }
    setGlobal('RTCPeerConnection', FakePC);
    setGlobal('MediaStream', class { getTracks() { return []; } addTrack() {} });
    setGlobal('RTCSessionDescription', class { constructor(d) { Object.assign(this, d); } });
    vi.useFakeTimers();
  });
  afterEach(() => { restoreGlobals(); vi.useRealTimers(); });

  const deps = () => ({
    encryptFor: async (pt) => pt, decryptFrom: async (d) => d, fetchCaps: async () => ({}),
    _signal: () => {}, _signalAwait: async () => ({ ok: false, json: async () => ({ messages: [] }) }),
    relaySend: async () => {}, _intervals: [], _ac: { signal: undefined }, _settings: {},
    myId: () => 'me000000000', myPubB64: () => 'PUB', myName: () => 'Me',
    onCallEvent: (e) => { events.push(e); },
  });
  const contact = { id: 'c1', name: 'Ada', pubB64: 'PEERPUB' };

  async function establishedCall(m) {
    await m.startCall(contact, false);
    const pc = pcs[0];
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    expect(m.state()).toBe('connected');
    return pc;
  }

  it('a brief disconnected blip does not end an established call, and healing is silent', async () => {
    const m = createCallManager(deps());
    const pc = await establishedCall(m);
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    expect(m.state()).toBe('connected');
    expect(events.map(e => e.kind)).toEqual(['start', 'connected']);
    vi.advanceTimersByTime(10000);
    expect(m.state()).toBe('connected');
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    // Healed: no second 'connected' history event, no toast, call lives on.
    expect(events.map(e => e.kind)).toEqual(['start', 'connected']);
    expect(toasts).toEqual([]);
    vi.advanceTimersByTime(30000);
    expect(m.state()).toBe('connected');
    m.endCall();
    expect(events.map(e => e.kind)).toEqual(['start', 'connected', 'end']);
  });

  it('a drop that outlives the grace ends the call with an honest toast', async () => {
    const m = createCallManager(deps());
    const pc = await establishedCall(m);
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    vi.advanceTimersByTime(14999);
    expect(m.state()).toBe('connected');
    vi.advanceTimersByTime(1);
    expect(m.state()).toBe('idle');
    expect(events.map(e => e.kind)).toEqual(['start', 'connected', 'end']);
    expect(toasts).toEqual([{ text: 'callDropped', type: 'error' }]);
  });

  it('a terminal failed state ends an established call at once, with the toast', async () => {
    const m = createCallManager(deps());
    const pc = await establishedCall(m);
    pc.connectionState = 'failed';
    pc.onconnectionstatechange();
    expect(m.state()).toBe('idle');
    expect(toasts).toEqual([{ text: 'callDropped', type: 'error' }]);
  });

  it('hanging up during the grace cancels the pending drop (no late toast, no double end)', async () => {
    const m = createCallManager(deps());
    const pc = await establishedCall(m);
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    m.endCall();
    expect(events.map(e => e.kind)).toEqual(['start', 'connected', 'end']);
    vi.advanceTimersByTime(30000);
    expect(toasts).toEqual([]);
    expect(events.map(e => e.kind)).toEqual(['start', 'connected', 'end']);
  });

  it('a pre-connect drop still ends the call immediately, without the toast', async () => {
    const m = createCallManager(deps());
    await m.startCall(contact, false);
    expect(m.state()).toBe('calling');
    const pc = pcs[0];
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    expect(m.state()).toBe('idle');
    expect(toasts).toEqual([]);
  });
});
