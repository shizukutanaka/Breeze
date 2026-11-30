import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCallManager } from '../src/app/call.js';

const saved = {};
const KEYS = ['CONFIG', 'MS', '_DOM', '_dbg', '_turnCredential', 'document', 'window'];

beforeAll(() => {
  for (const k of KEYS) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  globalThis.CONFIG = { ICE_CANDIDATE_POOL_SIZE: 10, CALL_E2E_SIGNAL: false };
  globalThis.MS = { SEC: 1000 };
  globalThis._DOM = { get: () => null };
  globalThis._dbg = () => {};
  globalThis._turnCredential = null;
  globalThis.document = { addEventListener: () => {}, hidden: true };
  globalThis.window = globalThis;
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
  }
});

function deps(settings) {
  return {
    encryptFor: async () => '', decryptFrom: async () => '', fetchCaps: async () => ({}),
    _signal: () => {}, _signalAwait: async () => null, relaySend: async () => {},
    _intervals: [], _ac: { signal: undefined }, settings,
    myId: () => 'me000000000', myPubB64: () => 'PUB', myName: () => 'Me',
  };
}

describe('relay-only settings propagation', () => {
  it('call ICE config follows the live settings object across replacement', () => {
    let current = { relayOnly: true };
    const mgr = createCallManager(deps(() => current));
    expect(mgr.getCallICEConfig().iceTransportPolicy).toBe('relay');
    current = { relayOnly: false };
    expect(mgr.getCallICEConfig().iceTransportPolicy).toBeUndefined();
    current = { relayOnly: true };
    expect(mgr.getCallICEConfig().iceTransportPolicy).toBe('relay');
  });

  it('index wires the live settings accessor into the call manager', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const start = html.indexOf('  const _callMgr =');
    const end = html.indexOf('\n  // Call button handlers', start);
    const wiring = html.slice(start, end);
    expect(wiring).toContain('settings: () => _settings');
    expect(wiring).not.toContain('_ac, _settings,');
  });

  it('relay-only changes persist and a stored 0 is honored on load', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const settingsView = readFileSync(new URL('../src/app/settings-view.js', import.meta.url), 'utf8');
    expect(settingsView).toContain('deps.settings().relayOnly = cb.checked; deps.saveSettings();');
    expect(html).toContain("const relayOnlyPref = localStorage.getItem('brz-relay-only'); if (relayOnlyPref !== null) _settings.relayOnly = relayOnlyPref === '1';");
  });
});
