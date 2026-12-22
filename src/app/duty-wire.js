// ============================================================================
// DUTY WIRE — emergency power-saving stage 3 rank advertisement codec.
//
// This module is deliberately pure and unconnected, exactly like the duty
// decision core it feeds: no timers, no storage, no network access, and no
// knowledge of where a presence record is kept. It owns only the wire VALUE
// decided on 2026-12-23:
//
//   { r, w, t }
//
//   r — coarse battery rank 0..3, or null when the platform cannot measure
//   w — the duty-window number in which that rank was measured
//   t — the measurement time in milliseconds since the epoch
//
// Raw battery percentage is not representable here. The object above is the
// whole advertisement: no device name, no raw level, and no extension field.
// Malformed advertisements are rejected by returning null/false, never by
// throwing and never by coercing a wrong shape into a plausible rank.
//
// Freshness is receiver-computed and deterministic. For a target window, an
// advertisement is usable only when its window is that window or the previous
// one, its age is at most two windows, and its timestamp is at most one
// window in the future. Anything else is unknown, which the roster core
// already treats below rank 0.
//
// DEPLOYMENT STATUS: reference-only at this stage. The presence-record wiring
// is intentionally a later slice; this module does not know which presence
// field will carry the advertisement.
// ============================================================================

import { DUTY_WINDOW_MS, getDutyWindow } from './duty-roster.js';

export const DUTY_ADVERTISEMENT_MAX_AGE_MS = 2 * DUTY_WINDOW_MS;
export const DUTY_ADVERTISEMENT_MAX_FUTURE_MS = DUTY_WINDOW_MS;

function validRank(rank) {
  return rank === null || (Number.isInteger(rank) && rank >= 0 && rank <= 3);
}

function validWindowNumber(windowNumber) {
  return Number.isInteger(windowNumber) && windowNumber >= 0;
}

function validMeasuredAt(measuredAtMs) {
  return typeof measuredAtMs === 'number' && Number.isFinite(measuredAtMs);
}

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function exactAdvertisementKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 3
    && Object.prototype.hasOwnProperty.call(value, 'r')
    && Object.prototype.hasOwnProperty.call(value, 'w')
    && Object.prototype.hasOwnProperty.call(value, 't');
}

// Encode one local measurement into the three-field wire value. The window is
// derived from the measurement time rather than accepted as a separate input,
// so a correct caller cannot accidentally split the two apart. Returns null
// for input that cannot be represented exactly (including a negative-time
// measurement, whose derived window would itself be invalid).
export function encodeDutyAdvertisement(rank, measuredAtMs) {
  if (!validRank(rank) || !validMeasuredAt(measuredAtMs)) return null;
  const window = getDutyWindow(measuredAtMs);
  if (!window || !validWindowNumber(window.number)) return null;
  return { r: rank, w: window.number, t: measuredAtMs };
}

// Decode and structurally validate a received wire value. The return is a
// small copy, so later mutation of the input object cannot rewrite the value
// being evaluated. This is shape validation only: freshness is a separate,
// deterministic receiver-side decision in isDutyAdvertisementFresh().
export function decodeDutyAdvertisement(value) {
  try {
    if (!exactAdvertisementKeys(value)) return null;
    const { r, w, t } = value;
    if (!validRank(r) || !validWindowNumber(w) || !validMeasuredAt(t)) return null;
    return { r, w, t };
  } catch {
    return null;
  }
}

function freshAdvertisement(value, windowNumber, nowMs) {
  const advertisement = decodeDutyAdvertisement(value);
  if (!advertisement || !validWindowNumber(windowNumber) || !validMeasuredAt(nowMs)) return null;
  if (advertisement.w !== windowNumber && advertisement.w !== windowNumber - 1) return null;
  const ageMs = nowMs - advertisement.t;
  if (ageMs > DUTY_ADVERTISEMENT_MAX_AGE_MS) return null;
  if (ageMs < -DUTY_ADVERTISEMENT_MAX_FUTURE_MS) return null;
  return advertisement;
}

export function isDutyAdvertisementFresh(value, windowNumber, nowMs) {
  return freshAdvertisement(value, windowNumber, nowMs) !== null;
}

// A fresh advertisement carrying null honestly means "rank unknown", which is
// indistinguishable here from a missing, malformed, or stale advertisement.
// That collapse is deliberate: all four cases enter the roster as rank null.
export function freshDutyRank(value, windowNumber, nowMs) {
  const advertisement = freshAdvertisement(value, windowNumber, nowMs);
  return advertisement ? advertisement.r : null;
}

// Build the input shape expected by decideDuty(). `peerAdvertisements` is an
// array of { id, advertisement } entries; extracting the advertisement from a
// presence record remains the future wiring layer's job, keeping this module
// independent of the record's storage shape. Every identifiable peer is kept
// even when its advertisement is absent or unusable, because an unknown peer
// must still rotate through the all-unknown case as rank null.
export function buildDutyRoster(selfId, selfRank, peerAdvertisements, windowNumber, nowMs) {
  const members = [];
  if (validId(selfId)) {
    members.push({ id: selfId, rank: validRank(selfRank) ? selfRank : null });
  }
  if (!Array.isArray(peerAdvertisements)) return members;
  for (const peer of peerAdvertisements) {
    let id;
    try {
      id = peer && peer.id;
    } catch {
      continue;
    }
    if (!validId(id)) continue;
    let advertisement = null;
    try {
      advertisement = peer.advertisement;
    } catch {
      advertisement = null;
    }
    members.push({
      id,
      rank: freshDutyRank(advertisement, windowNumber, nowMs),
    });
  }
  return members;
}
