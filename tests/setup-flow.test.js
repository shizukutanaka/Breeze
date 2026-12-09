// Setup friction pass (2026-12-09): the pure logic of
// src/app/setup-flow.js — generated display names, the connection
// string parser, the clipboard heuristic, and the add dialog's check
// state machine. The security invariants pinned here:
//   - a wrong-typed or oversized credential field rejects the WHOLE
//     string (never silently dropped → never a different pin than the
//     operator published);
//   - credentials never survive in the cleaned URL;
//   - the clipboard offer needs credentials, a bare URL is not enough;
//   - Add can only act on the exact string last checked (a slow stale
//     check must never enable it for a different string).
import { describe, it, expect, vi } from 'vitest';
import { generateDisplayName, parseRelayConnectString, isClipboardConnectString, createRelayConnectController } from '../src/app/setup-flow.js';

describe('generateDisplayName', () => {
  it('builds a two-word name from the word lists', () => {
    expect(generateDisplayName(() => 0)).toBe('Amber Badger');
    expect(generateDisplayName(() => 0.999999)).toBe('Warm Willow');
    expect(generateDisplayName()).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  });

  it('clamps an out-of-range random source instead of producing undefined', () => {
    expect(generateDisplayName(() => 1)).toBe('Warm Willow');
    expect(generateDisplayName(() => -1)).toBe('Amber Badger');
  });
});

