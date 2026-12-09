// Safety Check-in broadcast — one tap tells EVERY contact "I'm safe"
// or "I need help". The hook for disaster-time adoption: it rides the
// exact transports every other typed payload already uses (mailbox
// deposit via relaySend, multi-device fan-out via _fanOut), so it keeps
// working when infrastructure is degraded — own server, mesh-held
// mailboxes and the on-device room all carry it unchanged.
//
// Privacy invariants (hard): the wire payload carries ONLY a kind —
// there is no location field in v1 at all, nothing is attached by
// default or otherwise. No official server, no analytics, the sender's
// device is the only place a copy lives before end-to-end encryption.
//
// Abuse control: a broadcast is an amplification vector by design, so
// it is fenced twice — the app-wide token bucket (injected as
// D.rateLimit, consumed once per broadcast ACTION, not per recipient)
// and a dedicated cooldown: the same kind cannot repeat for 5 minutes,
// and no broadcast of any kind within 60 seconds of the previous one.
// The recipient set is capped by construction at the sender's own
// contact count; there is no way to address non-contacts.
//
// FAIL-CLOSED (P-13): parseSafetyPayload accepts exactly one shape.
// Anything else — wrong type, wrong version, unknown kind, non-JSON —
// returns null and the caller renders NOTHING: a malformed safety
// message never becomes a banner, a marker, or a fallback bubble.

export const CAPS_SAFETY = 'safety-v1';

// A received status stays "current" on the contact for 24h.
export const SAFETY_TTL_MS = 24 * 60 * 60 * 1000;
// Anti-spam fences for the broadcast action itself.
export const SAFETY_COOLDOWN_SAME_MS = 5 * 60 * 1000;
export const SAFETY_COOLDOWN_ANY_MS = 60 * 1000;

const KINDS = new Set(['safe', 'help']);

// --- Pure helpers ---------------------------------------------------------

export function sanitizeSafetyKind(kind) {
  return KINDS.has(kind) ? kind : null;
}

// Wire payload: {type:'safety', v:1, kind}. Deliberately NO other
// fields — v1 has no location, no free text, nothing to leak.
export function buildSafetyPayload(kind) {
  const k = sanitizeSafetyKind(kind);
  if (!k) return null;
  return JSON.stringify({ type: 'safety', v: 1, kind: k });
}

// Strict reader for the wire payload. Returns {kind} or null. Unknown
// extra fields are ignored (forward compatibility) but the three known
// fields must be exactly right; a payload smuggling coordinates in an
// extra field still yields only {kind} — coordinates are never read.
export function parseSafetyPayload(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 512) return null;
  let p;
  try { p = JSON.parse(text); } catch { return null; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  if (p.type !== 'safety' || p.v !== 1) return null;
  const kind = sanitizeSafetyKind(p.kind);
  if (!kind) return null;
  return { kind };
}

// Validate a stored contact.safety record (it crosses a storage
// boundary, so it is re-checked on every read — P-13). `ts` is the
// sender's claimed time (display), `at` the local receipt time (TTL).
// Records written before `at` existed fall back to `ts` for both.
export function sanitizeSafetyStatus(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const kind = sanitizeSafetyKind(o.kind);
  if (!kind) return null;
  const ts = Number(o.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const atRaw = Number(o.at);
  const at = Number.isFinite(atRaw) && atRaw > 0 ? atRaw : ts;
  return { kind, ts, at };
}

// Is a stored status still current at `now`? TTL runs from receipt
// time so a sender clock set far in the future cannot pin a marker
// forever.
export function safetyStatusActive(status, now, ttlMs = SAFETY_TTL_MS) {
  const s = sanitizeSafetyStatus(status);
  if (!s || !Number.isFinite(now)) return false;
  return now - s.at < ttlMs && s.at <= now + 60 * 1000;
}

// The broadcast audience: 1:1 contacts only. Groups are excluded (a
// group already reaches its members through normal messaging, and a
// safety fan-out per group would multiply deposits), blocked contacts
// are excluded, and an offline-pairing contact that never completed
// pairing has no usable key. The sender is never their own recipient.
export function planSafetyRecipients(contacts, myId) {
  if (!Array.isArray(contacts)) return [];
  const out = [];
  for (const c of contacts) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.id !== 'string' || !c.id || c.id === myId) continue;
    if (c.isGroup || c.blocked) continue;
    if (typeof c.pubB64 !== 'string' || !c.pubB64) continue;
    if (c.offlinePairing && c.offlinePairing.state !== 'paired') continue;
    out.push(c);
  }
  return out;
}

