import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createVoiceInput } from '../src/app/voice-input.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function makeEl(id = '') {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  const children = [];
  const el = {
    id,
    textContent: '',
    value: '',
    className: '',
    style: {},
    firstChild: null,
    classList: {
      add(...cs) { cs.forEach(c => classes.add(c)); },
      remove(...cs) { cs.forEach(c => classes.delete(c)); },
      contains(c) { return classes.has(c); },
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k]; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    async click() { for (const fn of (listeners.click || [])) await fn(); },
    insertBefore(child) { children.unshift(child); el.firstChild = children[0] || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    remove() { el._removed = true; },
  };
  return el;
}

describe('src/app/voice-input.js — createVoiceInput', () => {
  const savedDescriptors = {};
  const setGlobal = (k, value) => {
    if (!(k in savedDescriptors)) {
      savedDescriptors[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    }
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  };

  afterEach(() => {
    for (const [k, desc] of Object.entries(savedDescriptors)) {
      if (desc === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, desc);
      delete savedDescriptors[k];
    }
  });

  function setup({ contact, speechRecognition = null, mediaRecorderImpl = null } = {}) {
    const voiceBtn = makeEl('b-msg-voice');
    const sttBtn = makeEl('b-msg-stt');
    sttBtn.classList.add('hidden');
    const input = makeEl('msg-input');
    const bar = makeEl('msg-input-bar');
    const elems = { 'b-msg-voice': voiceBtn, 'b-msg-stt': sttBtn, 'msg-input': input, 'msg-input-bar': bar };

    let curContact = contact, identity = 'me-pub';
    const toasts = [];
    const puts = [];
    const relaySends = []; const sentFiles = [];
    const fanOuts = [];
    const appended = [];
    let rendered = 0;
    let autoHeightCalled = 0;
    const haptics = [];

    setGlobal('window', { SpeechRecognition: speechRecognition });
    setGlobal('document', { createElement: () => makeEl() });
    const trackStopped = { count: 0 };
    const stream = { getTracks: () => [{ stop: () => { trackStopped.count++; } }] };
    setGlobal('navigator', {
      language: 'en-US',
      mediaDevices: { getUserMedia: async () => stream },
    });
    if (mediaRecorderImpl) {
      setGlobal('MediaRecorder', mediaRecorderImpl);
    }

    const ui = createVoiceInput({
      DOM: { get: (id) => elems[id] || null },
      config: { FILE_MAX: 50 * 1024 * 1024, VOICE_MAX_MS: 120000 },
      haptic: { tap: () => haptics.push('tap'), send: () => haptics.push('send'), success: () => haptics.push('success') },
      t: (k) => k,
      showToast: (msg, type) => toasts.push({ msg, type }),
      safeSetHTML: () => {},
      dbg: () => {},
      autoHeight: () => { autoHeightCalled++; },
      encryptFor: async (payload) => 'enc:' + payload,
      relaySend: async (id, body, pub) => { relaySends.push({ id, body, pub }); },
      fanOut: (...args) => { fanOuts.push(args); },
      dbPut: async (store, rec) => { puts.push({ store, rec }); },
      appendMsg: (...args) => { appended.push(args); },
      renderContacts: () => { rendered++; },
      sendFile: async file => { sentFiles.push({ file, to: curContact.id }); return true; },
      correctedNow: () => 1700000000000,
      genMsgId: () => 'm-1',
      activeContact: () => curContact,
      myId: () => 'me-id',
      myPubB64: () => identity,
      myName: () => 'Me',
    });

    return {
      ui, voiceBtn, sttBtn, input, elems, sentFiles, toasts, puts, relaySends, fanOuts, appended,
      haptics, trackStopped,
      setContact: (c) => { curContact = c; },
      setIdentity: pub => { identity = pub; },
      rendered: () => rendered,
      autoHeightCalled: () => autoHeightCalled,
    };
  }

  it('refuses group chats before starting MediaRecorder', async () => {
    let gumCalled = false;
    const h = setup({ contact: { id: 'grp-1', isGroup: true, name: 'Team' } });
    globalThis.navigator.mediaDevices.getUserMedia = async () => { gumCalled = true; return { getTracks: () => [] }; };
    await h.voiceBtn.click();
    expect(gumCalled).toBe(false);
    expect(h.toasts).toEqual([{ msg: 'groupNoVoice', type: 'error' }]);
  });

  it('records and routes a 1:1 voice note through the shared timed file transport', async () => {
    let recorder;
    class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts.mimeType;
        this.state = 'inactive';
        recorder = this;
      }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob([new Uint8Array(256)]) });
        if (this.onstop) this._stopDone = this.onstop();
      }
    }
    class FakeFileReader {
      readAsDataURL() {
        this.result = 'data:audio/webm;base64,QUJDRA==';
        this._done = this.onload?.();
      }
    }
    setGlobal('FileReader', FakeFileReader);
    setGlobal('File', class FakeFile {
      constructor(parts, name, opts) { this.name = name; this.type = opts.type; this.size = 256; }
    });

    const contact = { id: 'bob', pubB64: 'bob-pub', name: 'Bob', isGroup: false };
    const h = setup({ contact, mediaRecorderImpl: FakeMediaRecorder });
    await h.voiceBtn.click();
    expect(recorder.state).toBe('recording');
    expect(h.voiceBtn.getAttribute('aria-pressed')).toBe('true');

    await h.voiceBtn.click();
    await recorder._stopDone;
    await new Promise(r => setTimeout(r, 0));

    expect(h.trackStopped.count).toBe(1);
    expect(h.sentFiles).toHaveLength(1);
    expect(h.sentFiles[0].file.type).toBe('audio/webm;codecs=opus');
    expect(h.sentFiles[0].to).toBe('bob');
    expect(h.relaySends).toHaveLength(0);
    expect(h.haptics).toContain('success');
  });

  it('backstops a mid-recording switch to a group chat without encrypting or sending', async () => {
    let recorder;
    class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts.mimeType;
        this.state = 'inactive';
        recorder = this;
      }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob([new Uint8Array(256)]) });
        if (this.onstop) this._stopDone = this.onstop();
      }
    }
    class FakeFileReader {
      readAsDataURL() {
        this.result = 'data:audio/webm;base64,QUJDRA==';
        this._done = this.onload?.();
      }
    }
    setGlobal('FileReader', FakeFileReader);
    setGlobal('File', class FakeFile {
      constructor(parts, name, opts) { this.name = name; this.type = opts.type; this.size = 256; }
    });

    const h = setup({ contact: { id: 'bob', pubB64: 'bob-pub', name: 'Bob', isGroup: false }, mediaRecorderImpl: FakeMediaRecorder });
    await h.voiceBtn.click();
    // Switch active contact to a group mid-recording
    h.setContact({ id: 'grp-1', isGroup: true, name: 'Team' });
    await h.voiceBtn.click();
    await recorder._stopDone;
    await new Promise(r => setTimeout(r, 0));

    expect(h.toasts).toEqual([{ msg: 'groupNoVoice', type: 'error' }]);
    expect(h.relaySends).toHaveLength(0);
    expect(h.fanOuts).toHaveLength(0);
  });

  it.each(['chat', 'identity', 'key', 'blocked', 'no-chat'])('does not send a recording after a %s change', async change => {
    let recorder;
    class Recorder {
      static isTypeSupported() { return true; }
      constructor(stream, opts) { Object.assign(this, { stream, mimeType: opts.mimeType, state: 'inactive' }); recorder = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(256)]) }); this.done = this.onstop?.(); }
    }
    const bob = { id: 'bob', pubB64: 'bob-pub' };
    const h = setup({ contact: bob, mediaRecorderImpl: Recorder });
    await h.voiceBtn.click();
    if (change === 'chat') h.setContact({ id: 'carol', pubB64: 'carol-pub' });
    if (change === 'identity') h.setIdentity('other-account');
    if (change === 'key') bob.pubB64 = 'replacement';
    if (change === 'blocked') bob.blocked = true;
    if (change === 'no-chat') h.setContact(null);
    recorder.stop(); await recorder.done;
    expect(h.sentFiles).toEqual([]);
    expect(h.haptics).not.toContain('success');
    h.ui.cleanup();
  });

  it.each(['chat', 'identity', 'cleanup'])('releases delayed microphone permission after %s changes', async change => {
    const made = [];
    class Recorder {
      static isTypeSupported() { return true; }
      constructor() { made.push(this); }
    }
    const h = setup({ contact: { id: 'bob', pubB64: 'bob-pub' }, mediaRecorderImpl: Recorder });
    let resolve;
    const stopped = vi.fn();
    navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
    const starting = h.voiceBtn.click();
    await h.voiceBtn.click();
    if (change === 'chat') h.setContact({ id: 'carol', pubB64: 'carol-pub' });
    if (change === 'identity') h.setIdentity('other');
    if (change === 'cleanup') h.ui.cleanup();
    resolve({ getTracks: () => [{ stop: stopped }] }); await starting;
    expect(stopped).toHaveBeenCalledOnce();
    expect(made).toEqual([]);
    expect(h.sentFiles).toEqual([]);
  });

  it('canceled permission resolving after returning to the same chat cannot replace a fresh recording', async () => {
    const recorders = [];
    class Recorder {
      static isTypeSupported() { return true; }
      constructor() { recorders.push(this); }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    }
    const h = setup({ contact: { id: 'bob', pubB64: 'bob-pub' }, mediaRecorderImpl: Recorder });
    let resolve;
    const stopped = vi.fn();
    const gum = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
    const stale = h.voiceBtn.click();
    h.ui.cleanup();
    navigator.mediaDevices.getUserMedia = gum;
    await h.voiceBtn.click();
    resolve({ getTracks: () => [{ stop: stopped }] });
    await stale;
    expect(stopped).toHaveBeenCalledOnce();
    expect(recorders).toHaveLength(1);
    expect(h.voiceBtn.getAttribute('aria-pressed')).toBe('true');
    h.ui.cleanup();
    expect(h.trackStopped.count).toBe(1);
    expect(h.voiceBtn.getAttribute('aria-pressed')).toBe('false');
    expect(h.toasts).toEqual([]);
  });

  it('releases the microphone when recorder setup fails', async () => {
    class Recorder {
      static isTypeSupported() { return false; }
      constructor() { throw new Error('unsupported'); }
    }
    const h = setup({ contact: { id: 'bob' }, mediaRecorderImpl: Recorder });
    await h.voiceBtn.click();
    expect(h.trackStopped.count).toBe(1);
    expect(h.sentFiles).toEqual([]);
    expect(h.toasts).toEqual([{ msg: 'toastMicDenied', type: 'error' }]);
  });

  it('cleanup invalidates an already queued stop callback', async () => {
    let recorder;
    class Recorder {
      static isTypeSupported() { return true; }
      constructor(stream, opts) { Object.assign(this, { stream, mimeType: opts.mimeType, state: 'inactive' }); recorder = this; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(256)]) }); }
    }
    const h = setup({ contact: { id: 'bob', pubB64: 'bob-pub' }, mediaRecorderImpl: Recorder });
    await h.voiceBtn.click(); recorder.stop();
    const queuedStop = recorder.onstop;
    h.ui.cleanup(); await queuedStop();
    expect(h.sentFiles).toEqual([]);
  });

  it('cleanup() stops an active recording without firing onstop or sending', async () => {
    let recorder;
    class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor(stream, opts) {
        this.stream = stream;
        this.mimeType = opts.mimeType;
        this.state = 'inactive';
        recorder = this;
      }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        if (this.onstop) this.onstop();
      }
    }
    const contact = { id: 'bob', pubB64: 'bob-pub', name: 'Bob', isGroup: false };
    const h = setup({ contact, mediaRecorderImpl: FakeMediaRecorder });
    await h.voiceBtn.click();
    expect(recorder.state).toBe('recording');

    h.ui.cleanup();
    expect(recorder.state).toBe('inactive');
    expect(recorder.onstop).toBeNull();
    expect(h.trackStopped.count).toBe(1);
    expect(h.relaySends).toHaveLength(0);
  });

  it('wires Speech-to-Text when SpeechRecognition is available', async () => {
    let recInstance;
    class FakeSR {
      constructor() { recInstance = this; this.started = 0; this.stopped = 0; }
      start() { this.started++; }
      stop() { this.stopped++; }
    }
    const h = setup({ contact: { id: 'bob', pubB64: 'bob-pub', name: 'Bob' }, speechRecognition: FakeSR });
    expect(h.sttBtn.classList.contains('hidden')).toBe(false);

    await h.sttBtn.click();
    expect(recInstance.started).toBe(1);
    expect(h.sttBtn.getAttribute('aria-pressed')).toBe('true');

    recInstance.onresult({ results: [{ isFinal: true, 0: { transcript: 'hello world' } }] });
    expect(h.input.value).toBe('hello world');
    expect(h.autoHeightCalled()).toBe(1);

    h.ui.cleanup();
    expect(recInstance.stopped).toBe(1);
  });

  function dictation() {
    const sessions = [];
    class Recognition {
      start() { sessions.push(this); }
      abort = vi.fn();
      stop = vi.fn();
      result(transcript) { this.onresult({ results: [{ isFinal: true, 0: { transcript } }] }); }
    }
    const contact = { id: 'bob', pubB64: 'bob-pub' };
    return { ...setup({ contact, speechRecognition: Recognition }), contact, sessions };
  }

  it.each(['chat', 'account', 'key', 'blocked', 'no-chat', 'typing'])('ignores late dictation after %s changes', async change => {
    const h = dictation();
    await h.sttBtn.click();
    if (change === 'chat') h.setContact({ id: 'carol', pubB64: 'carol-pub' });
    if (change === 'account') h.setIdentity('other-account');
    if (change === 'key') h.contact.pubB64 = 'replacement';
    if (change === 'blocked') h.contact.blocked = true;
    if (change === 'no-chat') h.setContact(null);
    if (change === 'typing') h.input.value = 'new draft';
    h.sessions[0].result('private');
    expect(h.sessions[0].abort).toHaveBeenCalledOnce();
    expect(h.input.value).toBe(change === 'typing' ? 'new draft' : '');
    expect(h.sttBtn.getAttribute('aria-pressed')).toBe('false');
    expect(h.autoHeightCalled()).toBe(0);
  });

  it('ignores canceled results, errors and end events after restarting in the same chat', async () => {
    const h = dictation();
    await h.sttBtn.click();
    h.ui.cleanup();
    await h.sttBtn.click();
    const [old, current] = h.sessions;
    old.result('stale');
    old.onerror({ error: 'aborted' });
    old.onend();
    expect(h.toasts).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.sttBtn.getAttribute('aria-pressed')).toBe('true');
    await h.sttBtn.click();
    expect(current.stop).toHaveBeenCalledOnce();
    current.result('final after stop');
    current.onend();
    expect(h.input.value).toBe('final after stop');
    expect(h.sttBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('wiring: index.html exposes window.__breezeVoiceInput and delegates cleanup', () => {
    expect(html).toContain("import { createVoiceInput } from './src/app/voice-input.js?composer=1'; window.__breezeVoiceInput = { createVoiceInput };");
    expect(html).toContain('globalThis.__breezeVoiceInput?.createVoiceInput(');
    expect(html).toContain('_voiceInput?.cleanup();');
  });
});