describe('parseRelayConnectString', () => {
  it('accepts the legacy bare URL form', () => {
    expect(parseRelayConnectString('https://relay.example.com'))
      .toEqual({ url: 'https://relay.example.com/', pin: '', fingerprint: '', pass: '' });
    expect(parseRelayConnectString('relay.example.com/path')?.url).toBe('https://relay.example.com/path');
  });

  it('extracts credentials from query params and strips them from the URL', () => {
    const p = parseRelayConnectString('https://relay.example.com/?pin=KEY123&fp=3F2A%209C41&pass=bzpass_x&keep=1');
    expect(p.pin).toBe('KEY123');
    expect(p.fingerprint).toBe('3F2A 9C41');
    expect(p.pass).toBe('bzpass_x');
    expect(p.url).toBe('https://relay.example.com/?keep=1');
    expect(p.url).not.toContain('bzpass_x');
    expect(p.url).not.toContain('KEY123');
  });

  it('extracts credentials from fragment params too', () => {
    const p = parseRelayConnectString('https://relay.example.com/#fingerprint=AB12&token=bzpass_y');
    expect(p.fingerprint).toBe('AB12');
    expect(p.pass).toBe('bzpass_y');
    expect(p.url).toBe('https://relay.example.com/');
  });

  it('parses the JSON form, including field aliases', () => {
    expect(parseRelayConnectString('{"url":"https://r.example","pin":"K","fingerprint":"AB","pass":"bzpass_z"}'))
      .toEqual({ url: 'https://r.example', pin: 'K', fingerprint: 'AB', pass: 'bzpass_z' });
    expect(parseRelayConnectString('{"relay":"https://r.example","fp":"AB","token":"bzpass_z"}')?.fingerprint).toBe('AB');
  });

  it('rejects garbage, empty, and hostless input', () => {
    for (const bad of ['', '   ', 'not a url at all :::', '{broken json', '{"pin":"K"}', 'https://', null, undefined, 42, {}]) {
      expect(parseRelayConnectString(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('rejects a wrong-typed credential field instead of dropping it (P-13)', () => {
    expect(parseRelayConnectString('{"url":"https://r.example","pin":123}')).toBeNull();
    expect(parseRelayConnectString('{"url":"https://r.example","pass":["x"]}')).toBeNull();
    expect(parseRelayConnectString('{"url":42}')).toBeNull();
  });

  it('rejects oversized fields instead of truncating them (P-13)', () => {
    expect(parseRelayConnectString('{"url":"https://r.example","pin":"' + 'x'.repeat(513) + '"}')).toBeNull();
    expect(parseRelayConnectString('x'.repeat(5000))).toBeNull();
  });
});

describe('isClipboardConnectString', () => {
  it('requires credentials or the JSON form — a bare copied URL is not an offer', () => {
    expect(isClipboardConnectString('https://relay.example.com')).toBe(false);
    expect(isClipboardConnectString('https://example.com/some/article?x=1')).toBe(false);
    expect(isClipboardConnectString('hello world')).toBe(false);
    expect(isClipboardConnectString('https://relay.example.com/?fp=AB12')).toBe(true);
    expect(isClipboardConnectString('https://relay.example.com/?pass=bzpass_x')).toBe(true);
    expect(isClipboardConnectString('{"url":"https://relay.example.com"}')).toBe(true);
  });
});

describe('createRelayConnectController', () => {
  const flush = () => new Promise(r => setTimeout(r, 5));
  function harness({ attestImpl } = {}) {
    const statuses = [];
    let addEnabled = null;
    const added = [];
    let closed = 0;
    const ctl = createRelayConnectController({
      t: (k, ...a) => k + (a.length ? ':' + a.join(':') : ''),
      attest: attestImpl || (async (parsed) => ({ url: parsed.url, relayKey: 'KEY', health: {}, fingerprint: 'AB CD' })),
      add: async (res, parsed) => { added.push([res, parsed]); },
      errorText: (e) => 'err:' + e,
      onClose: () => { closed++; },
      debounceMs: 0,
    });
    ctl.bind({ setStatus: (text, kind) => statuses.push([text, kind]), setAddEnabled: (on) => { addEnabled = on; } });
    return { ctl, statuses, added, isAddEnabled: () => addEnabled, closedCount: () => closed };
  }

  it('a passing check shows the ready line with url + fingerprint and enables Add', async () => {
    const h = harness();
    h.ctl.input('https://relay.example.com');
    await flush();
    expect(h.statuses.at(-1)).toEqual(['relayConnectReady:https://relay.example.com/:AB CD', 'ok']);
    expect(h.isAddEnabled()).toBe(true);
    await h.ctl.confirm();
    expect(h.added).toHaveLength(1);
    expect(h.added[0][0].relayKey).toBe('KEY');
    expect(h.closedCount()).toBe(1);
  });

  it('an unparsable string shows the invalid reason and never enables Add', async () => {
    const h = harness();
    h.ctl.input('::: garbage');
    await flush();
    expect(h.statuses.at(-1)).toEqual(['err:invalid', 'error']);
    expect(h.isAddEnabled()).toBe(false);
    await h.ctl.confirm();
    expect(h.added).toHaveLength(0);
  });

  it('an attestation failure surfaces its mapped reason (fail-closed)', async () => {
    const h = harness({ attestImpl: async () => ({ error: 'pin-mismatch' }) });
    h.ctl.input('https://relay.example.com/?fp=AB');
    await flush();
    expect(h.statuses.at(-1)).toEqual(['err:pin-mismatch', 'error']);
    expect(h.isAddEnabled()).toBe(false);
  });

  it('editing after a passing check disables Add until the new string passes', async () => {
    const h = harness();
    h.ctl.input('https://relay.example.com');
    await flush();
    expect(h.isAddEnabled()).toBe(true);
    h.ctl.input('https://other.example.com');
    expect(h.isAddEnabled()).toBe(false);
    await flush();
    expect(h.isAddEnabled()).toBe(true);
    expect(h.ctl.ready.res.url).toBe('https://other.example.com/');
  });

  it('a slow stale check cannot enable Add for a newer string (P-13)', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const h = harness({ attestImpl: async (parsed) => {
      if (parsed.url.includes('slow')) { await gate; return { url: parsed.url, relayKey: 'SLOW', health: {}, fingerprint: 'FF' }; }
      return { error: 'unreachable' };
    } });
    h.ctl.immediate('https://slow.example.com');
    h.ctl.immediate('https://fast.example.com');
    await flush();
    expect(h.statuses.at(-1)).toEqual(['err:unreachable', 'error']);
    release();
    await flush();
    // The stale success arrived last but must have been discarded.
    expect(h.statuses.at(-1)).toEqual(['err:unreachable', 'error']);
    expect(h.isAddEnabled()).toBe(false);
    await h.ctl.confirm();
    expect(h.added).toHaveLength(0);
  });

  it('an attest that throws is reported as unreachable, not a crash', async () => {
    const h = harness({ attestImpl: async () => { throw new Error('boom'); } });
    h.ctl.input('https://relay.example.com');
    await flush();
    expect(h.statuses.at(-1)).toEqual(['err:unreachable', 'error']);
    expect(h.isAddEnabled()).toBe(false);
  });
});
