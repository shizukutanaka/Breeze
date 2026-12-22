// ============================================================================
// DUTY SCHEDULE — emergency power-saving stage 3 window-planning core.
//
// This module is deliberately pure and unconnected, like the roster decision
// core beneath it: no network, storage, timer, DOM, battery API, or clock
// access. The host supplies both the window number and the current clock
// reading; every result follows only from those inputs. It does not redefine
// rank ordering or rotation — those meanings belong exclusively to
// decideDuty() in duty-roster.js.
//
// The execution layer owns waking, sleeping, listening, and sending. This
// core answers only the two deterministic planning questions needed before
// that execution layer exists: what does this window require of me, and when
// is my next duty window if the roster stays unchanged? Invalid input is an
// explicit absence of a plan (null), never a coerced substitute plan.
// ============================================================================

import { DUTY_WINDOW_MS, decideDuty } from './duty-roster.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function validWindowNumber(windowNumber) {
  return Number.isInteger(windowNumber) && windowNumber >= 0;
}

function validClock(timeMs) {
  return typeof timeMs === 'number' && Number.isFinite(timeMs);
}

function rosterHasSelf(roster, selfId) {
  if (!validId(selfId) || !Array.isArray(roster) || roster.length === 0) return false;
  try {
    for (const member of roster) {
      if (member && member.id === selfId) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function decidedDuty(roster, windowNumber) {
  try {
    return decideDuty(roster, windowNumber);
  } catch {
    return null;
  }
}

// Plan one explicit duty window. `nowMs` is a required input rather than a
// hidden clock read. In this stage's fixed policy both duty and rest roles
// check again at the same instant: the exclusive end of the planned window,
// because membership, ranks, and therefore the holder are re-decided for the
// next window. Returns null when the roster does not identifiably contain
// self, the window is negative or non-integral, or the supplied clock is not
// a finite millisecond number.
export function planDutyWindow(selfId, roster, windowNumber, nowMs) {
  if (!rosterHasSelf(roster, selfId)) return null;
  if (!validWindowNumber(windowNumber) || !validClock(nowMs)) return null;
  const dutyId = decidedDuty(roster, windowNumber);
  if (!validId(dutyId)) return null;
  const windowEndMs = (windowNumber + 1) * DUTY_WINDOW_MS;
  return {
    role: dutyId === selfId ? 'duty' : 'rest',
    dutyId,
    windowEndMs,
    nextCheckMs: windowEndMs,
  };
}

// Scan forward from `fromWindow`, inclusive, for at most `maxWindows` windows
// under the deliberate assumption that the roster does not change. Returns
// the first window whose decideDuty() holder is self, or null when there is
// no such window in range or the scan request itself is invalid. A zero or
// negative scan bound is invalid rather than a confusingly empty plan.
export function nextDutyWindow(selfId, roster, fromWindow, maxWindows) {
  if (!rosterHasSelf(roster, selfId)) return null;
  if (!validWindowNumber(fromWindow)) return null;
  if (!Number.isInteger(maxWindows) || maxWindows <= 0) return null;
  for (let offset = 0; offset < maxWindows; offset++) {
    const windowNumber = fromWindow + offset;
    if (decidedDuty(roster, windowNumber) === selfId) return windowNumber;
  }
  return null;
}
