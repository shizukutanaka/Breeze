// ============================================================================
// DUTY SETTINGS — emergency listening-duty stage 3b settings-panel section.
//
// The module is deliberately a small adapter, not another implementation of
// the duty algorithm: roster construction stays in duty-wire.js and holder
// selection stays in duty-roster.js. This file owns only three things:
//   1. the device-local enabled-group id list stored as settings.dutyGroups;
//   2. filtering the existing duty-presence advertisements to one group's
//      stored membership;
//   3. read-only presentation of the current holder.
//
// It is dynamically imported by index.html (the recovery-envelope precedent)
// and is intentionally absent from the service-worker precache. A load or
// wiring failure is rendered as an explicit error in the section, never as an
// empty-but-successful settings list.
// ============================================================================

import { decideDuty, getDutyWindow } from './duty-roster.js';
import { buildDutyRoster } from './duty-wire.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function objectOnly(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function readValue(source) {
  return await (typeof source === 'function' ? source() : source);
}

function fallbackEscape(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fallbackTranslate(key, ...args) {
  return args.reduce((out, value, index) => out.replaceAll(`{${index}}`, String(value)), key);
}

// The persisted shape is a JSON array of group ids. Normalize every read so a
// hand-edited or corrupted settings record cannot make the section depend on
// duplicates, non-strings, or array order. Sorting is lexical and local-only;
// it is not a protocol ordering rule.
export function normalizeDutyGroups(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(validId))].sort();
}

function advertisementMap(rows) {
  const out = new Map();
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!objectOnly(row) || !validId(row.id) || out.has(row.id)) continue;
    out.set(row.id, row.advertisement);
  }
  return out;
}

// Build the roster input for exactly the members stored in this group. A peer
// with no advertisement remains in the roster with an undefined advertisement,
// so buildDutyRoster assigns rank null; this module does not reimplement the
// freshness or malformed-advertisement rules.
export function dutyRosterForGroup(group, input = {}) {
  const selfId = validId(input.selfId) ? input.selfId : '';
  const advertisements = advertisementMap(input.advertisements);
  const members = Array.isArray(group?.members) ? group.members : [];
  const seen = new Set([selfId]);
  const peers = [];
  for (const member of members) {
    if (!objectOnly(member) || !validId(member.id) || seen.has(member.id)) continue;
    seen.add(member.id);
    peers.push({ id: member.id, advertisement: advertisements.get(member.id) });
  }
  return buildDutyRoster(selfId, input.selfRank, peers, input.windowNumber, input.nowMs);
}

// Resolve the current absolute-time window and delegate the holder decision
// unchanged to decideDuty(). A bad clock input yields no holder rather than an
// invented one.
export function dutyDecisionForGroup(group, input = {}) {
  const window = getDutyWindow(input.nowMs);
  if (!window) return { roster: [], holder: null, windowNumber: null };
  const roster = dutyRosterForGroup(group, { ...input, windowNumber: window.number });
  return { roster, holder: decideDuty(roster, window.number), windowNumber: window.number };
}

// Names are display data already present in the local group record. If the
// winning participant is unnamed, say so; never derive a name from the id or
// invent one. The caller escapes this label when placing it in HTML.
export function dutyHolderLabel(holder, group, selfId, t = fallbackTranslate) {
  if (!validId(holder)) return t('dutyUnknown');
  if (holder === selfId) return t('dutyYou');
  const members = Array.isArray(group?.members) ? group.members : [];
  const member = members.find(row => objectOnly(row) && row.id === holder);
  return typeof member?.name === 'string' && member.name.trim() ? member.name : t('dutyMemberUnknown');
}

function groupRows(view) {
  const { t, esc } = view;
  const enabled = view.enabled instanceof Set ? view.enabled : new Set(normalizeDutyGroups(view.enabled));
  const decisions = view.decisions instanceof Map ? view.decisions : new Map();
  return view.groups.map(group => {
    const on = enabled.has(group.id);
    const holder = on ? dutyHolderLabel(decisions.get(group.id)?.holder, group, view.selfId, t) : '';
    const sub = on ? `<span class="settings-row-sub">${esc(t('dutyCurrent', holder))}</span>` : '';
    const name = typeof group.name === 'string' && group.name.trim() ? group.name : t('dutyUnknown');
    return `<div class="settings-row settings-duty-row"><label class="settings-row-main i-cur"><span class="settings-row-label"><span>${esc(name)}</span>${sub}</span><input type="checkbox" data-duty-group="${esc(group.id)}"${on ? ' checked' : ''}></label></div>`;
  }).join('');
}

export function dutySettingsHtml(view) {
  const { t, esc } = view;
  const groups = Array.isArray(view.groups) ? view.groups.filter(group => objectOnly(group) && validId(group.id)) : [];
  const rows = groups.length ? groupRows({ ...view, groups }) : `<div class="settings-note">${esc(t('dutyNoGroups'))}</div>`;
  return `<div class="settings-note">${esc(t('dutySettingsDesc'))}</div>${rows}`;
}