// Cooldown state machine (pure; the engine persists `state()` via
// deps so a reload cannot reset the fence). check() answers whether a
// broadcast of `kind` may start at `now`, and if not, how long to wait.
export function createSafetyCooldown(initial) {
  let last = null;
  if (initial && typeof initial === 'object') {
    const kind = sanitizeSafetyKind(initial.kind);
    const ts = Number(initial.ts);
    if (kind && Number.isFinite(ts) && ts > 0) last = { kind, ts };
  }
  function check(kind, now) {
    const k = sanitizeSafetyKind(kind);
    if (!k) return { ok: false, reason: 'kind', retryAfterMs: 0 };
    if (!last || !Number.isFinite(now)) return { ok: true };
    const elapsed = now - last.ts;
    if (last.kind === k && elapsed < SAFETY_COOLDOWN_SAME_MS) {
      return { ok: false, reason: 'cooldown', retryAfterMs: SAFETY_COOLDOWN_SAME_MS - elapsed };
    }
    if (elapsed < SAFETY_COOLDOWN_ANY_MS) {
      return { ok: false, reason: 'cooldown', retryAfterMs: SAFETY_COOLDOWN_ANY_MS - elapsed };
    }
    return { ok: true };
  }
  function record(kind, now) {
    const k = sanitizeSafetyKind(kind);
    if (k && Number.isFinite(now) && now > 0) last = { kind: k, ts: now };
  }
  return { check, record, state: () => (last ? { ...last } : null) };
}

