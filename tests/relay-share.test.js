// Relay hand-over (usage-gap item 3): the supporter's official path
// for giving someone a place to land. buildRelayConnectString is the
// inverse of parseRelayConnectString for the JSON form, and its
// security invariant is structural: the builder has no pass field at
// all, so a billing pass can never leak into a shared string, and the
// string is handed over directly (copy / QR) — never inside an
// invite link (2026-11-27 decision). These tests pin the round-trip,
// the no-pass invariant, the panel action, the help coverage and the
// wiring.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelayConnectString, parseRelayConnectString } from '../src/app/setup-flow.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const flowSrc = readFileSync(join(root, 'src/app/setup-flow.js'), 'utf8');
const panelSrc = readFileSync(join(root, 'src/app/settings-panel.js'), 'utf8');
const viewSrc = readFileSync(join(root, 'src/app/settings-view.js'), 'utf8');
const helpSrc = readFileSync(join(root, 'src/app/settings-help.js'), 'utf8');

const KEYS = ['relayShareBtn', 'relayShareTitle', 'relayShareNote', 'helpSetShareRelay'];

describe('buildRelayConnectString', () => {
  it('round-trips through parseRelayConnectString (url + pin)', () => {
    const s = buildRelayConnectString({ url: 'https://relay.example.com', pin: 'PUBKEY123' });
    expect(typeof s).toBe('string');
    expect(parseRelayConnectString(s)).toEqual({ url: 'https://relay.example.com', pin: 'PUBKEY123', fingerprint: '', pass: '' });
    expect(isClipboardWorthy(s)).toBe(true);
  });

  it('omits the pin when the relay has none', () => {
    const s = buildRelayConnectString({ url: 'https://relay.example.com' });
    expect(JSON.parse(s)).toEqual({ url: 'https://relay.example.com' });
    expect(parseRelayConnectString(s).pin).toBe('');
  });

  it('can never carry a billing pass, even if the caller object has one', () => {
    const s = buildRelayConnectString({ url: 'https://relay.example.com', pin: 'K', pass: 'bzpass_secret', token: 'bzpass_secret', fingerprint: 'AB12' });
    const obj = JSON.parse(s);
    expect(Object.keys(obj).sort()).toEqual(['pin', 'url']);
    expect(s).not.toContain('bzpass');
    expect(parseRelayConnectString(s).pass).toBe('');
  });

  it('rejects missing or malformed input instead of morphing it', () => {
    expect(buildRelayConnectString(null)).toBeNull();
    expect(buildRelayConnectString({})).toBeNull();
    expect(buildRelayConnectString({ url: '' })).toBeNull();
    expect(buildRelayConnectString({ url: 'https://r.example', pin: 'x'.repeat(513) })).toBeNull();
    expect(buildRelayConnectString({ url: 'https://r.example', pin: 42 })).toBeNull();
  });
});

function isClipboardWorthy(s) {
  return s.trim().startsWith('{');
}

describe('relay share wiring', () => {
  it('the share flow renders one string for field, copy and QR alike', () => {
    expect(flowSrc).toContain('export function createRelayShareFlow(deps)');
    expect(flowSrc).toContain('current = buildRelayConnectString(relay) || \'\';');
    expect(flowSrc).toContain('field.value = current;');
    expect(flowSrc).toContain('navigator.clipboard.writeText(current)');
    expect(flowSrc).toContain('generateQR(current)');
    // The share string must never be composed into an invite link:
    // no join-parameter construction anywhere in this module.
    expect(flowSrc).not.toContain('?join=');
    expect(flowSrc).not.toContain('join=');
  });

  it('is bridged and instantiated in index.html with home relays', () => {
    expect(html).toContain('buildRelayConnectString, createRelayShareFlow } from \'./src/app/setup-flow.js\'');
    expect(html).toContain('function _shareRelayFlow()');
    expect(html).toContain('shareRelay: _shareRelayFlow');
    expect(html).toContain('relays: () => homeRelays().map(r => ({ url: r.url, pin: r.pin || \'\', label: r.label || r.url }))');
  });

  it('the settings panel offers the action and the view routes it', () => {
    expect(panelSrc).toContain("action('share-relay', 'users', t('relayShareBtn'))");
    expect(viewSrc).toContain("ev.target.closest('[data-action=\"share-relay\"]')");
    expect(viewSrc).toContain('deps.shareRelay?.()');
  });

  it('the settings help map covers the share-relay action', () => {
    expect(helpSrc).toContain("'share-relay': 'helpSetShareRelay'");
  });
});

describe('relay share i18n coverage', () => {
  it('defines the exact EN copy inline', () => {
    expect(html).toContain("relayShareBtn: 'Share this server'");
    expect(html).toContain("relayShareTitle: 'Share your server'");
    expect(html).toContain('relayShareNote:');
    expect(html).toContain('helpSetShareRelay:');
  });

  it('ships all four keys, non-empty, in every locale file', () => {
    const files = readdirSync(join(root, 'locales')).filter(f => f.endsWith('.json')).sort();
    expect(files).toHaveLength(107);
    for (const file of files) {
      const table = JSON.parse(readFileSync(join(root, 'locales', file), 'utf8'));
      for (const key of KEYS) {
        expect(typeof table[key], `${file}.${key}`).toBe('string');
        expect(table[key].trim().length, `${file}.${key} non-empty`).toBeGreaterThan(0);
      }
    }
    const ja = JSON.parse(readFileSync(join(root, 'locales', 'ja.json'), 'utf8'));
    expect(ja.relayShareBtn).toBe('このサーバーを渡す');
    expect(ja.relayShareTitle).toBe('自分のサーバーを渡す');
  });
});