export function dutyUnavailableHtml(view) {
  const { t, esc } = view;
  return `<div class="settings-note" data-duty-error>${esc(t('dutyUnavailable'))}</div>`;
}

export function createDutySettings(deps = {}) {
  const t = typeof deps.t === 'function' ? deps.t : fallbackTranslate;
  const esc = typeof deps.esc === 'function' ? deps.esc : fallbackEscape;
  const htmlView = () => ({ t, esc });

  function debug(error) {
    try { if (typeof deps.dbg === 'function') deps.dbg(error, 'duty-settings'); } catch { /* debug must not recurse */ }
  }

  function write(host, html) {
    if (typeof deps.safeSetHTML !== 'function') throw new Error('duty settings requires safeSetHTML');
    deps.safeSetHTML(host, html);
  }

  function writeUnavailable(host) {
    write(host, dutyUnavailableHtml(htmlView()));
  }

  async function readSettings() {
    if (deps.settings == null) throw new Error('duty settings requires settings');
    const settings = await readValue(deps.settings);
    if (!objectOnly(settings)) throw new Error('duty settings requires a settings object');
    return settings;
  }

  async function readGroups() {
    const source = deps.contacts ?? deps.groups;
    if (source == null) throw new Error('duty settings requires contacts');
    const rows = await readValue(source);
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => objectOnly(row) && row.isGroup === true && validId(row.id));
  }

  function dutyParts() {
    return objectOnly(deps.duty) && typeof deps.duty.selfRank === 'function' && typeof deps.duty.advertisements === 'function'
      ? deps.duty
      : null;
  }

  async function render(host) {
    if (!host) return false;
    try {
      const groups = await readGroups();
      const settings = await readSettings();
      const duty = dutyParts();
      if (!duty) { writeUnavailable(host); return false; }
      const selfId = await readValue(deps.selfId || '');
      const nowMs = deps.now == null ? Date.now() : await readValue(deps.now);
      let advertisements, selfRank;
      try {
        advertisements = duty.advertisements();
        selfRank = duty.selfRank();
      } catch (error) {
        debug(error);
        writeUnavailable(host);
        return false;
      }
      const decisions = new Map(groups.map(group => [group.id, dutyDecisionForGroup(group, {
        selfId, selfRank, advertisements, nowMs,
      })]));
      write(host, dutySettingsHtml({
        ...htmlView(), groups, selfId,
        enabled: new Set(normalizeDutyGroups(settings.dutyGroups)),
        decisions,
      }));
      return true;
    } catch (error) {
      debug(error);
      try { writeUnavailable(host); } catch (writeError) { debug(writeError); }
      return false;
    }
  }

  // deps.saveSettings must resolve true only when the settings write path
  // reports success. An explicit false or throw is a persistence failure: the
  // optimistic in-memory toggle is rolled back and the caller renders the
  // section as unavailable rather than leaving a success-looking checkbox.
  async function setGroupEnabled(id, enabled) {
    if (!validId(id)) return false;
    if (typeof deps.saveSettings !== 'function') throw new Error('duty settings requires saveSettings');
    const settings = await readSettings();
    const before = normalizeDutyGroups(settings.dutyGroups);
    const next = before.filter(groupId => groupId !== id);
    if (enabled === true) next.push(id);
    next.sort();
    settings.dutyGroups = next;
    try {
      if (await deps.saveSettings() !== true) throw new Error('duty settings save failed');
    } catch (error) {
      settings.dutyGroups = before;
      throw error;
    }
    return true;
  }

  return Object.freeze({ render, setGroupEnabled });
}

// Mount the section inside the static settings-panel placeholder. The caller
// awaits this once per panel render; initial import failure remains the
// caller's visible error path, while data/wiring failures are written into the
// section itself.
export async function mountDutySettings(host, deps = {}) {
  const ctl = createDutySettings(deps);
  const fail = error => {
    try { if (typeof deps.dbg === 'function') deps.dbg(error, 'duty-settings'); } catch { /* debug must not recurse */ }
    try {
      if (typeof deps.safeSetHTML === 'function') {
        const t = typeof deps.t === 'function' ? deps.t : fallbackTranslate;
        const esc = typeof deps.esc === 'function' ? deps.esc : fallbackEscape;
        deps.safeSetHTML(host, dutyUnavailableHtml({ t, esc }));
      }
    } catch { /* nothing useful can be rendered through a broken writer */ }
  };
  host.addEventListener('change', ev => {
    const input = ev.target;
    const id = input?.dataset?.dutyGroup;
    if (!validId(id)) return;
    Promise.resolve().then(async () => {
      await ctl.setGroupEnabled(id, input.checked === true);
      await ctl.render(host);
    }).catch(fail);
  });
  await ctl.render(host);
  return ctl;
}
