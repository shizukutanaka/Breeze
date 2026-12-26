// ============================================================================
// DUTY MAILBOX — pure codec for carrying one emergency-duty rank
// advertisement inside an end-to-end-encrypted mailbox control payload.
//
// This module deliberately has no sender, receiver, storage, timer, network,
// DOM, group, or capability knowledge. Stage 2 wiring owns those concerns.
// It owns only the JSON payload shape:
//
//   { type: 'duty_advertisement', v: 1, duty: { r, w, t } }
//
// The nested duty value is exactly the duty-wire advertisement — no raw
// battery percentage, no device name, and no extension field. The type name
// follows the existing snake_case control-payload practice (`group_protection`,
// `device_checkpoint`) and collides with none of the deployed payload types.
//
// Decode is intentionally as strict as duty-wire: a wrong shape returns null,
// never throws, and is never coerced into a nearby valid-looking value.
// Extra fields are rejected rather than ignored, so a future extension must
// version the payload explicitly instead of becoming ambiguous to old peers.
// ============================================================================

import { decodeDutyAdvertisement } from './duty-wire.js';

export const DUTY_MAILBOX_TYPE = 'duty_advertisement';
export const DUTY_MAILBOX_VERSION = 1;
export const DUTY_MAILBOX_MAX_CHARS = 512;

function objectOnly(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  if (!objectOnly(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

// Serialize one already-formed duty-wire advertisement for the encrypted
// mailbox payload. Returns null when the value is not exactly representable
// as an advertisement; the codec never repairs or re-measures it.
export function encodeDutyMailboxPayload(advertisement) {
  try {
    const duty = decodeDutyAdvertisement(advertisement);
    if (!duty) return null;
    const wire = JSON.stringify({
      type: DUTY_MAILBOX_TYPE,
      v: DUTY_MAILBOX_VERSION,
      duty,
    });
    return wire.length <= DUTY_MAILBOX_MAX_CHARS ? wire : null;
  } catch {
    return null;
  }
}

// Parse and validate one decrypted mailbox payload. The return is only the
// duty-wire value `{ r, w, t }` (a defensive copy made by duty-wire), because
// type/version are envelope metadata rather than advertisement data.
export function decodeDutyMailboxPayload(text) {
  try {
    if (typeof text !== 'string' || text.length === 0 || text.length > DUTY_MAILBOX_MAX_CHARS) return null;
    const payload = JSON.parse(text);
    if (!exactKeys(payload, ['type', 'v', 'duty'])) return null;
    if (payload.type !== DUTY_MAILBOX_TYPE || payload.v !== DUTY_MAILBOX_VERSION) return null;
    return decodeDutyAdvertisement(payload.duty);
  } catch {
    return null;
  }
}
