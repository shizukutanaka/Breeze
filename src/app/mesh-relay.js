// ============================================================================
// MESH PEER RELAY — ANTENNA_PLAN stage 1 (consent + optional persistence),
// stage 2 (typed payloads: safety / location / sticker envelopes ride the
// mesh with their routing flags — see RELAY_FLAG_KEYS below), stage 3
// (§8.3 settlements, 2026-12-10: a cross-target total cap — §4.3 — enforced
// here; the settings screen shows the live held count via total()).
//
// The relay is only an overlay: mailbox deposit + the sender's outbox remain
// the delivery guarantee. This factory owns the small store-and-forward queue
// a contact asks this device to hold for one of ITS offline contacts.
//
// Consent is read through live getters, never copied:
//   enabled()         — false: accept nothing new and deliver nothing, but
//                       retain what is already held (the plan's data-preserving
//                       disable semantics);
//   persistEnabled()  — false: memory-only; true: mirror the queue through the
//                       injected async storage adapter (IndexedDB in the app).
//
// Storage is deliberately ciphertext-only. A persisted entry needs `from` in
// addition to the wire's payload/target/ts because the current peer-relay
// wire carries no sender field: the holder learns the sender only from the
// DataChannel contact that delivered the request, and a restart erases that
// association. Without it the envelope cannot be attributed or decrypted by
// the recipient at all. No plaintext, names, or contact metadata is stored.
// Group-authored envelopes keep their extra authentication fields in memory
// (preserving the existing relay behaviour) but are not persisted in v1:
// those fields are authentication metadata, not ciphertext, and the deployed
// sender does not currently emit group peer-relay requests.
// ============================================================================

const DEFAULT_MAX_PER_TARGET = 20;
const DEFAULT_MAX_PAYLOAD_CHARS = 65536;
// §4.3 total cap (settled 2026-12-10, ANTENNA_PLAN §8.3 #3): the per-target
// cap alone lets the held total grow without bound for a user with many
// contacts (20 × contacts × up to 64 KiB each, mirrored into IndexedDB when
// persistence is on). The total cap is 10 targets' worth of the per-target
// cap — far above ordinary use (a few offline contacts), so it only ever
// stops abnormal concentration. Overflow drops the globally oldest
// envelopes first: the same "newest wins" rule the per-target prune
// applies, extended across targets. Dropping is safe by design — the
// mailbox deposit + sender outbox remain the delivery guarantee (§0-1).
const DEFAULT_MAX_TOTAL = 200;

// Stage 2: typed payloads (safety / location / sticker) ride the mesh too.
// Contact-card introductions (2026-12-13) ride the same way. The only part
// of a typed envelope that travels OUTSIDE the ciphertext is its routing
// flag set — the same flags the mailbox deposit already exposes to the
// relay server — so the holder learns the envelope's KIND, never its
// content. The list is a strict allowlist: an unknown or malformed flag is
// stripped, never forwarded, so a holder (or a buggy sender) cannot reroute
// an envelope into a receive branch the sender never chose.
export const RELAY_FLAG_KEYS = ['isSafety', 'isLocation', 'isSticker', 'isContactCard'];

export function sanitizeRelayFlags(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return {};
  const out = {};
  for (const k of RELAY_FLAG_KEYS) if (f[k] === true) out[k] = true;
  return out;
}

function validFlags(f) {
  if (f === undefined) return true;
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  const keys = Object.keys(f);
  return keys.length > 0 && keys.every(k => RELAY_FLAG_KEYS.includes(k) && f[k] === true);
}

function validTargetId(targetId) {
  return typeof targetId === 'string' && targetId.length > 0 && targetId.length <= 64
    && targetId !== '__proto__' && targetId !== 'constructor' && targetId !== 'prototype';
}

function validTs(ts) {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0;
}

function validStoredEntry(e, maxPayloadChars) {
  return e && typeof e === 'object'
    && typeof e.payload === 'string' && e.payload.length > 0 && e.payload.length <= maxPayloadChars
    && validTs(e.ts)
    && (e.sentAt === undefined || (Number.isSafeInteger(e.sentAt) && e.sentAt > 0))
    && typeof e.from === 'string' && e.from.length > 0 && e.from.length <= 64
    && validFlags(e.flags);
}

