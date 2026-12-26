// ============================================================================
// DUTY RUNTIME — emergency listening-duty stage 3c execution layer.
//
// This module is the connection layer, not a second policy implementation:
// duty-policy decides whether an advertisement must be sent, duty-session
// invokes the mailbox primitive, duty-wire builds the roster input, and
// duty-roster chooses the holder. The only owned concerns are the wake timer,
// reads of the live settings/contact data, the memory-only lastSent table,
// the remaining-window send timeout, and the transition report to the host's
// injected listening hook.
//
// Time and timers are dependency-injected. The factory returns start/stop and
// requestRun for host-triggered re-evaluation through the serialized wake
// path. The deterministic single execution pass runOnce is absent from that
// normal surface; it is present only when deps.exposeTestOnlyRunOnce is exactly
// true, so tests can drive it under an injected clock. Production callers use
// requestRun: calling runOnce directly can overlap an active fan-out.
// lastSent intentionally remains memory-only: a restart forgets successful
// sends and therefore falls toward resending, never toward suppressing an
// advertisement that may not have arrived. No battery percentage, network
// object, DOM node, or settings object is retained by this module.
// ============================================================================

import { DUTY_WINDOW_MS, decideDuty, getDutyWindow } from './duty-roster.js';
import { buildDutyRoster } from './duty-wire.js';
import { planDutyAdvertisementSends } from './duty-policy.js';
import { createDutySession } from './duty-session.js';
import { normalizeDutyGroups } from './duty-settings.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function objectOnly(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readValue(source) {
  return await (typeof source === 'function' ? source() : source);
}

function copyAdvertisement(value) {
  return objectOnly(value) ? { r: value.r, w: value.w, t: value.t } : null;
}

// Join the normalized, device-local enabled-id list to actual group records.
// Unknown ids stay inert. Self is never a participant, and duplicate members
// inside one stored roster are collapsed here while cross-group duplication
// remains for the policy layer's existing dedupe rule.
export function dutyParticipationGroups(settings, contacts, selfId) {
  const enabled = new Set(normalizeDutyGroups(settings?.dutyGroups));
  if (enabled.size === 0 || !Array.isArray(contacts)) return [];
  const seenGroups = new Set();
  const groups = [];
  for (const group of contacts) {
    let id;
    try {
      id = group?.id;
    } catch {
      continue;
    }
    if (!validId(id) || !enabled.has(id) || seenGroups.has(id)) continue;
    let isGroup = false;
    try {
      isGroup = group?.isGroup === true;
    } catch {
      isGroup = false;
    }
    if (!isGroup) continue;
    seenGroups.add(id);
    const participants = [];
    const seenMembers = new Set(validId(selfId) ? [selfId] : []);
    let members = [];
    try {
      members = Array.isArray(group?.members) ? group.members : [];
    } catch {
      members = [];
    }
    for (const member of members) {
      let memberId;
      try {
        memberId = member?.id;
      } catch {
        continue;
      }
      if (!validId(memberId) || seenMembers.has(memberId)) continue;
      seenMembers.add(memberId);
      participants.push(member);
    }
    groups.push({ id, enabled: true, participants });
  }
  return groups;
}

