import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DUTY_WINDOW_MS, decideDuty } from '../src/app/duty-roster.js';
import { buildDutyRoster } from '../src/app/duty-wire.js';
import {
  normalizeDutyGroups,
  dutyDecisionForGroup,
  dutyHolderLabel,
  createDutySettings,
  mountDutySettings,
} from '../src/app/duty-settings.js';
import { settingsPanelHtml } from '../src/app/settings-panel.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const index = readFileSync(join(root, 'index.html'), 'utf8');
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
const WINDOW = 20;
const NOW = WINDOW * DUTY_WINDOW_MS + 1234;
const SELF = 'self-id';
const GROUP = {
  id: 'group-1',
  name: 'Family',
  isGroup: true,
  members: [
    { id: SELF, pubB64: 'selfpub', name: 'Me' },
    { id: 'alice', pubB64: 'alicepub', name: 'Alice' },
    { id: 'bob', pubB64: 'bobpub', name: 'Bob' },
  ],
};
const ADS = [{ id: 'alice', advertisement: { r: 3, w: WINDOW, t: NOW } }];

const words = {
  dutyCurrent: 'Current duty: {0}',
  dutySettingsDesc: 'Choose listening-duty groups.',
  dutyNoGroups: 'No group conversations yet.',
  dutyUnavailable: 'Listening duty settings are unavailable.',
  dutyUnknown: 'unknown',
  dutyYou: 'you',
  dutyMemberUnknown: 'unknown participant',
};
const t = (key, ...args) => args.reduce((s, v, i) => s.replaceAll(`{${i}}`, String(v)), words[key] || key);
const esc = (v) => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const write = (el, html) => { el.html = html; };

function inlineI18n() {
  const start = index.indexOf('const _I = {');
  let depth = 0;
  for (let i = index.indexOf('{', start); i < index.length; i++) {
    if (index[i] === '{') depth++;
    else if (index[i] === '}') { depth--; if (depth === 0) return (0, eval)('(' + index.slice(index.indexOf('{', start), i + 1) + ')'); }
  }
  throw new Error('unbalanced inline i18n table');
}

function inlineDefaults() {
  const src = index.match(/const _defaultSettings = (\{[\s\S]*?\n  \});/)?.[1];
  expect(src, '_defaultSettings object extraction').toBeTruthy();
  return (0, eval)('(' + src + ')');
}

function controller(settings, overrides = {}) {
  const stored = { current: null };
  const deps = {
    contacts: async () => [GROUP, { id: 'dm', isGroup: false, members: [] }],
    settings: () => settings,
    saveSettings: async () => { stored.current = JSON.parse(JSON.stringify(settings)); return true; },
    duty: {
      selfRank: () => 0,
      advertisements: () => ADS,
    },
    selfId: () => SELF,
    now: () => NOW,
    t, esc, safeSetHTML: write,
    dbg: () => {},
    ...overrides,
  };
  return { ctl: createDutySettings(deps), stored, deps };
}

