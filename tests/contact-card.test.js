// mi-contact-card v1: export shape, validation, round-trip with forward-compatible
// unknown fields, and contact registration with the Kaname section linked locally.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildBreezeContactCard,
  serializeContactCard,
  parseContactCard,
  createContactCardTools,
  contactCardHtml,
  CAPS_CONTACT_CARD,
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

describe('contact introduction (in-conversation card delivery)', () => {
  const peer = { id: 'peer00000001', pubB64: otherPub, name: 'Peer' };
  const target = { id: pub.slice(0, 12), pubB64: pub, name: 'Alice' };

  function introDeps({ caps = [CAPS_CONTACT_CARD], active = peer } = {}) {
    const messages = new Map(), contacts = new Map([[peer.id, { ...peer }], [target.id, { ...target }]]);
    const sent = [], appended = [], replay = new Set();
    let sendTs = 1000;
    const d = {
      identityPub: () => otherPub, myName: () => 'Me', myId: () => 'me0000000001', myPubB64: () => otherPub,
      activeContact: () => active,
      dbGet: async (store, id) => (store === 'messages' ? messages.get(id) : contacts.get(id)) || null,
      dbPut: async (store, value) => { (store === 'messages' ? messages : contacts).set(value.msgId || value.id, structuredClone(value)); return true; },
      dbGetAll: async () => [...contacts.values()],
      addContact: async () => {}, renderContacts: () => {}, downloadBlob: () => {}, auditLog: () => {},
      t: interp, esc: (x) => String(x), safeSetHTML: () => {}, showToast: () => {}, dbg: () => {},
      fingerprint: fastFingerprint,
      encryptFor: async (text) => 'enc:' + text,
      decryptFrom: async (payload) => (payload.startsWith('enc:') ? payload.slice(4) : null),
      relaySend: async (...args) => { sent.push(args); return true; },
      offerMesh: async () => {}, fanOut: () => {},
      fetchMemberCapsBatch: async (ids) => Object.fromEntries(ids.map((id) => [id, caps])),
      correctedNow: () => 2000, lastSendTs: () => sendTs, setLastSendTs: (v) => { sendTs = v; },
      appendMsg: (...args) => appended.push(args),
      signal: { aborted: false }, renderContactsThrottled: () => {},
      playSendSound: () => {}, hapticSend: () => {}, playNotif: () => {},
      displayName: (c) => c.name, shouldAlert: () => false,
      replayHas: (id) => replay.has(id), replayAdd: (id) => replay.add(id),
    };
    return { d, messages, contacts, sent, appended };
  }

  it('advertises the contact-card-v1 capability literal', () => {
    expect(CAPS_CONTACT_CARD).toBe('contact-card-v1');
  });

  it('sends an introduction as a typed isContactCard envelope and stores the card bubble', async () => {
    const { d, messages, sent } = introDeps();
    const tools = createContactCardTools(d);
    const res = await tools.sendIntroduction({ ...target });
    expect(res.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0][1].isContactCard).toBe(true);
    const stored = [...messages.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0].contactCard.breeze.identity_pub).toBe(pub);
    expect(stored[0].text).toBe('ccCardLabel:Alice');
  });

  it('refuses to send when the peer does not advertise the capability', async () => {
    const { d, messages, sent } = introDeps({ caps: [] });
    const tools = createContactCardTools(d);
    const res = await tools.sendIntroduction({ ...target });
    expect(res).toMatchObject({ ok: false, code: 'no-cap' });
    expect(sent).toHaveLength(0);
    expect(messages.size).toBe(0);
  });

  it('refuses introductions in a group conversation', async () => {
    const { d } = introDeps({ active: { id: 'g1', isGroup: true, pubB64: otherPub } });
    const tools = createContactCardTools(d);
    expect((await tools.sendIntroduction({ ...target })).ok).toBe(false);
  });

  it('receives a valid card, stores it as an offer, and drops an invalid one silently', async () => {
    const { d, messages } = introDeps();
    const tools = createContactCardTools(d);
    const card = await buildBreezeContactCard({ identityPub: pub, name: 'Alice', fingerprint: fastFingerprint });
    const wire = serializeContactCard(card);
    const ok = await tools.receiveCard({ from: peer.id, payload: 'enc:' + wire, ts: 5000 });
    expect(ok.ok).toBe(true);
    const stored = [...messages.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0].contactCard.breeze.identity_pub).toBe(pub);
    expect(stored[0].mine).toBe(false);
    const bad = await tools.receiveCard({ from: peer.id, payload: 'enc:{"format":"nope"}', ts: 6000 });
    expect(bad.ok).toBe(false);
    expect(messages.size).toBe(1);
    const replayed = await tools.receiveCard({ from: peer.id, payload: 'enc:' + wire, ts: 5000 });
    expect(replayed).toMatchObject({ ok: false, code: 'replay' });
  });

  it('renders the card bubble escaped, and nothing for a malformed record', () => {
    const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return buildBreezeContactCard({ identityPub: pub, name: '<b>Alice</b>', fingerprint: fastFingerprint }).then((card) => {
      const html = contactCardHtml(card, 'm1', interp, escHtml);
      expect(html).toContain('&lt;b&gt;Alice&lt;/b&gt;');
      expect(html).toContain('data-action="cc-add"');
      expect(html).toContain('data-msgid="m1"');
      expect(contactCardHtml({ nope: true }, 'm2', interp, escHtml)).toBe('');
      expect(contactCardHtml(null, 'm3', interp, escHtml)).toBe('');
    });
  });

  it('treats my own card introduced back to me as a no-op', async () => {
    const { d, messages } = introDeps();
    const tools = createContactCardTools(d);
    const mine = await buildBreezeContactCard({ identityPub: otherPub, name: 'Me', fingerprint: fastFingerprint });
    messages.set('m9', { msgId: 'm9', contactCard: mine });
    expect(await tools.addFromMessage('m9')).toMatchObject({ ok: false, code: 'own-card' });
  });
});

describe('index.html contact-card wiring', () => {
  it('bridges the deployed module and exposes the three slash command paths', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    expect(html).toContain('window.__breezeContactCard = { createContactCardTools, parseContactCard, validateContactCard, contactCardHtml, CAPS_CONTACT_CARD }');
    expect(html).toContain('const _contactCards =');
    expect(html).toContain("val === '/card export'");
    expect(html).toContain("val === '/card import'");
    expect(html).toContain("val === '/card export-contact'");
    expect(html).toContain('contact.kaname ?');
    expect(readFileSync(new URL('../sw.js', import.meta.url), 'utf8')).toContain('/src/app/contact-card.js');
  });
});
