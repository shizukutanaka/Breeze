// ============================================================================
// MI CONTACT CARD v1 — local import/export for the Breeze × Kaname
// compatibility format. Cards move directly between user devices; this module
// never posts them anywhere. Unknown JSON members are validated for shape and
// then preserved verbatim, so a dual breeze+kaname card survives a Breeze
// read/write round trip for a later format consumer.
// ============================================================================

import { createFingerprint } from '../crypto/fingerprint.js';

export const CONTACT_CARD_FORMAT = 'mi-contact-card';
export const CONTACT_CARD_VERSION = 1;
export const CONTACT_CARD_MAX_BYTES = 64 * 1024;

const fingerprint = createFingerprint();
const encoder = new TextEncoder();
const safetyCache = new Map();

const fail = (code, field = '') => ({ ok: false, code, field });
const isObj = value => !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cs}]/u.test(value);

function scanJson(value, depth = 0, path = '$') {
  if (depth > 12) return path;
  if (value === null || typeof value === 'boolean') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : path;
  if (typeof value === 'string') return value.length <= 2048 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ? null : path;
  if (Array.isArray(value)) {
    if (value.length > 64) return path;
    for (let i = 0; i < value.length; i++) {
      const bad = scanJson(value[i], depth + 1, path + '[' + i + ']');
      if (bad) return bad;
    }
    return null;
  }
  if (isObj(value)) {
    const keys = Object.keys(value);
    if (keys.length > 64) return path;
    for (const key of keys) {
      if (key.length > 64 || ['__proto__', 'constructor', 'prototype'].includes(key)) return path + '.' + key;
      const bad = scanJson(value[key], depth + 1, path + '.' + key);
      if (bad) return bad;
    }
    return null;
  }
  return path;
}