export function createDutyRuntime(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const schedule = typeof deps.schedule === 'function' ? deps.schedule : (fn, ms) => setTimeout(fn, ms);
  const cancel = typeof deps.cancel === 'function' ? deps.cancel : handle => clearTimeout(handle);
  const dbg = typeof deps.dbg === 'function' ? deps.dbg : () => {};
  const fallbackSession = createDutySession({ wire: deps.wire, dbg });
  const lastSent = Object.create(null);
  const timeoutEntries = new Set();
  let wakeTimer = null;
  let started = false;
  let listening = false;
  let generation = 0;
  let runActive = false;
  let wakeQueued = false;
  let startRunQueued = false;

  function clock() {
    try {
      const value = now();
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    } catch (error) {
      dbg(error, 'duty-runtime-clock');
      return null;
    }
  }

  function cancelHandle(handle) {
    if (handle == null) return;
    try { cancel(handle); } catch (error) { dbg(error, 'duty-runtime-cancel'); }
  }

  function clearWake() {
    const handle = wakeTimer;
    wakeTimer = null;
    cancelHandle(handle);
  }

  function session() {
    try {
      const supplied = typeof deps.session === 'function' ? deps.session() : deps.session;
      if (supplied && typeof supplied.send === 'function') return supplied;
    } catch (error) {
      dbg(error, 'duty-runtime-session');
    }
    return fallbackSession;
  }

  async function presence() {
    try { return await readValue(deps.duty) || null; } catch (error) { dbg(error, 'duty-runtime-presence'); return null; }
  }

  function measureAdvertisement(duty, atMs) {
    try {
      return typeof duty?.measure === 'function' ? duty.measure(atMs) : null;
    } catch (error) {
      dbg(error, 'duty-runtime-measure');
      return null;
    }
  }

  function notify(active, detail = {}) {
    if (listening === active) return;
    listening = active;
    let hook = null;
    try {
      hook = typeof deps.notifyListening === 'function' ? deps.notifyListening : deps.listening;
    } catch (error) {
      dbg(error, 'duty-runtime-listening-hook');
    }
    if (typeof hook !== 'function') return;
    try {
      hook(active, { windowNumber: detail.windowNumber ?? null, groups: Array.isArray(detail.groups) ? [...detail.groups] : [] });
    } catch (error) {
      dbg(error, 'duty-runtime-listening');
    }
  }

  function advertisementMap(rows) {
    const out = new Map();
    if (!Array.isArray(rows)) return out;
    for (const row of rows) {
      let id;
      try {
        id = row?.id;
      } catch {
        continue;
      }
      if (!validId(id) || out.has(id)) continue;
      try {
        out.set(id, row.advertisement);
      } catch {
        out.set(id, null);
      }
    }
    return out;
  }

  // The roster construction and holder choice remain the existing primitives.
  // Duty in any enabled group means this device is the listening holder for
  // this window; the host, not this module, decides what faster listening means.
  function selfIsDuty(groups, duty, selfId, windowNumber, atMs) {
    try {
      if (!validId(selfId) || !Array.isArray(groups) || groups.length === 0) return false;
      const selfRank = typeof duty?.selfRank === 'function' ? duty.selfRank() : null;
      const advertisements = advertisementMap(typeof duty?.advertisements === 'function' ? duty.advertisements() : []);
      for (const group of groups) {
        const peers = group.participants.map(member => ({ id: member.id, advertisement: advertisements.get(member.id) }));
        const roster = buildDutyRoster(selfId, selfRank, peers, windowNumber, atMs);
        if (decideDuty(roster, windowNumber) === selfId) return true;
      }
    } catch (error) {
      dbg(error, 'duty-runtime-roster');
    }
    return false;
  }

  function timeoutFailure(decision, remainingMs) {
    return {
      contact: decision.contact,
      advertisement: decision.advertisement,
      ok: false,
      timedOut: true,
      remainingMs,
    };
  }

  // A send is bounded by the time left in the current measurement window. The
  // underlying mailbox primitive cannot be cancelled, but its late completion
  // is deliberately discarded: timeout means failure for lastSent purposes.
  async function sendOne(decision, deadlineMs) {
    const atMs = clock();
    const remainingMs = atMs === null ? 0 : deadlineMs - atMs;
    if (!(remainingMs > 0)) return timeoutFailure(decision, Math.max(0, remainingMs));
    const entry = { fired: false, handle: null, fire: null };
    let resolveTimeout;
    const timeout = new Promise(resolve => { resolveTimeout = resolve; });
    entry.fire = () => {
      if (entry.fired) return;
      entry.fired = true;
      resolveTimeout({ timedOut: true });
    };
    timeoutEntries.add(entry);
    try {
      entry.handle = schedule(entry.fire, remainingMs);
    } catch (error) {
      dbg(error, 'duty-runtime-timeout');
      entry.fire();
    }
    const sending = Promise.resolve()
      .then(() => session().send([decision]))
      .then(results => ({ timedOut: false, result: Array.isArray(results) ? results[0] : null }), error => ({ timedOut: false, error }));
    const winner = await Promise.race([timeout, sending]);
    cancelHandle(entry.handle);
    timeoutEntries.delete(entry);
    if (winner.timedOut) return timeoutFailure(decision, remainingMs);
    if (winner.error) {
      dbg(winner.error, 'duty-runtime-send');
      return { contact: decision.contact, advertisement: decision.advertisement, ok: false, timedOut: false };
    }
    return {
      contact: decision.contact,
      advertisement: decision.advertisement,
      ok: winner.result?.ok === true,
      timedOut: false,
    };
  }

  async function executePass() {
    const runGeneration = generation;
    const atMs = clock();
    if (atMs === null) return;
    const window = getDutyWindow(atMs);
    if (!window) return;
    const deadlineMs = (window.number + 1) * DUTY_WINDOW_MS;
    let groups = [];
    let powerMode = '';
    try {
      const duty = await presence();
      const selfAdvertisement = measureAdvertisement(duty, atMs);
      const [settings, contacts, selfId, mode] = await Promise.all([
        readValue(deps.settings),
        readValue(deps.contacts ?? deps.groups),
        readValue(deps.selfId),
        readValue(deps.powerMode),
      ]);
      if (runGeneration !== generation) return;
      groups = dutyParticipationGroups(settings, Array.isArray(contacts) ? contacts : [], typeof selfId === 'string' ? selfId : '');
      powerMode = typeof mode === 'string' ? mode : '';
      const active = powerMode === 'emergency' && selfIsDuty(groups, duty, typeof selfId === 'string' ? selfId : '', window.number, atMs);
      notify(active, { windowNumber: window.number, groups: groups.map(group => group.id) });
      if (!selfAdvertisement) return;
      const decisions = planDutyAdvertisementSends({
        powerMode,
        selfAdvertisement,
        lastSent,
        groups,
      });
      for (const decision of decisions) {
        if (runGeneration !== generation) break;
        if (!decision.send) continue;
        const result = await sendOne(decision, deadlineMs);
        if (runGeneration !== generation) break;
        if (result.ok && validId(result.contact?.id)) {
          const sent = copyAdvertisement(result.advertisement);
          if (sent) lastSent[result.contact.id] = sent;
        }
      }
    } catch (error) {
      dbg(error, 'duty-runtime-run');
      notify(false, { windowNumber: window.number, groups: groups.map(group => group.id) });
    }
  }

  // Boundary wakes are independent of the send pass's duration. The next
  // boundary is armed before the pass begins; if the previous pass is still
  // finishing inside its own send timeout, exactly one catch-up pass is queued
  // rather than skipping the retry window or overlapping two fan-outs.
  function executeRun() {
    if (runActive) { wakeQueued = true; return; }
    const runGeneration = generation;
    runActive = true;
    executePass()
      .catch(error => dbg(error, 'duty-runtime-runaway'))
      .finally(() => {
        runActive = false;
        if (!started || runGeneration !== generation) { wakeQueued = false; return; }
        if (wakeQueued) {
          wakeQueued = false;
          executeRun();
        }
        try { arm(); } catch (error) { dbg(error, 'duty-runtime-arm'); }
      });
  }

  function requestRun() {
    if (!started) { startRunQueued = true; return; }
    executeRun();
  }

  function arm() {
    if (!started || wakeTimer !== null) return;
    const atMs = clock();
    if (atMs === null) return;
    const window = getDutyWindow(atMs);
    if (!window) return;
    const delayMs = Math.max(0, (window.number + 1) * DUTY_WINDOW_MS - atMs);
    try {
      wakeTimer = schedule(() => {
        wakeTimer = null;
        try { arm(); } catch (error) { dbg(error, 'duty-runtime-arm'); }
        executeRun();
      }, delayMs);
    } catch (error) {
      wakeTimer = null;
      dbg(error, 'duty-runtime-schedule');
    }
  }

  function start() {
    if (started) return false;
    started = true;
    arm();
    if (startRunQueued) {
      startRunQueued = false;
      executeRun();
    }
    return true;
  }

  function stop() {
    const wasStarted = started;
    started = false;
    generation++;
    wakeQueued = false;
    startRunQueued = false;
    clearWake();
    // A stopped runtime must leave no timeout chain behind. Cancelling alone
    // would strand the Promise.race waiter, so each pending timeout is then
    // fired immediately; its send is already classified as failed and a late
    // wire completion cannot update lastSent.
    for (const entry of [...timeoutEntries]) {
      cancelHandle(entry.handle);
      entry.fire();
      timeoutEntries.delete(entry);
    }
    notify(false);
    return wasStarted;
  }

  const api = { start, stop, requestRun };
  if (deps.exposeTestOnlyRunOnce === true) api.runOnce = executePass;
  return Object.freeze(api);
}