// --- Engine ---------------------------------------------------------------
// Deps mirror the location engine's: everything host-specific is
// injected, so the whole flow is testable without a DOM or a network.
export function createSafetyCheckin(D) {
  const cooldown = createSafetyCooldown(D.getCooldown ? D.getCooldown() : null);
  const seen = new Set(); // msgIds applied this session (durable dedup is the DB check)

  const labelFor = (kind) => D.t(kind === 'help' ? 'checkinHelp' : 'checkinSafe');
  // Degraded form for peers without the safety-v1 capability: a plain
  // text message (same policy as location's one-shot degrade). It is
  // honest — the peer sees the words, just not the banner.
  const fallbackTextFor = (kind) => D.t(kind === 'help' ? 'checkinFallbackHelp' : 'checkinFallbackSafe');

  // One recipient, one deposit + fan-out — the location wire pattern.
  async function sendTo(contact, wire, ts, structured, kind) {
    const enc = await D.encryptFor(wire, contact.pubB64);
    if (!enc) return false;
    const flags = structured ? { isSafety: true } : {};
    await D.relaySend(contact.id, {
      to: contact.id, from: D.myId(), fromPub: D.myPubB64(), fromName: D.myName(),
      payload: enc, ts, ...flags,
    }, contact.pubB64, undefined, false);
    // Mesh stage 2: the same ciphertext is also offered to the peer mesh
    // (the deposit above stays the guarantee). Structured sends carry
    // their routing flag; the degraded text form rides as a plain
    // envelope, exactly like a typed-in message. Best-effort by design:
    // a mesh failure must never fail the broadcast.
    if (D.offerMesh) {
      try { await D.offerMesh(contact, enc, ts, flags); }
      catch (e) { D.dbg(e, 'safety-mesh-offer'); }
    }
    await D.fanOut(contact, wire, ts, flags, {
      ...flags, sfFor: contact.id, sfPub: contact.pubB64, sfName: contact.name,
    });
    const text = structured ? labelFor(kind) : wire;
    const rec = { msgId: D.myId() + ':' + ts, contactId: contact.id, text, mine: true, ts };
    if (structured) rec.safety = { kind };
    await D.dbPut('messages', rec);
    const stored = await D.dbGet('contacts', contact.id).catch(() => null);
    const target = stored || contact;
    target.lastMsg = text; target.lastMsgAt = ts;
    await D.dbPut('contacts', target);
    if (D.activeId() === contact.id) {
      D.appendMsg(text, true, ts, null, null, structured ? { msgId: rec.msgId, safety: { kind } } : { msgId: rec.msgId });
    }
    return true;
  }

  // Broadcast `kind` to every eligible contact. Never throws: the
  // result object says what happened so the UI can toast precisely.
  async function broadcast(rawKind) {
    const kind = sanitizeSafetyKind(rawKind);
    if (!kind) return { ok: false, reason: 'kind', sent: 0, fellBack: 0, total: 0 };
    const gate = cooldown.check(kind, D.now());
    if (!gate.ok) return { ok: false, reason: 'cooldown', retryAfterMs: gate.retryAfterMs, sent: 0, fellBack: 0, total: 0 };
    if (D.rateLimit && !D.rateLimit()) return { ok: false, reason: 'rate', sent: 0, fellBack: 0, total: 0 };
    let contacts = [];
    try { contacts = await D.dbGetAll('contacts'); } catch (e) { D.dbg(e, 'safety-contacts'); }
    const recipients = planSafetyRecipients(contacts, D.myId());
    if (!recipients.length) return { ok: false, reason: 'no-contacts', sent: 0, fellBack: 0, total: 0 };
    let caps = {};
    try { caps = (await D.fetchMemberCapsBatch(recipients.map((c) => c.id))) || {}; }
    catch (e) { D.dbg(e, 'safety-caps'); caps = {}; }
    let sent = 0, fellBack = 0;
    for (const contact of recipients) {
      const hasCap = Array.isArray(caps[contact.id]) && caps[contact.id].includes(CAPS_SAFETY);
      try {
        if (hasCap) { if (await sendTo(contact, buildSafetyPayload(kind), D.nextTs(), true, kind)) sent++; }
        else if (await sendTo(contact, fallbackTextFor(kind), D.nextTs(), false, kind)) fellBack++;
      } catch (e) { D.dbg(e, 'safety-send'); }
    }
    if (sent + fellBack > 0) {
      cooldown.record(kind, D.now());
      if (D.setCooldown) { try { D.setCooldown(cooldown.state()); } catch (e) { D.dbg(e, 'safety-cooldown-save'); } }
    }
    return { ok: sent + fellBack > 0, sent, fellBack, total: recipients.length };
  }

  // Receive side: `parsed` MUST come from parseSafetyPayload (null is
  // refused here too — defence in depth). Stores the record, updates
  // the contact's current status + lastMsg/unread, renders if the
  // conversation is open. Returns false only for a refused payload;
  // a duplicate returns true (it was handled — by being ignored).
  async function applySafety(contact, parsed, ts) {
    if (!contact || !parsed || !sanitizeSafetyKind(parsed.kind)) return false;
    const msgId = contact.id + ':' + ts;
    if (seen.has(msgId)) return true;
    seen.add(msgId); // speculative, same as the sticker path: blocks a concurrent duplicate
    if (await D.dbGet('messages', msgId)) return true;
    const kind = parsed.kind;
    const text = labelFor(kind);
    await D.dbPut('messages', { msgId, contactId: contact.id, text, mine: false, ts, safety: { kind } });
    const stored = await D.dbGet('contacts', contact.id).catch(() => null);
    const target = stored || contact;
    target.lastMsg = text; target.lastMsgAt = ts;
    target.safety = { kind, ts, at: D.now() };
    const isActive = D.activeId() === contact.id;
    if (!isActive) target.unread = (target.unread || 0) + 1;
    await D.dbPut('contacts', target);
    if (isActive) D.appendMsg(text, false, ts, null, null, { msgId, safety: { kind }, senderName: contact.name });
    else if (D.shouldAlert(contact, text)) D.playNotif();
    D.renderContacts();
    return true;
  }

  // Prominent in-chat card. Kind icon + words + (for received cards)
  // the one-tap acknowledgement button. All user-visible strings go
  // through t(); the sender name is escaped by the caller's esc dep.
  function cardHtml(safety, opts = {}) {
    const s = safety && sanitizeSafetyKind(safety.kind);
    if (!s) return '';
    const icon = s === 'help' ? '🆘' : '✅';
    const label = D.t(s === 'help' ? 'checkinHelp' : 'checkinSafe');
    const name = opts.mine ? '' : ' · ' + D.esc(opts.senderName || '');
    const ack = !opts.mine && opts.msgId
      ? `<button class="btn btn-g btn-sm safety-ack" data-action="safety-ack" data-msgid="${D.esc(String(opts.msgId))}">${D.t('checkinAck')}</button>`
      : '';
    return `<div class="safety-card safety-${s}"><span class="safety-ico">${icon}</span><span class="safety-txt">${D.esc(label)}${name}</span>${ack}</div>`;
  }

  // Contact-list marker: '' unless a current (TTL-fresh) status exists.
  function markerFor(contact, now) {
    if (!contact || !safetyStatusActive(contact.safety, now)) return '';
    const s = sanitizeSafetyStatus(contact.safety);
    const icon = s.kind === 'help' ? '🆘' : '✅';
    const label = D.t(s.kind === 'help' ? 'checkinHelp' : 'checkinSafe');
    return `<span class="safety-marker safety-${s.kind}" title="${D.esc(label)}">${icon}</span>`;
  }

  return { broadcast, applySafety, cardHtml, markerFor, cooldown };
}
