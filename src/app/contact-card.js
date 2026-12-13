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
// Capability advertised in the prekey bundle: a peer without it would
// render an introduced card's ciphertext as raw text, so introductions
// are offered only to peers that advertise it (same posture as
// stickers). Must match the literal in index.html (CAPS_CONTACT_CARD).
export const CAPS_CONTACT_CARD = 'contact-card-v1';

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

// Bubble HTML for a stored introduction card (the host's render path
// calls this). Re-validates — the stored record is peer-supplied and
// the name lands in HTML — and returns '' for anything malformed; the
// add button's import re-verifies the safety number before anything
// is stored as a contact.
export function contactCardHtml(card, msgId, t, esc) {
  const v = validateContactCard(card);
  if (!v.ok || !v.card?.breeze) return '';
  const name = v.card.name || t('newContact');
  const safety = v.card.breeze.safety_number || '';
  return `<div class="poll-card"><div class="poll-q">📇 ${esc(name)}</div><div class="i-tiny-meta">${esc(t('safetyNumber'))}: ${esc(safety)}</div><button type="button" class="btn btn-g btn-sm" data-action="cc-add" data-msgid="${esc(msgId || '')}">${esc(t('ccAddBtn'))}</button></div>`;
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

  // Introduce one of my contacts to the person in the open 1:1
  // conversation (discovery brief item 3, shape 2): the introduced
  // contact's v1 card rides this conversation's E2EE channel as a typed
  // envelope (isContactCard), like a sticker. The card is the same
  // self-verifying object the file flow uses — the receiver's tap runs
  // it through importCardText, safety-number check included — and no
  // directory or server-side list is created anywhere. 1:1 only: group
  // transport has no per-member card routing, so groups are refused
  // rather than silently degraded.
  async function sendIntroduction(target) {
    const active = D.activeContact?.();
    if (!active || active.isGroup || !active.pubB64) { D.showToast(D.t('ccIntroGroup'), 'error'); return fail('no-active'); }
    if (!target?.pubB64 || target.isGroup || target.id === active.id) return fail('bad-target');
    const myId = D.myId(), myPubB64 = D.myPubB64();
    const valid = () => !D.signal?.aborted && D.myId() === myId && D.myPubB64() === myPubB64
      && D.activeContact()?.id === active.id && D.activeContact()?.pubB64 === active.pubB64 && !D.activeContact()?.blocked;
    try {
      const capsById = await D.fetchMemberCapsBatch([active.id]);
      if (!valid()) return fail('cancelled');
      if (!(capsById[active.id] || []).includes(CAPS_CONTACT_CARD)) { D.showToast(D.t('ccPeerNoCap'), 'error'); return fail('no-cap'); }
      const card = await buildBreezeContactCard({ identityPub: target.pubB64, name: D.displayName?.(target) || target.name || '', fingerprint: D.fingerprint });
      const wire = serializeContactCard(card);
      const enc = await D.encryptFor(wire, active.pubB64);
      if (!valid()) return fail('cancelled');
      if (!enc) { D.showToast(D.t('toastSendFail'), 'error'); return fail('encrypt'); }
      let ts = D.correctedNow();
      const lastTs = D.lastSendTs();
      if (ts <= lastTs) ts = lastTs + 1;
      D.setLastSendTs(ts);
      const msgId = myId + ':' + ts;
      const label = D.t('ccCardLabel', card.name || D.t('newContact'));
      await D.dbPut('messages', { msgId, contactId: active.id, text: label, mine: true, ts, contactCard: card });
      if (!valid()) return fail('cancelled');
      D.appendMsg(label, true, ts, null, null, { msgId, contactCard: card });
      await D.relaySend(active.id, { to: active.id, from: myId, fromPub: myPubB64, fromName: D.myName(), payload: enc, ts, isContactCard: true }, active.pubB64, active, false, valid);
      // The mesh overlay may carry the same ciphertext (mailbox deposit
      // above stays the guarantee). Best-effort, like stickers.
      if (D.offerMesh) {
        try { await D.offerMesh(active, enc, ts, { isContactCard: true }); }
        catch (e) { D.dbg(e, 'contact-card-mesh-offer'); }
      }
      if (!valid()) return fail('cancelled');
      D.fanOut(active, wire, ts, { isContactCard: true }, { isContactCard: true, sfFor: active.id, sfPub: active.pubB64, sfName: active.name }, valid);
      active.lastMsg = label; active.lastMsgAt = ts;
      const stored = await D.dbGet('contacts', active.id).catch(() => null);
      if (stored) { stored.lastMsg = label; stored.lastMsgAt = ts; await D.dbPut('contacts', stored); }
      D.renderContactsThrottled?.();
      D.playSendSound?.(); D.hapticSend?.();
      return { ok: true, card };
    } catch (e) { D.dbg(e, 'contact-card-introduce'); D.showToast(D.t('toastSendFail'), 'error'); return fail('send'); }
  }

  async function showIntroducePicker() {
    const active = D.activeContact?.();
    if (!active || active.isGroup || !active.pubB64) { D.showToast(D.t('ccIntroGroup'), 'error'); return fail('no-active'); }
    const all = (await D.dbGetAll('contacts').catch(() => [])) || [];
    const targets = all.filter(c => c && !c.isGroup && !c.blocked && c.pubB64 && c.id !== active.id);
    if (!targets.length) { D.showToast(D.t('ccNoContactsToIntro'), 'info'); return fail('empty'); }
    const overlay = document.createElement('div');
    overlay.className = 'overlay overlay-dark';
    const rows = targets.map(c => `<button class="btn btn-o btn-sm" type="button" data-pick="${D.esc(c.id)}">${D.esc(D.displayName?.(c) || c.name || c.id)}</button>`).join('');
    D.safeSetHTML(overlay, `<div class="modal"><div class="modal-title">${D.esc(D.t('menuIntroduce'))}</div><div class="i-desc12">${D.esc(D.t('ccPickHint', D.displayName?.(active) || active.name || ''))}</div><div class="i-flex-c">${rows}<button class="btn btn-o btn-sm" type="button" data-act="close">${D.esc(D.t('close'))}</button></div></div>`);
    const close = () => overlay.remove();
    overlay.onclick = ev => { if (ev.target === overlay) close(); };
    overlay.querySelector('[data-act="close"]').onclick = close;
    overlay.querySelectorAll('[data-pick]').forEach(btn => {
      btn.onclick = async () => { const target = targets.find(c => c.id === btn.dataset.pick); close(); if (target) await sendIntroduction(target); };
    });
    document.body.appendChild(overlay);
    return { ok: true };
  }

  // Receive side of an introduction: the host hands over an envelope
  // flagged isContactCard plus the sender's contact record. Decrypt,
  // verify (parseContactCard re-derives the safety number from the
  // key), dedupe, store. Fail-closed — an undecryptable or invalid
  // card renders as NOTHING, and the stored card is only an offer:
  // the contact is added when the user taps it (addFromMessage).
  async function receiveCard(msg) {
    const contact = await D.dbGet('contacts', msg.from).catch(() => null);
    if (!contact) return fail('unknown-sender');
    try {
      const decrypted = await D.decryptFrom(msg.payload, contact.pubB64);
      if (!decrypted) return fail('decrypt');
      const parsed = await parseContactCard(decrypted, { fingerprint: D.fingerprint });
      if (!parsed.ok || !parsed.card?.breeze) return fail('invalid-card');
      const msgId = msg.from + ':' + msg.ts;
      if (D.replayHas(msgId)) return fail('replay');
      D.replayAdd(msgId);
      if (await D.dbGet('messages', msgId)) return fail('duplicate');
      const card = parsed.card;
      const label = D.t('ccCardLabel', card.name || D.t('newContact'));
      await D.dbPut('messages', { msgId, contactId: msg.from, text: label, mine: false, ts: msg.ts, contactCard: card });
      contact.lastMsg = label; contact.lastMsgAt = msg.ts;
      if (D.activeContact()?.id !== msg.from) { contact.unread = (contact.unread || 0) + 1; if (D.shouldAlert(contact, label)) D.playNotif(); }
      await D.dbPut('contacts', contact);
      if (D.activeContact()?.id === msg.from) D.appendMsg(label, false, msg.ts, null, null, { msgId, contactCard: card });
      D.renderContactsThrottled?.();
      return { ok: true, card };
    } catch (e) { D.dbg(e, 'contact-card-recv'); return fail('recv'); }
  }

  // Self-sync copy of an introduction I sent from another device:
  // store the card shape, never the raw card JSON as a text bubble.
  // Returns false for an invalid card so the host drops the copy.
  async function receiveCardCopy(syncText, target, syncId, msg) {
    const parsed = await parseContactCard(syncText, { fingerprint: D.fingerprint });
    if (!parsed.ok || !parsed.card?.breeze) return false;
    const label = D.t('ccCardLabel', parsed.card.name || D.t('newContact'));
    await D.dbPut('messages', { msgId: syncId, contactId: target.id, text: label, mine: true, ts: msg.ts, contactCard: parsed.card, synced: true });
    target.lastMsg = label; target.lastMsgAt = msg.ts;
    await D.dbPut('contacts', target);
    if (D.activeContact()?.id === target.id) D.appendMsg(label, true, msg.ts, null, null, { msgId: syncId, contactCard: parsed.card, synced: true });
    return true;
  }

  // Tap on a rendered card bubble: run the stored card through the
  // same import path as a card file (validation + safety-number check
  // included). My own card introduced back to me is a noted no-op,
  // never a self-contact.
  async function addFromMessage(msgId) {
    const rec = await D.dbGet('messages', msgId || '');
    const card = rec?.contactCard;
    if (!card) return fail('no-card');
    if (card.breeze?.identity_pub === D.identityPub()) { D.showToast(D.t('ccOwnCard'), 'info'); return fail('own-card'); }
    return importCardText(JSON.stringify(card));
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

  return { exportMine, exportStored, importCardText, importCardFile, pickImportFile, showPanel, showIntroducePicker, sendIntroduction, receiveCard, receiveCardCopy, addFromMessage };
}