describe('listening-duty settings persistence', () => {
  it('adds a device-local dutyGroups default without weakening the settings merge', () => {
    const defaults = inlineDefaults();
    expect(defaults.dutyGroups).toEqual([]);
    expect(index).toContain('_settings = { ..._defaultSettings, ...stored }');
  });

  it('normalizes the stored id list without duplicates or non-string entries', () => {
    expect(normalizeDutyGroups(['g2', 'g1', 'g2', '', null, 3])).toEqual(['g1', 'g2']);
    expect(normalizeDutyGroups('g1')).toEqual([]);
    expect(normalizeDutyGroups(null)).toEqual([]);
  });

  it('the production settings save path reports persistence failure explicitly', () => {
    const body = index.match(/async function saveSettings\(\) \{[\s\S]*?\n  \}/)?.[0];
    expect(body, 'saveSettings body extraction').toBeTruthy();
    expect(body).toContain("if (!await dbPut('settings', _settings, 'app')) return false;");
    expect(body).toContain('return true;');
    expect(body).toContain("catch(e) { _dbg(e, 'save-settings'); return false; }");
  });

  it('enable persists, survives a reload-equivalent merge, and disable removes it', async () => {
    const settings = { dutyGroups: [] };
    const { ctl, stored } = controller(settings);
    await ctl.setGroupEnabled(GROUP.id, true);
    expect(settings.dutyGroups).toEqual([GROUP.id]);
    expect(stored.current.dutyGroups).toEqual([GROUP.id]);

    const restored = { ...inlineDefaults(), ...stored.current };
    const second = controller(restored);
    const host = {};
    expect(await second.ctl.render(host)).toBe(true);
    expect(host.html).toMatch(/data-duty-group="group-1" checked/);

    await second.ctl.setGroupEnabled(GROUP.id, false);
    expect(restored.dutyGroups).toEqual([]);
    expect(second.stored.current.dutyGroups).toEqual([]);
  });
});

