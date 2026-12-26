// ============================================================================
// DUTY PRESENCE — adapter between the pure duty wire/roster parts and the
// deployed presence heartbeat. This module owns only the boundary concerns:
// turning local battery state into the coarse rank advertisement, carrying
// that exact object into the presence-auth canonical field list, extracting
// advertisements from presence check responses, and keeping the small
// memory-only roster input. It has no timers, storage, network, DOM, or
// Battery API access of its own: the host injects a battery snapshot getter.
// Raw battery percentage never appears in a returned advertisement.
// ============================================================================

import { batteryRank } from './duty-roster.js';
import {
  buildDutyRoster,
  decodeDutyAdvertisement,
  encodeDutyAdvertisement,
} from './duty-wire.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function objectOnly(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

// Canonical presence-auth field order. The pre-duty order is preserved
// exactly for a beat without an advertisement; a duty object is appended
// after inst and before the privatePresence marker only when one is present.
// Keeping the legacy array byte-identical in the no-duty case is what lets
// Battery-API-less clients continue to verify against the existing worker
// challenge without a negotiation or version bump.
export function presenceAuthFields(input = {}) {
  const fields = [input.pub || '', input.name || '', input.caps ?? null, input.inst || ''];
  if (input.duty != null) fields.push(input.duty);
  if (input.privatePresence === true) fields.push(true);
  return fields;
}

export function createDutyPresence(deps = {}) {
  const battery = typeof deps.battery === 'function' ? deps.battery : () => ({ available: false });
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const advertisements = new Map();

  function batterySnapshot() {
    try { return battery(); } catch { return null; }
  }

  function selfRank() {
    return batteryRank(batterySnapshot());
  }

  // Measure once per beat. The same object must go into the body and the
  // signature input: re-measuring between those two steps could change `t`
  // (or even the window at a boundary) and produce an unverifiable beat.
  function measure(measuredAtMs = now()) {
    const snapshot = batterySnapshot();
    if (!snapshot || snapshot.available !== true) return null;
    return encodeDutyAdvertisement(batteryRank(snapshot), measuredAtMs);
  }

  // `base` is the presence beat before unrelated authentication/hint fields
  // are added. `auth` carries the worker-normalized signing forms for fields
  // whose wire form is not already normalized (notably the display name).
  function prepareBeat(base = {}, auth = {}, measuredAtMs = now()) {
    const duty = measure(measuredAtMs);
    const body = { ...base };
    if (duty) body.duty = duty;
    const pick = key => Object.prototype.hasOwnProperty.call(auth, key) ? auth[key] : base[key];
    const authInput = {
      pub: pick('pub'),
      name: pick('name'),
      caps: pick('caps'),
      inst: pick('inst'),
      privatePresence: base.privatePresence === true,
    };
    if (duty) authInput.duty = duty;
    return { body, duty, authFields: presenceAuthFields(authInput) };
  }

  // Strict extraction semantics: a malformed or absent duty value means this
  // response carries no usable advertisement, so any older value for the same
  // id is dropped instead of silently surviving a relay-side downgrade.
  function captureCheck(id, response) {
    if (!validId(id)) return false;
    const advertisement = objectOnly(response) ? decodeDutyAdvertisement(response.duty) : null;
    if (advertisement) advertisements.set(id, advertisement);
    else advertisements.delete(id);
    return advertisement !== null;
  }

  // Batch presence uses the devTs precedent: a top-level map keyed by user
  // id. A response with no top-level duty map is the legacy shape and leaves
  // the cache untouched; once the map is present, every polled id absent
  // from it is treated as having no current advertisement.
  function captureBatch(response) {
    if (!objectOnly(response) || !Object.prototype.hasOwnProperty.call(response, 'duty')) return 0;
    const table = objectOnly(response.duty) ? response.duty : {};
    const online = objectOnly(response.online) ? response.online : {};
    const ids = new Set([...Object.keys(online), ...Object.keys(table)]);
    let captured = 0;
    for (const id of ids) if (captureCheck(id, { duty: table[id] })) captured++;
    return captured;
  }

  // Mailbox intake differs from presence-query intake in one deliberate way:
  // a malformed control payload is simply not retained, but it does not erase
  // a previously usable advertisement. A query response is a complete current
  // snapshot (so captureCheck drops on absence/malformation); one mailbox
  // control payload is only a single datagram, and the roster-side freshness
  // rules own replay/duplicate tolerance.
  function captureMailbox(id, value) {
    if (!validId(id)) return false;
    const advertisement = decodeDutyAdvertisement(value);
    if (!advertisement) return false;
    advertisements.set(id, advertisement);
    return true;
  }

  function list() {
    return [...advertisements.keys()].sort().map(id => ({
      id,
      advertisement: decodeDutyAdvertisement(advertisements.get(id)),
    }));
  }

  function roster(selfId, windowNumber, nowMs = now()) {
    return buildDutyRoster(selfId, selfRank(), list(), windowNumber, nowMs);
  }

  function prune(ids) {
    const live = new Set();
    if (ids && typeof ids[Symbol.iterator] === 'function') {
      for (const id of ids) if (validId(id)) live.add(id);
    }
    for (const id of advertisements.keys()) if (!live.has(id)) advertisements.delete(id);
  }

  return Object.freeze({
    selfRank,
    measure,
    prepareBeat,
    captureCheck,
    captureBatch,
    captureMailbox,
    advertisements: list,
    roster,
    prune,
  });
}
