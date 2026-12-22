// ============================================================================
// DUTY MAILBOX WIRE — stage-2b boundary between the pure mailbox codec and
// the existing end-to-end-encrypted control-payload lane.
//
// This module owns exactly two primitives:
//
//   send    — encode one duty advertisement, encrypt it with the direct
//             ratchet, and deposit it with the existing `isProfile: true`
//             control-lane metadata.
//   receive — decode one already-decrypted control payload and put a valid
//             advertisement into the duty-presence adapter.
//
// It deliberately does not decide WHEN to send: there is no timer, scheduler,
// change detector, group fan-out policy, emergency-profile coupling, storage,
// DOM, or network object here. The host injects the same direct-ratchet and
// deposit primitives used by the profile/group-protection/device-checkpoint
// precedents. Replay and duplicate tolerance intentionally remain with the
// duty-wire freshness rules and roster construction; the control lane has no
// replay cache and this module does not add one.
// ============================================================================

import {
  encodeDutyMailboxPayload,
  decodeDutyMailboxPayload,
} from './duty-mailbox.js';

function objectOnly(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueOf(input) {
  return typeof input === 'function' ? input() : input;
}

export function createDutyMailboxWire(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const dbg = typeof deps.dbg === 'function' ? deps.dbg : () => {};

  function adapter() {
    try { return valueOf(deps.duty) || null; } catch { return null; }
  }

  // Low-level per-peer primitive only. Group membership, participation
  // enablement, rank/window change detection and fan-out timing belong to the
  // later stage-3 policy layer; this function must remain callable without
  // implicitly expanding the advertisement set.
  async function send(contact, advertisement) {
    if (!objectOnly(contact) || contact.isGroup) return false;
    if (typeof contact.id !== 'string' || !contact.id || typeof contact.pubB64 !== 'string' || !contact.pubB64) return false;
    const plaintext = encodeDutyMailboxPayload(advertisement);
    if (!plaintext) return false;
    try {
      const payload = await deps.encryptFor(plaintext, contact.pubB64);
      if (!payload) return false;
      await deps.relaySend(contact.id, {
        to: contact.id,
        from: valueOf(deps.myId) || '',
        fromPub: valueOf(deps.myPubB64) || '',
        fromName: valueOf(deps.myName) || '',
        payload,
        ts: now(),
        isProfile: true,
      }, contact.pubB64);
      return true;
    } catch (e) {
      dbg(e, 'duty-mailbox-send');
      return false;
    }
  }

  // `text` is already ratchet-authenticated plaintext from the control lane.
  // A valid advertisement is consumed as duty even when the optional adapter
  // is unavailable; malformed/non-duty shapes simply are not duty traffic.
  function receive(text, sender) {
    const duty = decodeDutyMailboxPayload(text);
    if (!duty) return false;
    const id = typeof sender === 'string' ? sender : sender?.id;
    const target = adapter();
    if (typeof id === 'string' && id && typeof target?.captureMailbox === 'function') {
      try { target.captureMailbox(id, duty); } catch (e) { dbg(e, 'duty-mailbox-receive'); }
    }
    return true;
  }

  return Object.freeze({ send, receive });
}
