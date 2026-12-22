// ============================================================================
// DUTY POLICY — emergency power-saving stage 3a send-decision core.
//
// This module is deliberately pure and unconnected: no network, storage,
// timer, DOM, clock, settings, or Battery API access. The caller supplies the
// already-resolved group participation input, the effective power mode, the
// local advertisement measured by duty-presence, and the memory record of the
// advertisements previously sent to each participant. This module answers only
// one question: which participant must receive the current advertisement now?
//
// Input shape:
//
//   {
//     powerMode: 'normal' | 'saver' | 'emergency' | ...,
//     selfAdvertisement: { r, w, t },
//     lastSent: { [participantId]: { r, w, t } },
//     groups: [
//       {
//         id: 'group id',              // optional, diagnostic only
//         enabled: true,
//         participants: [{ id, pubB64, ... }]
//       }
//     ]
//   }
//
// Output shape is an array of per-participant decisions:
//
//   [{ contact, advertisement, send }]
//
// Every returned advertisement is a small copy. A participant is considered
// only through an enabled group, is deduplicated by id, and must already have
// the contact shape required by the stage-2b mailbox-wire primitive. Sending
// is emergency-only and requires a structurally valid local advertisement.
// The resend conditions are exactly: nothing usable was sent before, the rank
// changed, or the window changed. Timestamp-only refresh is not a send.
// ============================================================================

import { decodeDutyAdvertisement } from './duty-wire.js';

function objectOnly(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validParticipant(value) {
  return objectOnly(value)
    && typeof value.id === 'string' && value.id.length > 0
    && typeof value.pubB64 === 'string' && value.pubB64.length > 0
    && value.isGroup !== true;
}

function participantsOf(group) {
  if (!objectOnly(group) || group.enabled !== true) return [];
  return Array.isArray(group.participants) ? group.participants : [];
}

function collectParticipants(groups) {
  const byId = new Map();
  if (!Array.isArray(groups)) return byId;
  for (const group of groups) {
    let participants;
    try {
      participants = participantsOf(group);
    } catch {
      continue;
    }
    for (const participant of participants) {
      let valid = false;
      try {
        valid = validParticipant(participant);
      } catch {
        valid = false;
      }
      try {
        if (valid && !byId.has(participant.id)) byId.set(participant.id, participant);
      } catch {
        continue;
      }
    }
  }
  return byId;
}

function priorAdvertisement(lastSent, id) {
  if (!objectOnly(lastSent) || !Object.prototype.hasOwnProperty.call(lastSent, id)) return null;
  try {
    return decodeDutyAdvertisement(lastSent[id]);
  } catch {
    return null;
  }
}

export function planDutyAdvertisementSends(input = {}) {
  if (!objectOnly(input) || input.powerMode !== 'emergency') return [];
  const advertisement = decodeDutyAdvertisement(input.selfAdvertisement);
  if (!advertisement) return [];
  const participants = collectParticipants(input.groups);
  const decisions = [];
  for (const contact of participants.values()) {
    const prior = priorAdvertisement(input.lastSent, contact.id);
    const send = !prior || prior.r !== advertisement.r || prior.w !== advertisement.w;
    decisions.push({
      contact,
      advertisement: { ...advertisement },
      send,
    });
  }
  decisions.sort((a, b) => a.contact.id < b.contact.id ? -1 : a.contact.id > b.contact.id ? 1 : 0);
  return decisions;
}
