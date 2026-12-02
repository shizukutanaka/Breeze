// mi-contact-card v1: export shape, validation, round-trip with forward-compatible
// unknown fields, and contact registration with the Kaname section linked locally.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildBreezeContactCard,
  serializeContactCard,
  parseContactCard,
  createContactCardTools,
} from '../src/app/contact-card.js';
import { createFingerprint } from '../src/crypto/fingerprint.js';

const pub = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const otherPub = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const fastFingerprint = createFingerprint({ iterations: 8 });
const parseFast = (text) => parseContactCard(text, { fingerprint: fastFingerprint });

function interp(k, ...args) {
  return k + args.map((a) => ':' + a).join('');
}

async function validCard() {
  const card = await buildBreezeContactCard({ identityPub: pub, name: 'Alice', created: '2026-12-02T00:00:00.000Z', fingerprint: fastFingerprint });
  card.kaname = { email: 'alice@example.com', identity_pub: pub, safety_number: '12345 67890' };
  card.futureTop = { nested: ['kept'] };
  card.breeze.futureSectionField = 42;
  return card;
}

describe('mi-contact-card v1 pure format', () => {
  it('builds a Breeze card and round-trips byte-equivalent data including unknown fields', async () => {
    const card = await validCard();
    expect(card.format).toBe('mi-contact-card');
    expect(card.version).toBe(1);
    expect(card.breeze.identity_pub).toBe(pub);
    expect(card.breeze.safety_number).toMatch(/^(\d{5} ){5}\d{5}$/);
    const text = serializeContactCard(card);
    const parsed = await parseFast(text);
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed.card)).toBe(JSON.stringify(card));
    expect(parsed.card.futureTop).toEqual({ nested: ['kept'] });
    expect(parsed.card.breeze.futureSectionField).toBe(42);
  });

  it('rejects malformed JSON, version mismatch, and a card with neither identity section', async () => {
    expect((await parseFast('not json')).code).toBe('invalid-json');
    const card = await validCard();
    expect((await parseFast(JSON.stringify({ ...card, version: 2 }))).code).toBe('version');
    expect((await parseFast(JSON.stringify({ format: 'mi-contact-card', version: 1, created: card.created }))).code).toBe('missing-sections');
  });

  it('rejects wrong format, bad key material, an overlarge input and a mismatched Breeze safety number', async () => {
    const card = await validCard();
    expect((await parseFast(JSON.stringify({ ...card, format: 'other' }))).code).toBe('format');
    expect((await parseFast(JSON.stringify({ ...card, breeze: { ...card.breeze, identity_pub: 'not base64!' } }))).code).toBe('invalid-field');
    expect((await parseFast('x' + ' '.repeat(65537))).code).toBe('too-large');
    expect((await parseFast(JSON.stringify({ ...card, breeze: { ...card.breeze, safety_number: '00000 00000 00000 00000 00000 00000 00000 00000 00000 00000 00000 00000' } }))).code).toBe('safety-mismatch');
  });
});

describe('contact-card factory registration', () => {
  const saved = {};
  beforeAll(() => {
    for (const k of ['document']) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  });
  afterAll(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k];
    }
  });

  function installPicker(text) {
    const input = {
      type: '', accept: '', style: {},
      addEventListener(name, fn) { this['on' + name] = fn; },
      click() { this.onchange({ target: { files: [{ text: async () => text }] } }); },
      remove() {},
    };
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: (tag) => (tag === 'input' ? input : { click() {}, remove() {}, style: {} }) },
      configurable: true,
    });
  }

  function deps(cardText, puts, downloads, existing = null) {
    installPicker(cardText);
    let record = existing;
    const toasts = [];
    return {
      identityPub: () => pub,
      myName: () => 'Me',
      activeContact: () => record,
      dbGet: async () => record,
      dbPut: async (store, value) => { record = structuredClone(value); puts.push([store, structuredClone(value)]); return true; },
      addContact: async (pubkey, name) => { record = { id: pubkey.slice(0, 12), pubB64: pubkey, name }; },
      renderContacts: async () => {},
      downloadBlob: (blob, filename) => downloads.push({ blob, filename }),
      auditLog: () => {},
      t: interp,
      esc: (x) => String(x),
      safeSetHTML: () => {},
      showToast: (msg, type) => { toasts.push({ msg, type }); },
      toasts,
      fingerprint: fastFingerprint,
      dbg: () => {},
    };
  }

  it('round-trips the user-facing export into an importable contact card', async () => {
    const puts = [], downloads = [];
    const d = deps('', puts, downloads);
    const tools = createContactCardTools(d);
    expect((await tools.exportMine()).ok).toBe(true);
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('breeze-contact-card.contact.json');
    const exportedText = await downloads[0].blob.text();
    const imported = await tools.importCardText(exportedText);
    expect(imported.ok).toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0][1].contactCard.breeze.identity_pub).toBe(pub);
    expect(puts[0][1].contactCard.format).toBe('mi-contact-card');
  });

  it('imports a card as a contact, links the Kaname identity, then re-exports the stored card with unknown fields intact', async () => {
    const card = await validCard();
    const text = serializeContactCard(card);
    const puts = [], downloads = [];
    const d = deps(text, puts, downloads);
    const tools = createContactCardTools(d);
    await tools.importCardText(text);
    expect(puts).toHaveLength(1);
    const stored = puts[0][1];
    expect(stored.pubB64).toBe(pub);
    expect(stored.kaname.email).toBe('alice@example.com');
    expect(stored.contactCard.futureTop).toEqual({ nested: ['kept'] });

    await tools.exportStored();
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toMatch(/^breeze-contact-.*\.json$/);
    const exportedText = await downloads[0].blob.text();
    const reparsed = await parseFast(exportedText);
    expect(reparsed.ok).toBe(true);
    expect(JSON.stringify(reparsed.card)).toBe(JSON.stringify(stored.contactCard));
    expect(reparsed.card.kaname.email).toBe('alice@example.com');
    expect(reparsed.card.breeze.futureSectionField).toBe(42);
  });

  it('does not overwrite a different saved key for the same contact ID', async () => {
    const card = await validCard();
    const existing = { id: pub.slice(0, 12), pubB64: otherPub, name: 'Existing' };
    const puts = [], downloads = [];
    const d = deps(serializeContactCard(card), puts, downloads, existing);
    const tools = createContactCardTools(d);
    await tools.importCardText(serializeContactCard(card));
    expect(puts).toEqual([]);
    expect(d.toasts.some((x) => x.type === 'error' && x.msg.startsWith('ccKeyConflict'))).toBe(true);
  });
});

describe('index.html contact-card wiring', () => {
  it('bridges the deployed module and exposes the three slash command paths', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(html).toContain('window.__breezeContactCard = { createContactCardTools }');
    expect(html).toContain('const _contactCards =');
    expect(html).toContain("val === '/card export'");
    expect(html).toContain("val === '/card import'");
    expect(html).toContain("val === '/card export-contact'");
    expect(html).toContain('contact.kaname ?');
    expect(readFileSync(new URL('../sw.js', import.meta.url), 'utf8')).toContain('/src/app/contact-card.js');
  });
});