describe('listening-duty display', () => {
  it('uses buildDutyRoster plus decideDuty exactly, with absent advertisements as unknown rank', () => {
    const got = dutyDecisionForGroup(GROUP, {
      selfId: SELF,
      selfRank: 0,
      advertisements: ADS,
      nowMs: NOW,
    });
    const roster = buildDutyRoster(SELF, 0, [
      { id: 'alice', advertisement: ADS[0].advertisement },
      { id: 'bob', advertisement: undefined },
    ], WINDOW, NOW);
    expect(got).toEqual({ roster, holder: decideDuty(roster, WINDOW), windowNumber: WINDOW });
    expect(got.roster).toContainEqual({ id: 'bob', rank: null });
    expect(got.holder).toBe('alice');
  });

  it('renders the holder from the roster decision and escapes group display data', async () => {
    const settings = { dutyGroups: [GROUP.id] };
    const { ctl } = controller(settings);
    const host = {};
    expect(await ctl.render(host)).toBe(true);
    expect(host.html).toContain('Current duty: Alice');
    expect(host.html).toContain('data-duty-group="group-1"');
    expect(host.html).not.toContain('data-duty-group="dm"');
  });

  it('escapes stored group names before placing them in the section markup', async () => {
    const evil = { ...GROUP, id: 'evil-group', name: '<img src=x onerror=alert(1)>' };
    const { ctl } = controller({ dutyGroups: [] }, { contacts: async () => [evil] });
    const host = {};
    expect(await ctl.render(host)).toBe(true);
    expect(host.html).not.toContain('<img src=x');
    expect(host.html).toContain('&lt;img src=x');
  });

  it('does not fabricate a participant name when the winning advertiser is unnamed', () => {
    const unnamed = {
      ...GROUP,
      members: [
        { id: SELF, pubB64: 'selfpub', name: 'Me' },
        { id: 'ghost', pubB64: 'ghostpub' },
      ],
    };
    expect(dutyHolderLabel('ghost', unnamed, SELF, t)).toBe('unknown participant');
    expect(dutyHolderLabel(SELF, unnamed, SELF, t)).toBe('you');
    expect(dutyHolderLabel(null, unnamed, SELF, t)).toBe('unknown');
  });

  it('the mounted change listener saves a toggle and re-renders its persisted state', async () => {
    const settings = { dutyGroups: [] };
    const { deps, stored } = controller(settings);
    const listeners = {};
    const host = { addEventListener: (type, fn) => { listeners[type] = fn; } };
    await mountDutySettings(host, deps);
    expect(host.html).not.toContain('data-duty-group="group-1" checked');
    listeners.change({ target: { dataset: { dutyGroup: GROUP.id }, checked: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settings.dutyGroups).toEqual([GROUP.id]);
    expect(stored.current.dutyGroups).toEqual([GROUP.id]);
    expect(host.html).toContain('data-duty-group="group-1" checked');
  });

  it('makes a persistence failure visible and rolls back the in-memory toggle', async () => {
    const settings = { dutyGroups: [] };
    const { deps } = controller(settings, { saveSettings: async () => false });
    const listeners = {};
    const host = { addEventListener: (type, fn) => { listeners[type] = fn; } };
    await mountDutySettings(host, deps);
    listeners.change({ target: { dataset: { dutyGroup: GROUP.id }, checked: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settings.dutyGroups).toEqual([]);
    expect(host.html).toContain('data-duty-error');
    expect(host.html).not.toContain('data-duty-group="group-1" checked');
  });

  it('makes a contacts-read failure visibly unavailable rather than an empty successful list', async () => {
    const settings = { dutyGroups: [GROUP.id] };
    const { ctl } = controller(settings, { contacts: async () => { throw new Error('idb down'); } });
    const host = {};
    expect(await ctl.render(host)).toBe(false);
    expect(host.html).toContain('data-duty-error');
    expect(host.html).not.toContain('settings-duty-row');
    expect(host.html).not.toContain('No group conversations yet.');
  });

  it('makes a missing duty-presence bridge visibly unavailable instead of silently successful', async () => {
    const settings = { dutyGroups: [GROUP.id] };
    const { ctl } = controller(settings, { duty: null });
    const host = {};
    expect(await ctl.render(host)).toBe(false);
    expect(host.html).toContain('data-duty-error');
    expect(host.html).toContain('Listening duty settings are unavailable.');
    expect(host.html).not.toContain('settings-duty-row');
  });
});

describe('listening-duty i18n wiring', () => {
  it('defines all nine copy keys in inline English and inline Japanese', () => {
    const I = inlineI18n();
    for (const key of ['dutySection', 'dutySettingsDesc', 'dutyLoading', 'dutyUnavailable', 'dutyNoGroups', 'dutyCurrent', 'dutyUnknown', 'dutyYou', 'dutyMemberUnknown']) {
      expect(typeof I.en[key], `en.${key}`).toBe('string');
      expect(typeof I.ja[key], `ja.${key}`).toBe('string');
      expect(I.ja[key], `ja.${key} copied English`).not.toBe(I.en[key]);
    }
    expect(I.ja.dutySection).toBe('聞き当番');
  });
});

describe('settings-panel and deployment wiring', () => {
  it('keeps the duty section dynamic-imported, outside the service-worker precache, with explicit load failure', () => {
    expect(index).toContain("import('./src/app/duty-settings.js')");
    const wiring = index.slice(index.indexOf("import('./src/app/duty-settings.js')"), index.indexOf("import('./src/app/duty-settings.js')") + 1000);
    expect(wiring).toContain('catch (e)');
    expect(wiring).toContain('data-duty-error');
    expect(wiring).toContain("t('dutyUnavailable')");
    expect(sw).not.toContain('/src/app/duty-settings.js');
  });

  it('renders a stable duty mount point in the settings panel without adding data-setting/data-action controls', () => {
    const panel = settingsPanelHtml({
      t: (key) => key, esc: (x) => String(x), myName: 'Name',
      hideReadReceipts: true, readReceiptDelay: true, hideTyping: true, relayOnly: true, ktBlock: true,
      showPeerName: true, callHistoryLog: true, notifSound: true, sendSound: true,
      focus: true, focusStrict: true, notifPerm: true, autoLock: true, autoBackup: true,
      fanout: 2, powerMode: 'auto',
      relays: [{ label: 'relay', url: 'https://relay.example', origin: false, blocked: false }],
      tabCalls: true, tabContacts: true, tabSelf: true, tabSettings: true,
    });
    expect(panel).toContain('data-duty-settings');
    expect(panel).toContain('dutyLoading');
    expect(panel).not.toContain('data-setting="duty');
    expect(panel).not.toContain('data-action="duty');
  });
});
