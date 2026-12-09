// ============================================================================
// MESH PEER RELAY — ANTENNA_PLAN stage 1 (consent + optional persistence),
// stage 2 (typed payloads: safety / location / sticker envelopes ride the
// mesh with their routing flags — see RELAY_FLAG_KEYS below).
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

// Stage 2: typed payloads (safety / location / sticker) ride the mesh too.
// The only part of a typed envelope that travels OUTSIDE the ciphertext is
// its routing flag set — the same flags the mailbox deposit already exposes
// to the relay server — so the holder learns the envelope's KIND, never its
// content. The list is a strict allowlist: an unknown or malformed flag is
// stripped, never forwarded, so a holder (or a buggy sender) cannot reroute
// an envelope into a receive branch the sender never chose.
export const RELAY_FLAG_KEYS = ['isSafety', 'isLocation', 'isSticker'];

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
    && typeof e.from === 'string' && e.from.length > 0 && e.from.length <= 64
    && validFlags(e.flags);
}

export function createMeshRelay(D = {}) {
  const now = typeof D.now === 'function' ? D.now : () => Date.now();
  const ttlMs = (typeof D.ttlMs === 'number' && D.ttlMs > 0) ? D.ttlMs : 60 * 60 * 1000;
  const maxPerTarget = (typeof D.maxPerTarget === 'number' && D.maxPerTarget > 0) ? Math.floor(D.maxPerTarget) : DEFAULT_MAX_PER_TARGET;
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

  function prune(entries, at = now()) {
    return (Array.isArray(entries) ? entries : [])
      .filter(e => e && validTs(e.ts) && at - e.ts < ttlMs)
      .slice(-maxPerTarget);
  }

  function serializeEntry(e) {
    if (!e || e.groupId) return null; // group auth metadata is memory-only in v1
    const out = { payload: e.payload, ts: e.ts, from: e.from };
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

  function accept(contact, data) {
    if (!enabled()) return { held: false, reason: 'consent' };
    let req;
    try { req = JSON.parse(data); } catch (e) { dbg(e, 'mesh-relay-parse'); return { held: false, reason: 'malformed' }; }
    if (!req || req.type !== 'peer_relay_request') return { held: false, reason: 'type' };
    const targetId = req.targetId;
    if (!validTargetId(targetId)) return { held: false, reason: 'target' };
    if (typeof req.payload !== 'string' || !req.payload || req.payload.length > maxPayloadChars) return { held: false, reason: 'payload' };

    const ts = req.groupId ? req.ts : now();
    if (!validTs(ts)) return { held: false, reason: 'ts' };
    const from = req.groupId ? req.from : contact?.id;
    if (typeof from !== 'string' || !from || from.length > 64) return { held: false, reason: 'from' };
    const flags = sanitizeRelayFlags(req.flags);
    const entry = { payload: req.payload, ts, from, ...groupFields(req), ...(Object.keys(flags).length ? { flags } : {}) };
    const held = remember(targetId, [...(queues.get(targetId) || []), entry]);
    schedulePersist();
    return { held: held.includes(entry), reason: held.includes(entry) ? 'held' : 'expired', targetId, count: held.length };
  }

  // Remove and return the target's live envelopes. The caller sends them after
  // this point; like the pre-module implementation, a send failure does not
  // requeue because the mailbox/outbox path remains the delivery guarantee.
  function drain(targetId) {
    if (!enabled() || !validTargetId(targetId)) return [];
    const hadTarget = queues.has(targetId);
    const held = prune(queues.get(targetId) || []);
    queues.delete(targetId);
    if (hadTarget) schedulePersist();
    return held;
  }

  function dropTarget(targetId) {
    const existed = queues.delete(targetId);
    if (existed) schedulePersist();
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
    if (dirty) schedulePersist();
    return loaded;
  }

  async function policyChanged() {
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

  return {
    accept, drain, dropTarget, load, policyChanged,
    resetMemory() { queues.clear(); },
    async flush() { await writeChain; },
    count(targetId) { return prune(queues.get(targetId) || []).length; },
    total() { let n = 0; for (const entries of queues.values()) n += prune(entries).length; return n; },
    get maxPerTarget() { return maxPerTarget; },
    get maxPayloadChars() { return maxPayloadChars; },
    get ttlMs() { return ttlMs; },
  };
}
