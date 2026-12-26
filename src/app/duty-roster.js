// ============================================================================
// DUTY ROSTER — emergency power-saving stage 3 decision core.
//
// This module is deliberately pure and unconnected: it has no timers, no
// storage, no network access, and no knowledge of how peers exchange ranks.
// Every device must reach the same answer from the same roster and clock
// window WITHOUT a coordination message — that determinism is the design's
// power saving core. The wire format for carrying ranks is intentionally out
// of scope here.
//
// Privacy boundary: battery percentage enters batteryRank() and never leaves
// it. The roster carries only the coarse rank (0..3), with null meaning the
// platform honestly cannot measure the battery (notably iOS Safari).
// ============================================================================

export const DUTY_WINDOW_MS = 10 * 60 * 1000;

// The clock windows are absolute-time windows, not local-time-of-day windows:
// floor(t / 10min) is aligned to every hour in UTC and, because the same epoch
// arithmetic is used everywhere, independent of the device's display timezone.
// Returns null for a non-finite timestamp rather than inventing a window.
export function getDutyWindow(timeMs) {
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs)) return null;
  const number = Math.floor(timeMs / DUTY_WINDOW_MS);
  return { number, start: number * DUTY_WINDOW_MS };
}

// Battery input shape: { available, charging, percent }.
//   available — false when the platform cannot report battery state at all;
//   charging  — true means mains power is present, so rank 3 regardless of pct;
//   percent   — 0..100. Boundaries follow the emergency design: >50 is rank 2,
//               20..50 inclusive is rank 1, below 20 is rank 0.
// The return is only 0|1|2|3|null. In particular it is never an object and can
// never carry the raw percentage onward by accident.
export function batteryRank(battery) {
  if (!battery || battery.available !== true) return null;
  if (battery.charging === true) return 3;
  const percent = battery.percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return percent > 50 ? 2 : percent >= 20 ? 1 : 0;
}

function effectiveRank(rank) {
  return Number.isInteger(rank) && rank >= 0 && rank <= 3 ? rank : -1;
}

function canonicalRoster(members) {
  const byId = new Map();
  if (!Array.isArray(members)) return byId;
  for (const member of members) {
    if (!member || typeof member.id !== 'string' || member.id.length === 0) continue;
    const rank = effectiveRank(member.rank);
    const prior = byId.get(member.id);
    // A correct roster is a set, so duplicate ids should never occur. If an
    // inconsistent caller nevertheless supplies one, keep the LOWEST rank:
    // contradiction must not amplify a device's claim to stay awake.
    if (prior === undefined || rank < prior) byId.set(member.id, rank);
  }
  return byId;
}

// Decide exactly one duty holder for one window. Input order is irrelevant:
// candidates are canonicalized by id and sorted before the window rotation.
// Unknown ranks are below rank 0. Among equally ranked candidates the holder
// advances by window number, so consecutive windows rotate the burden across
// the whole tied set. Returns null when no usable member exists.
export function decideDuty(members, windowNumber) {
  if (!Number.isInteger(windowNumber)) return null;
  const roster = canonicalRoster(members);
  if (roster.size === 0) return null;
  const best = Math.max(...roster.values());
  const candidates = [];
  for (const [id, rank] of roster) if (rank === best) candidates.push(id);
  candidates.sort();
  const count = candidates.length;
  const index = ((windowNumber % count) + count) % count;
  return candidates[index];
}

export function isDuty(members, windowNumber, selfId) {
  return typeof selfId === 'string' && selfId.length > 0 && decideDuty(members, windowNumber) === selfId;
}