function b64Bytes(value) {
  if (typeof value !== 'string' || value.length > 256 || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  try {
    const bin = atob(value);
    if (btoa(bin) !== value) return null;
    return Uint8Array.from(bin, ch => ch.charCodeAt(0));
  } catch { return null; }
}

function validCreated(value) {
  return typeof value === 'string' && value.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
}

function validEmail(value) {
  return cleanText(value, 254) && /^[^\s@]{1,64}@[^\s@]{1,253}$/.test(value);
}

function validSection(card, section) {
  const value = card[section];
  if (value === undefined) return null;
  if (!isObj(value)) return section;
  const pub = b64Bytes(value.identity_pub);
  const lengths = section === 'breeze' ? [32, 65] : null;
  if (!pub || pub.length < 16 || pub.length > 128 || (lengths && !lengths.includes(pub.length))) return section + '.identity_pub';
  if (!cleanText(value.safety_number, 128)) return section + '.safety_number';
  if (section === 'kaname' && !validEmail(value.email)) return 'kaname.email';
  return null;
}

export function validateContactCard(card) {
  if (!isObj(card)) return fail('not-object');
  const badPath = scanJson(card);
  if (badPath) return fail('invalid-field', badPath);
  if (card.format !== CONTACT_CARD_FORMAT) return fail('format', 'format');
  if (card.version !== CONTACT_CARD_VERSION) return fail('version', 'version');
  if (!validCreated(card.created)) return fail('invalid-field', 'created');
  if (card.name !== undefined && !cleanText(card.name, 128)) return fail('invalid-field', 'name');
  for (const section of ['breeze', 'kaname']) {
    const bad = validSection(card, section);
    if (bad) return fail('invalid-field', bad);
  }
  if (!isObj(card.breeze) && !isObj(card.kaname)) return fail('missing-sections');
  return { ok: true, card };
}

export async function breezeCardSafetyNumber(identityPub, fp = fingerprint) {
  const cacheKey = (fp.iterations || 0) + ':' + (fp.version || 0) + ':' + identityPub;
  if (!safetyCache.has(cacheKey)) {
    const digits = await fp.fingerprintFor(identityPub, identityPub.slice(0, 12));
    if (safetyCache.size >= 256) safetyCache.clear();
    safetyCache.set(cacheKey, digits.match(/.{5}/g).join(' '));
  }
  return safetyCache.get(cacheKey);
}

export async function parseContactCard(text, { fingerprint: fp = fingerprint } = {}) {
  if (typeof text !== 'string' || !text.trim()) return fail('invalid-json');
  if (encoder.encode(text).length > CONTACT_CARD_MAX_BYTES) return fail('too-large');
  let card;
  try { card = JSON.parse(text); } catch { return fail('invalid-json'); }
  const valid = validateContactCard(card);
  if (!valid.ok) return valid;
  if (isObj(card.breeze) && card.breeze.safety_number !== await breezeCardSafetyNumber(card.breeze.identity_pub, fp)) return fail('safety-mismatch', 'breeze.safety_number');
  return { ok: true, card };
}

export function serializeContactCard(card) {
  const valid = validateContactCard(card);
  if (!valid.ok) {
    const err = new Error('invalid contact card: ' + valid.code + (valid.field ? ' ' + valid.field : ''));
    err.code = valid.code; err.field = valid.field;
    throw err;
  }
  const out = JSON.stringify(card);
  if (encoder.encode(out).length > CONTACT_CARD_MAX_BYTES) {
    const err = new Error('invalid contact card: too-large');
    err.code = 'too-large';
    throw err;
  }
  return out;
}

export async function buildBreezeContactCard({ identityPub, name = '', created = '', fingerprint: fp = fingerprint }) {
  const pub = b64Bytes(identityPub);
  if (!pub || ![32, 65].includes(pub.length)) throw new Error('Breeze identity public key unavailable');
  const card = {
    format: CONTACT_CARD_FORMAT,
    version: CONTACT_CARD_VERSION,
    ...(cleanText(name, 128) ? { name } : {}),
    breeze: {
      identity_pub: identityPub,
      safety_number: await breezeCardSafetyNumber(identityPub, fp),
    },
    created: created || new Date().toISOString(),
  };
  const valid = validateContactCard(card);
  if (!valid.ok) throw new Error('Breeze contact card construction failed');
  return card;
}

export function contactCardErrorKey(err) {
  if (!err) return ['ccInvalidField', 'card'];
  if (err.code === 'invalid-json') return ['ccInvalidJson'];
  if (err.code === 'too-large') return ['ccTooLarge'];
  if (err.code === 'version') return ['ccUnsupportedVersion'];
  if (err.code === 'missing-sections') return ['ccNoSections'];
  if (err.code === 'safety-mismatch') return ['ccSafetyMismatch'];
  if (err.code === 'no-breeze') return ['ccNoBreeze'];
  if (err.code === 'key-conflict') return ['ccKeyConflict'];
  return ['ccInvalidField', err.field || 'card'];
}

export function createContactCardTools(D) {
  const clone = value => JSON.parse(JSON.stringify(value));
  const tellError = err => {
    const [key, arg] = contactCardErrorKey(err);
    D.showToast(arg === undefined ? D.t(key) : D.t(key, arg), 'error');
  };
  const fileBlob = card => new Blob([serializeContactCard(card)], { type: 'application/json' });

  async function exportMine() {
    try {
      const card = await buildBreezeContactCard({ identityPub: D.identityPub(), name: D.myName() || '', fingerprint: D.fingerprint });
      D.downloadBlob(fileBlob(card), 'breeze-contact-card.contact.json');
      D.showToast(D.t('ccExported'), 'success');
      return { ok: true, card };
    } catch (e) { D.dbg(e, 'contact-card-export'); tellError({ code: 'invalid-field', field: 'breeze.identity_pub' }); return fail('invalid-field', 'breeze.identity_pub'); }
  }

  function exportStored(contact = D.activeContact?.()) {
    try {
      if (!contact?.contactCard) { D.showToast(D.t('ccNoStored'), 'error'); return fail('no-stored-card'); }
      const id = String(contact.id || 'contact').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'contact';
      D.downloadBlob(fileBlob(contact.contactCard), 'breeze-contact-' + id + '.contact.json');
      D.showToast(D.t('ccExported'), 'success');
      return { ok: true, card: contact.contactCard };
    } catch (e) { D.dbg(e, 'contact-card-reexport'); tellError({ code: 'invalid-field', field: 'contactCard' }); return fail('invalid-field', 'contactCard'); }
  }

  async function importCardText(text) {
    const parsed = await parseContactCard(text, { fingerprint: D.fingerprint });
    if (!parsed.ok) { tellError(parsed); return parsed; }
    const card = parsed.card;
    if (!isObj(card.breeze)) {
      const err = fail('no-breeze', 'breeze');
      tellError(err);
      return err;
    }
    const pub = card.breeze.identity_pub;
    const id = pub.slice(0, 12);
    try {
      const before = await D.dbGet('contacts', id);
      if (before && before.pubB64 !== pub) {
        const err = fail('key-conflict', 'breeze.identity_pub');
        tellError(err);
        return err;
      }
      if (!before) await D.addContact(pub, card.name || D.t('newContact'));
      const stored = await D.dbGet('contacts', id);
      if (!stored || stored.pubB64 !== pub) {
        const err = fail('key-conflict', 'breeze.identity_pub');
        tellError(err);
        return err;
      }
      const next = { ...stored, contactCard: clone(card), contactCardAt: Date.now() };
      if (card.kaname) next.kaname = clone(card.kaname);
      else delete next.kaname;
      if (await D.dbPut('contacts', next) !== true) throw new Error('contact card persistence failed');
      await D.renderContacts?.();
      D.auditLog?.('contact', 'Contact card imported: ' + id);
      D.showToast(D.t('ccImported'), 'success');
      return { ok: true, card, contact: next };
    } catch (e) {
      D.dbg(e, 'contact-card-import');
      const err = fail('invalid-field', 'contactCard');
      tellError(err);
      return err;
    }
  }

  async function importCardFile(file) {
    if (!file) return fail('invalid-json');
    if (file.size > CONTACT_CARD_MAX_BYTES) {
      const err = fail('too-large');
      tellError(err);
      return err;
    }
    try { return await importCardText(await file.text()); }
    catch (e) { D.dbg(e, 'contact-card-read'); const err = fail('invalid-json'); tellError(err); return err; }
  }

  function pickImportFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.contact.json';
    input.onchange = async ev => { if (ev.target.files[0]) await importCardFile(ev.target.files[0]); };
    input.click();
  }

  function showPanel() {
    const overlay = document.createElement('div');
    overlay.className = 'overlay overlay-dark';
    const active = D.activeContact?.();
    const hasStored = !!active?.contactCard;
    D.safeSetHTML(overlay, `<div class="modal"><div class="modal-title">${D.esc(D.t('ccTitle'))}</div><div class="i-desc12">${D.esc(D.t('ccIntro'))}</div><div class="i-flex-c"><button class="btn btn-g btn-sm" type="button" data-act="mine">${D.esc(D.t('ccExportMine'))}</button><button class="btn btn-o btn-sm" type="button" data-act="import">${D.esc(D.t('ccImport'))}</button><button class="btn btn-o btn-sm" type="button" data-act="stored" ${hasStored ? '' : 'disabled'}>${D.esc(D.t('ccExportStored'))}</button><button class="btn btn-o btn-sm" type="button" data-act="close">${D.esc(D.t('close'))}</button></div></div>`);
    const close = () => overlay.remove();
    overlay.onclick = ev => { if (ev.target === overlay) close(); };
    overlay.querySelector('[data-act="mine"]').onclick = async () => { await exportMine(); close(); };
    overlay.querySelector('[data-act="import"]').onclick = () => { close(); pickImportFile(); };
    overlay.querySelector('[data-act="stored"]').onclick = () => { exportStored(active); close(); };
    overlay.querySelector('[data-act="close"]').onclick = close;
    document.body.appendChild(overlay);
  }

  return { exportMine, exportStored, importCardText, importCardFile, pickImportFile, showPanel };
}