export function createMeshRelay(D = {}) {
  const now = typeof D.now === 'function' ? D.now : () => Date.now();
  const ttlMs = (typeof D.ttlMs === 'number' && D.ttlMs > 0) ? D.ttlMs : 60 * 60 * 1000;
  const maxPerTarget = (typeof D.maxPerTarget === 'number' && D.maxPerTarget > 0) ? Math.floor(D.maxPerTarget) : DEFAULT_MAX_PER_TARGET;
  const maxTotal = (typeof D.maxTotal === 'number' && D.maxTotal > 0) ? Math.floor(D.maxTotal) : DEFAULT_MAX_TOTAL;
  const maxPayloadChars = (typeof D.maxPayloadChars === 'number' && D.maxPayloadChars > 0) ? Math.floor(D.maxPayloadChars) : DEFAULT_MAX_PAYLOAD_CHARS;
  const enabled = typeof D.enabled === 'function' ? D.enabled : () => true;
  const persistEnabled = typeof D.persistEnabled === 'function' ? D.persistEnabled : () => false;
  const loadStored = typeof D.load === 'function' ? D.load : async () => null;
  const saveStored = typeof D.save === 'function' ? D.save : async () => false;
  const clearStored = typeof D.clear === 'function' ? D.clear : async () => false;
  const groupFields = typeof D.groupFields === 'function' ? D.groupFields : () => ({});
  const dbg = typeof D.dbg === 'function' ? D.dbg : () => {};

  const queues = new Map(); // targetId -> [{ payload, ts, from, ...memoryOnlyGroupFields }]
  let writeChain = Promise.resolve();
  let expiryTimer;

  // Count distinct contacts across the life of the message, including
  // silent older clients. A missing copy gets first chance at the same holder.
  function candidates(peers, recipient, offers = []) {
    const target = peers[recipient];
    if (target?.connected && target.dc?.readyState === 'open') return [];
    const available = Object.entries(peers).filter(([pub, peer]) =>
      pub !== recipient && peer.connected && !peer.pairingPending && !peer.relayPaused && peer.dc?.readyState === 'open');
    const restore = available.filter(([pub]) => offers.some(o => o.pub === pub && o.restore));
    if (!restore.length && offers.some(o => o.held)) return [];
    return (restore.length ? restore : available).filter(([pub]) => {
      const previous = offers.find(o => o.pub === pub);
      return previous ? previous.held === false : offers.length < 3;
    });
  }

  function sendRequest(pub, peer, contact, payload, ts, flags) {
    const { id: targetId, offers } = contact;
    const index = offers?.findIndex(o => o.pub === pub);
    if (offers && index < 0 && offers.length >= 3) return false;
    const request = { type: 'peer_relay_request', targetId, payload, ts };
    if (offers?.[index]?.restore) request.restoreAge = contact.restoreAge;
    if (flags) request.flags = flags;
    if (offers) request.report = true;
    peer.dc.send(JSON.stringify(request));
    if (offers && index < 0) offers.push({ pub });
    else if (offers) delete offers[index].held;
    return true;
  }

  // This response describes pickup only. It is never a recipient ACK.
  // A paused holder contacts only peers that actually asked it to hold.
  function reportPickup(peer, request, result) {
    if (request.report !== true || !Number.isSafeInteger(request.ts) || !validTargetId(request.targetId)) return;
    if (!result.held && result.reason !== 'consent') return;
    peer.refusedPickup = !result.held;
    try {
      peer.dc.send(JSON.stringify({ type: 'peer_relay_result', targetId: request.targetId, ts: request.ts, held: result.held }));
    } catch (e) { dbg(e, 'mesh-relay-result'); }
  }

  function checkPickup(contact, peer, request) {
    const { targetId, ts } = request;
    if (!validTargetId(targetId) || !Number.isSafeInteger(ts) || ts <= 0) return;
    const held = prune(queues.get(targetId)).some(e => !e.groupId && e.from === contact.id && e.sentAt === ts);
    const paused = !enabled();
    if (!held && paused) peer.refusedPickup = true;
    try {
      peer.dc.send(JSON.stringify({ type: 'peer_relay_result', targetId, ts, check: true, held, paused }));
    } catch (e) { dbg(e, 'mesh-relay-check'); }
  }

  // Only one wakeup per batch. A tab resuming after sleep prunes by the
  // current time before reporting the count or forwarding anything.
  function changed(persist = true) {
    clearTimeout(expiryTimer);
    let nextExpiry = Infinity;
    let count = 0;
    for (const [targetId, entries] of queues) {
      const live = remember(targetId, entries);
      count += live.length;
      for (const entry of live) nextExpiry = Math.min(nextExpiry, entry.ts + ttlMs);
    }
    if (count) expiryTimer = setTimeout(changed, Math.max(0, Math.min(ttlMs, nextExpiry - now())));
    if (persist) schedulePersist();
    D.onCount?.(count);
  }

  function prune(entries, at = now()) {
    return (Array.isArray(entries) ? entries : [])
      .filter(e => e && validTs(e.ts) && at - e.ts < ttlMs)
      .slice(-maxPerTarget);
  }

  function serializeEntry(e) {
    if (!e || e.groupId) return null; // group auth metadata is memory-only in v1
    const out = { payload: e.payload, ts: e.ts, from: e.from };
    if (e.sentAt !== undefined) out.sentAt = e.sentAt;
    const flags = sanitizeRelayFlags(e.flags);
    if (Object.keys(flags).length) out.flags = flags;
    return validStoredEntry(out, maxPayloadChars) ? out : null;
  }

  function snapshot() {
    const targets = {};
    for (const [targetId, entries] of queues) {
      if (!validTargetId(targetId)) continue;
      const kept = prune(entries).map(serializeEntry).filter(Boolean);
      if (kept.length) targets[targetId] = kept;
    }
    return { v: 1, targets };
  }

  function schedulePersist() {
    if (!persistEnabled()) return writeChain;
    const snap = snapshot();
    writeChain = writeChain.then(async () => {
      if (persistEnabled()) await saveStored(snap);
    }).catch(e => dbg(e, 'mesh-relay-persist'));
    return writeChain;
  }

  function remember(targetId, entries) {
    const kept = prune(entries);
    if (kept.length) queues.set(targetId, kept);
    else queues.delete(targetId);
    return kept;
  }

  // Enforce the cross-target total cap (§4.3): drop the globally oldest
  // live envelopes until the held total fits. Returns how many were dropped.
  function trimTotal() {
    const pruned = new Map();
    let total = 0;
    for (const [targetId, entries] of queues) {
      const kept = prune(entries);
      pruned.set(targetId, kept);
      total += kept.length;
    }
    let excess = total - maxTotal;
    if (excess <= 0) return 0;
    const all = [];
    for (const [targetId, entries] of pruned) for (const e of entries) all.push(e);
    all.sort((a, b) => a.ts - b.ts);
    const drop = new Set(all.slice(0, excess));
    let removed = 0;
    for (const [targetId, entries] of pruned) {
      const kept = entries.filter(e => !drop.has(e));
      removed += entries.length - kept.length;
      if (kept.length) queues.set(targetId, kept);
      else queues.delete(targetId);
    }
    return removed;
  }

  function accept(contact, data) {
    if (!enabled()) return { held: false, reason: 'consent' };
    let req;
    try { req = JSON.parse(data); } catch (e) { dbg(e, 'mesh-relay-parse'); return { held: false, reason: 'malformed' }; }
    if (!req || req.type !== 'peer_relay_request') return { held: false, reason: 'type' };
    const targetId = req.targetId;
    if (!validTargetId(targetId)) return { held: false, reason: 'target' };
    if (typeof req.payload !== 'string' || !req.payload || req.payload.length > maxPayloadChars) return { held: false, reason: 'payload' };

    // ts has always been the local retention clock for direct messages.
    // Keep the sender's timestamp separately for the recipient's message
    // ID and authenticated expiry. Old snapshots only have ts.
    if (req.ts !== undefined && (!Number.isSafeInteger(req.ts) || req.ts <= 0)) return { held: false, reason: 'ts' };
    // Count time already spent in transit against a restored copy,
    // even when the two devices' wall clocks disagree.
    const age = req.restoreAge ?? 0;
    if (!Number.isSafeInteger(age) || age < 0 || age >= ttlMs) return { held: false, reason: 'expired' };
    const ts = req.groupId ? Math.min(req.ts, now()) : now() - age;
    if (!validTs(ts)) return { held: false, reason: 'ts' };
    const from = req.groupId ? req.from : contact?.id;
    if (typeof from !== 'string' || !from || from.length > 64) return { held: false, reason: 'from' };
    const flags = sanitizeRelayFlags(req.flags);
    const entry = { payload: req.payload, ts, from, ...groupFields(req), ...(Object.keys(flags).length ? { flags } : {}) };
    if (req.ts !== undefined) entry.sentAt = req.ts;
    const existing = prune(queues.get(targetId));
    if (!req.groupId && existing.some(e => e.from === from && e.payload === entry.payload)) {
      return { held: true, reason: 'duplicate', targetId, count: existing.length };
    }
    const held = remember(targetId, [...existing, entry]);
    const inPerTarget = held.includes(entry);
    if (inPerTarget) trimTotal();
    const still = inPerTarget && (queues.get(targetId) || []).includes(entry);
    changed();
    return { held: still, reason: still ? 'held' : (inPerTarget ? 'capacity' : 'expired'), targetId, count: (queues.get(targetId) || []).length };
  }

  // A synchronous DataChannel send can throw partway through a batch.
  // Keep the unsent suffix with its original deadlines for reconnection.
  function drain(targetId, send) {
    if (!enabled() || !validTargetId(targetId) || !queues.has(targetId)) return [];
    const held = prune(queues.get(targetId));
    let sent = 0;
    try {
      for (const entry of held) {
        send?.(entry);
        sent++;
      }
    } catch (e) { dbg(e, 'mesh-relay-send'); }
    remember(targetId, held.slice(sent));
    changed();
    return held.slice(0, sent);
  }

  function dropTarget(targetId) {
    const existed = queues.delete(targetId);
    if (existed) changed();
    return existed;
  }

  async function load() {
    if (!persistEnabled()) return 0;
    let stored = null;
    try { stored = await loadStored(); } catch (e) { dbg(e, 'mesh-relay-load'); return 0; }
    if (!stored || stored.v !== 1 || !stored.targets || typeof stored.targets !== 'object') return 0;
    let loaded = 0, dirty = false;
    for (const [targetId, entries] of Object.entries(stored.targets)) {
      if (!validTargetId(targetId) || !Array.isArray(entries)) { dirty = true; continue; }
      const valid = entries.filter(e => validStoredEntry(e, maxPayloadChars));
      if (valid.length !== entries.length) dirty = true;
      const merged = [...(queues.get(targetId) || [])];
      for (const e of valid) {
        if (!merged.some(x => x.payload === e.payload && x.ts === e.ts && x.from === e.from)) merged.push({ ...e });
      }
      const before = merged.length;
      const kept = remember(targetId, merged);
      if (kept.length !== before) dirty = true;
      loaded += kept.length;
    }
    if (trimTotal() > 0) { dirty = true; loaded = totalCount(); }
    if (dirty || loaded) changed(dirty);
    return loaded;
  }

  async function policyChanged() {
    if (enabled()) {
      for (const targetId of queues.keys()) D.forward?.(targetId);
      for (const peer of Object.values(D.peers?.() || {})) {
        if (!peer.refusedPickup || !peer.connected || peer.pairingPending || peer.dc?.readyState !== 'open') continue;
        try {
          peer.dc.send(JSON.stringify({ type: 'peer_relay_ready' }));
          peer.refusedPickup = false;
        } catch (e) { dbg(e, 'mesh-relay-ready'); }
      }
    }
    if (persistEnabled()) {
      await schedulePersist();
      return;
    }
    // Turning persistence off is itself the user's explicit deletion choice for
    // the on-disk overlay copy. Memory-held envelopes stay deliverable; the
    // separate consent toggle is the one that must never delete silently.
    writeChain = writeChain.then(() => clearStored()).catch(e => dbg(e, 'mesh-relay-clear'));
    await writeChain;
  }

  function totalCount() { let n = 0; for (const entries of queues.values()) n += prune(entries).length; return n; }

  return {
    accept, drain, dropTarget, load, policyChanged, candidates, sendRequest, reportPickup, checkPickup,
    resetMemory() { clearTimeout(expiryTimer); queues.clear(); },
    async flush() { await writeChain; },
    count(targetId) { return prune(queues.get(targetId) || []).length; },
    total: totalCount,
    get maxPerTarget() { return maxPerTarget; },
    get maxTotal() { return maxTotal; },
    get maxPayloadChars() { return maxPayloadChars; },
    get ttlMs() { return ttlMs; },
  };
}
