import { createDisappearing } from '../src/app/disappearing.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createGroupCreate } from '../src/app/group-create.js';
import { createIdleLock } from '../src/app/idle-lock.js';
import { createDutyRuntime } from '../src/app/duty-runtime.js';
import { encodeDutyAdvertisement } from '../src/app/duty-wire.js';

// Power saving (emergency design phase 1): the decision logic lives inline in
// index.html next to _adaptiveConfig. Extract it verbatim and exercise it —
// listening is throttled by battery, sending never is.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function slice(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  if (a < 0 || b < 0) throw Error('power-mode markers moved');
  return html.slice(a, b);
}
const block = slice('const _powerState', '\nfunction _updateNetInfo()');
const create = new Function('MS', '_settings', 'navigator', '_dbg',
  block + '\n_readPowerMode = () => _settings.powerMode;\nreturn { _powerState, _powerModeFromBattery, _effectivePowerMode, _powerPollFloorMs, _powerWindowDelayMs, _powerPresenceOff };');

function harness(powerMode = 'auto') {
  return create({ MIN: 60000 }, { powerMode }, {}, () => {});
}

describe('power mode — auto follows the battery', () => {
  it('no battery info resolves to normal', () => {
    const p = harness();
    expect(p._effectivePowerMode()).toBe('normal');
    expect(p._powerPollFloorMs()).toBe(0);
    expect(p._powerPresenceOff()).toBe(false);
  });
  it('>50% is normal, 50% boundary drops to saver', () => {
    const p = harness();
    p._powerState.level = 0.8;
    expect(p._effectivePowerMode()).toBe('normal');
    p._powerState.level = 0.5;
    expect(p._effectivePowerMode()).toBe('saver');
    expect(p._powerPollFloorMs()).toBe(60000);
    expect(p._powerPresenceOff()).toBe(true);
  });
  it('20% boundary drops to emergency with a 10-minute floor', () => {
    const p = harness();
    p._powerState.level = 0.35;
    expect(p._effectivePowerMode()).toBe('saver');
    p._powerState.level = 0.2;
    expect(p._effectivePowerMode()).toBe('emergency');
    expect(p._powerPollFloorMs()).toBe(600000);
    p._powerState.level = 0.05;
    expect(p._effectivePowerMode()).toBe('emergency');
  });
  it('charging steps one level back toward normal', () => {
    const p = harness();
    p._powerState.level = 0.1; p._powerState.charging = true;
    expect(p._effectivePowerMode()).toBe('saver');
    p._powerState.level = 0.35;
    expect(p._effectivePowerMode()).toBe('normal');
    p._powerState.level = 0.9;
    expect(p._effectivePowerMode()).toBe('normal');
  });
});

describe('power mode — manual setting wins over the battery', () => {
  it('manual emergency applies on a full battery', () => {
    const p = harness('emergency');
    p._powerState.level = 0.95;
    expect(p._effectivePowerMode()).toBe('emergency');
    expect(p._powerPollFloorMs()).toBe(600000);
  });
  it('manual normal ignores a nearly empty battery', () => {
    const p = harness('normal');
    p._powerState.level = 0.05;
    expect(p._effectivePowerMode()).toBe('normal');
    expect(p._powerPresenceOff()).toBe(false);
  });
  it('manual saver floors polling at one minute', () => {
    const p = harness('saver');
    expect(p._powerPollFloorMs()).toBe(60000);
    expect(p._powerPresenceOff()).toBe(true);
  });
  it('an unknown stored value falls back to auto', () => {
    const p = harness('bogus');
    p._powerState.level = 0.1;
    expect(p._effectivePowerMode()).toBe('emergency');
  });
});

// Reachability regression (2026-12-23): the power helpers are top-level, while
// the settings object is per-account inside initMessenger. The harnesses above
// inject `_settings` as a parameter and therefore cannot measure that production
// wiring. This harness keeps the same nesting: the real power block stays outside
// a model initMessenger, while the real settings declaration/load/save functions
// stay inside it. Only the narrow live settings reader and battery-transition sync
// accessor may cross that boundary.
const powerDefaultsBlock = slice('  const _defaultSettings = {', '\n  };\n  let _settings') + '\n  };';
const powerSettingsDeclLine = html.split('\n').find(l => l.includes('let _settings = { ..._defaultSettings }'));
const powerSyncBlock = slice('  function _syncPowerModeTimers', '\n\n  async function loadSettings()');
const powerLoadSettingsBlock = slice('  async function loadSettings() {', '\n  async function saveSettings()');
const powerSaveSettingsBlock = slice('  async function saveSettings() {', '\n\n  // Focus banner');

function productionPowerScopeHarness(storedSettings, { activeTimers = true, battery = null } = {}) {
  const powerHooks = {
    activeTimers,
    schedulePoll: vi.fn(), startPresence: vi.fn(), startPresencePolling: vi.fn(),
    refreshSignalPolls: vi.fn(), scheduleNetworkQuality: vi.fn(), updateFocus: vi.fn(), dutyRequestRun: vi.fn(),
    deviceAlertsRearm: vi.fn(), countdownsRearm: vi.fn(), groupPowerModeChanged: vi.fn(), idlePowerModeChanged: vi.fn(), expiryPowerModeChanged: vi.fn(),
  };
  let runtime;
  const dutyWireSend = vi.fn(async () => true);
  const dutyCore = createDutyRuntime({
    now: () => Date.now(),
    schedule: () => null,
    cancel: () => {},
    duty: {
      measure: at => encodeDutyAdvertisement(2, at),
      selfRank: () => 2,
      advertisements: () => [],
    },
    wire: { send: dutyWireSend },
    settings: () => ({ dutyGroups: ['g1'] }),
    contacts: () => [{ id: 'g1', isGroup: true, members: [{ id: 'self', pubB64: 'self-pub' }, { id: 'peer', pubB64: 'peer-pub' }] }],
    selfId: () => 'self',
    powerMode: () => runtime.effectiveMode(),
  });
  powerHooks.dutyRuntime = { requestRun: () => { powerHooks.dutyRequestRun(); dutyCore.requestRun(); }, start: () => dutyCore.start(), stop: () => dutyCore.stop() };
  powerHooks.dutyWireSend = dutyWireSend;
  const source = block + `
    _powerState.level = 0.95;
    function initMessenger() {
      ${powerDefaultsBlock}
      ${powerSettingsDeclLine}
      let _pollTimer = powerHooks.activeTimers ? 1 : null, _focusTimer = powerHooks.activeTimers ? 1 : null, _presenceTimer = powerHooks.activeTimers ? 1 : null,
        _presencePollTimer = powerHooks.activeTimers ? 1 : null, _netQualityTimer = powerHooks.activeTimers ? 1 : null,
        _deviceAlertsTimer = powerHooks.activeTimers ? 1 : null, _countdownTimers = { size: powerHooks.activeTimers ? 1 : 0 };
      const schedulePoll = () => powerHooks.schedulePoll(), startPresence = () => powerHooks.startPresence(),
        startPresencePolling = () => powerHooks.startPresencePolling(), refreshSignalPolls = () => powerHooks.refreshSignalPolls(),
        scheduleNetworkQuality = () => powerHooks.scheduleNetworkQuality(), _updateFocusBanner = () => powerHooks.updateFocus(),
        _scheduleDeviceAlerts = () => powerHooks.deviceAlertsRearm(), _rearmCountdowns = () => powerHooks.countdownsRearm(), _dutyRuntime = powerHooks.dutyRuntime,
        _groupCreate = { powerModeChanged: () => powerHooks.groupPowerModeChanged() },
        _idleLock = { powerModeChanged: () => powerHooks.idlePowerModeChanged() }, _expiry = { powerModeChanged: () => powerHooks.expiryPowerModeChanged() };
      ${powerSyncBlock}
      ${powerLoadSettingsBlock}
      ${powerSaveSettingsBlock}
      return {
        loadSettings,
        saveSettings,
        settings: () => _settings,
        storedMode: () => _settings.powerMode,
      };
    }
    return {
      initMessenger,
      effectiveMode: () => _effectivePowerMode(),
      floorMs: () => _powerPollFloorMs(),
      presenceOff: () => _powerPresenceOff(),
      setBattery: (level, charging = false) => { _powerState.level = level; _powerState.charging = charging; },
    };`;
  runtime = new Function(
    'MS', 'navigator', '_dbg', 'db', 'dbGet', 'dbPut', 'localStorage', 'document', 'powerHooks',
    source,
  )(
    { MIN: 60000 },
    battery ? { getBattery: async () => battery } : {},
    () => {},
    { objectStoreNames: { contains: () => true } },
    async () => storedSettings,
    async () => true,
    { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    { body: { classList: { contains: () => false } } },
    powerHooks,
  );
  runtime.powerHooks = powerHooks;
  return runtime;
}

function batteryEventSource(level = 0.95, charging = false) {
  const listeners = {};
  return {
    level,
    charging,
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    fire: (type) => { for (const fn of listeners[type] || []) fn(); },
  };
}

describe('power mode — production settings reachability', () => {
  it('keeps the power helpers outside initMessenger and the settings object inside it', () => {
    const effectiveAt = html.indexOf('function _effectivePowerMode()');
    const initAt = html.indexOf('async function initMessenger(dbName)');
    const settingsAt = html.indexOf(powerSettingsDeclLine, initAt);
    expect(effectiveAt).toBeGreaterThanOrEqual(0);
    expect(initAt).toBeGreaterThan(effectiveAt);
    expect(settingsAt).toBeGreaterThan(initAt);
    expect(html.slice(0, initAt)).not.toContain('let _settings =');
    expect(html.slice(initAt, settingsAt)).not.toMatch(/^}/m);
    expect(powerSettingsDeclLine).toMatch(/^ {2}let _settings /);
  });

  it('loads a persisted manual mode into the top-level power decision despite a full battery', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
    const account = runtime.initMessenger();
    expect(account.storedMode()).toBe('auto');
    expect(runtime.effectiveMode()).toBe('normal');

    await account.loadSettings();
    expect(account.storedMode()).toBe('emergency');
    expect(runtime.effectiveMode()).toBe('emergency');
    expect(runtime.floorMs()).toBe(600000);
    expect(runtime.presenceOff()).toBe(true);
  });

  it('applies a manual settings-panel write through the real saveSettings path', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' });
    const account = runtime.initMessenger();
    await account.loadSettings();

    account.settings().powerMode = 'saver';
    await account.saveSettings();
    expect(runtime.effectiveMode()).toBe('saver');
    expect(runtime.floorMs()).toBe(60000);
    expect(runtime.presenceOff()).toBe(true);

    account.settings().powerMode = 'normal';
    await account.saveSettings();
    expect(runtime.effectiveMode()).toBe('normal');
    expect(runtime.floorMs()).toBe(0);
    expect(runtime.presenceOff()).toBe(false);
  });

  it('passes a persisted manual mode to already-armed timer entries when loadSettings completes', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
    const account = runtime.initMessenger();
    const hooks = runtime.powerHooks;
    expect(hooks.schedulePoll).not.toHaveBeenCalled();
    expect(hooks.startPresence).not.toHaveBeenCalled();
    expect(hooks.startPresencePolling).not.toHaveBeenCalled();
    expect(hooks.refreshSignalPolls).not.toHaveBeenCalled();
    expect(hooks.scheduleNetworkQuality).not.toHaveBeenCalled();
    expect(hooks.updateFocus).not.toHaveBeenCalled();
    expect(hooks.dutyRequestRun).not.toHaveBeenCalled();
    expect(hooks.deviceAlertsRearm).not.toHaveBeenCalled();
    expect(hooks.countdownsRearm).not.toHaveBeenCalled();

    await account.loadSettings();
    expect(hooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(hooks.startPresence).toHaveBeenCalledTimes(1);
    expect(hooks.startPresencePolling).toHaveBeenCalledTimes(1);
    expect(hooks.refreshSignalPolls).toHaveBeenCalledTimes(1);
    expect(hooks.scheduleNetworkQuality).toHaveBeenCalledTimes(1);
    expect(hooks.updateFocus).toHaveBeenCalledTimes(1);
    expect(hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(hooks.deviceAlertsRearm).toHaveBeenCalledTimes(1);
    expect(hooks.countdownsRearm).toHaveBeenCalledTimes(1);
  });

  it('resynchronizes armed timer entries when a battery event crosses an auto-mode boundary', async () => {
    const battery = batteryEventSource(0.95);
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' }, { battery });
    const account = runtime.initMessenger();
    await account.loadSettings();
    await flushMicrotasks();
    expect(runtime.effectiveMode()).toBe('normal');
    const hooks = runtime.powerHooks;
    expect(hooks.schedulePoll).not.toHaveBeenCalled();
    expect(hooks.startPresence).not.toHaveBeenCalled();
    expect(hooks.startPresencePolling).not.toHaveBeenCalled();
    expect(hooks.refreshSignalPolls).not.toHaveBeenCalled();
    expect(hooks.scheduleNetworkQuality).not.toHaveBeenCalled();
    expect(hooks.updateFocus).not.toHaveBeenCalled();
    expect(hooks.dutyRequestRun).not.toHaveBeenCalled();
    expect(hooks.deviceAlertsRearm).not.toHaveBeenCalled();
    expect(hooks.countdownsRearm).not.toHaveBeenCalled();
    expect(hooks.groupPowerModeChanged).not.toHaveBeenCalled();
    expect(hooks.idlePowerModeChanged).not.toHaveBeenCalled();
    expect(hooks.expiryPowerModeChanged).not.toHaveBeenCalled();
    hooks.dutyRuntime.start();

    battery.level = 0.2;
    battery.fire('levelchange');
    expect(runtime.effectiveMode()).toBe('emergency');
    expect(runtime.floorMs()).toBe(600000);
    expect(hooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(hooks.startPresence).toHaveBeenCalledTimes(1);
    expect(hooks.startPresencePolling).toHaveBeenCalledTimes(1);
    expect(hooks.refreshSignalPolls).toHaveBeenCalledTimes(1);
    expect(hooks.scheduleNetworkQuality).toHaveBeenCalledTimes(1);
    expect(hooks.updateFocus).toHaveBeenCalledTimes(1);
    expect(hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(hooks.deviceAlertsRearm).toHaveBeenCalledTimes(1);
    expect(hooks.countdownsRearm).toHaveBeenCalledTimes(1);
    expect(hooks.groupPowerModeChanged).toHaveBeenCalledTimes(1);
    expect(hooks.idlePowerModeChanged).toHaveBeenCalledTimes(1);
    expect(hooks.expiryPowerModeChanged).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(hooks.dutyWireSend).toHaveBeenCalledTimes(1);
    expect(hooks.dutyWireSend.mock.calls[0][0].id).toBe('peer');
    hooks.dutyRuntime.stop();

    battery.level = 0.1;
    battery.fire('levelchange');
    expect(hooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(hooks.deviceAlertsRearm).toHaveBeenCalledTimes(1);
    expect(hooks.countdownsRearm).toHaveBeenCalledTimes(1);
    expect(hooks.groupPowerModeChanged).toHaveBeenCalledTimes(1);
    expect(hooks.idlePowerModeChanged).toHaveBeenCalledTimes(1);
    expect(hooks.expiryPowerModeChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps the legacy manual-mode resync even when the effective tier is unchanged', async () => {
    const battery = batteryEventSource(0.95);
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' }, { battery });
    const account = runtime.initMessenger();
    await account.loadSettings();
    await flushMicrotasks();
    expect(runtime.effectiveMode()).toBe('normal');

    account.settings().powerMode = 'normal';
    await account.saveSettings();
    expect(runtime.effectiveMode()).toBe('normal');
    expect(runtime.powerHooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.dutyRequestRun).toHaveBeenCalledTimes(1);
  });

  it('does not start absent timer chains when settings load before the live-session timers', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'emergency' }, { activeTimers: false });
    const account = runtime.initMessenger();
    await account.loadSettings();
    expect(runtime.powerHooks.schedulePoll).not.toHaveBeenCalled();
    expect(runtime.powerHooks.startPresence).not.toHaveBeenCalled();
    expect(runtime.powerHooks.startPresencePolling).not.toHaveBeenCalled();
    expect(runtime.powerHooks.scheduleNetworkQuality).not.toHaveBeenCalled();
    expect(runtime.powerHooks.refreshSignalPolls).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.updateFocus).not.toHaveBeenCalled();
    expect(runtime.powerHooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.deviceAlertsRearm).not.toHaveBeenCalled();
    expect(runtime.powerHooks.countdownsRearm).not.toHaveBeenCalled();
  });

  it('defers the requested duty pass until the runtime starts, then sends through the live emergency gate', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'emergency' }, { activeTimers: false });
    const account = runtime.initMessenger();
    await account.loadSettings();
    await flushMicrotasks();
    expect(runtime.powerHooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.dutyWireSend).not.toHaveBeenCalled();

    runtime.powerHooks.dutyRuntime.start();
    await flushMicrotasks();
    expect(runtime.powerHooks.dutyWireSend).toHaveBeenCalledTimes(1);
    runtime.powerHooks.dutyRuntime.stop();
  });

  it('resynchronizes timer entries in the same saveSettings invocation, before its first await', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' });
    const account = runtime.initMessenger();
    await account.loadSettings();

    account.settings().powerMode = 'emergency';
    const pending = account.saveSettings();
    expect(runtime.powerHooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.startPresence).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.startPresencePolling).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.refreshSignalPolls).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.scheduleNetworkQuality).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.updateFocus).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.deviceAlertsRearm).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.countdownsRearm).toHaveBeenCalledTimes(1);
    await pending;
  });


  it('turning powerMode to emergency reaches the real duty runtime pass and sends one advertisement', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' }, { activeTimers: false });
    const account = runtime.initMessenger();
    await account.loadSettings();
    runtime.powerHooks.dutyRuntime.start();

    account.settings().powerMode = 'emergency';
    const pending = account.saveSettings();
    await flushMicrotasks();

    expect(runtime.powerHooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.dutyWireSend).toHaveBeenCalledTimes(1);
    expect(runtime.powerHooks.dutyWireSend.mock.calls[0][0].id).toBe('peer');
    expect(runtime.powerHooks.dutyWireSend.mock.calls[0][1]).toMatchObject({ r: 2 });
    await pending;
    runtime.powerHooks.dutyRuntime.stop();
  });

  it('does not use an unrelated save as a battery-mode reschedule in auto mode', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'auto' });
    const account = runtime.initMessenger();
    await account.loadSettings();
    runtime.setBattery(0.1);
    expect(runtime.effectiveMode()).toBe('emergency');

    account.settings().sound = false;
    await account.saveSettings();
    expect(runtime.powerHooks.schedulePoll).not.toHaveBeenCalled();
    expect(runtime.powerHooks.startPresence).not.toHaveBeenCalled();
    expect(runtime.powerHooks.startPresencePolling).not.toHaveBeenCalled();
    expect(runtime.powerHooks.refreshSignalPolls).not.toHaveBeenCalled();
    expect(runtime.powerHooks.scheduleNetworkQuality).not.toHaveBeenCalled();
    expect(runtime.powerHooks.updateFocus).not.toHaveBeenCalled();
    expect(runtime.powerHooks.dutyRequestRun).not.toHaveBeenCalled();
    expect(runtime.powerHooks.deviceAlertsRearm).not.toHaveBeenCalled();
    expect(runtime.powerHooks.countdownsRearm).not.toHaveBeenCalled();
    expect(runtime.floorMs()).toBe(600000);
  });

  it('does not leak the previous account manual mode into a replacement account before load', async () => {
    const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
    const first = runtime.initMessenger();
    await first.loadSettings();
    expect(runtime.effectiveMode()).toBe('emergency');

    const replacement = runtime.initMessenger();
    expect(replacement.storedMode()).toBe('auto');
    expect(runtime.effectiveMode()).toBe('normal');
    expect(runtime.floorMs()).toBe(0);
  });
});


describe('power mode — production-scope module timer re-arm', () => {
  function useRealTimers(cleanup) {
    try { cleanup?.(); } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  }

  it('re-arms a live group member poll through the real saveSettings power-mode path', async () => {
    vi.useFakeTimers();
    let stopped = false;
    try {
      const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
      const account = runtime.initMessenger();
      const groupId = 'g_rearm';
      const postAPIRaw = vi.fn(async () => ({ ok: true, json: async () => ({ members: [] }) }));
      const groupCreate = createGroupCreate({
        hasApi: () => true,
        postAPIRaw,
        dbGet: vi.fn(async () => ({ id: groupId, members: [{ id: 'self' }] })),
        pushInterval: () => {},
        minMs: () => 60000,
        myId: () => 'self',
        powerOff: () => runtime.presenceOff(),
        powerFloorMs: () => runtime.floorMs(),
        dbg: vi.fn(),
      });
      runtime.powerHooks.groupPowerModeChanged.mockImplementation(() => groupCreate.powerModeChanged?.());
      await account.loadSettings();
      runtime.powerHooks.groupPowerModeChanged.mockClear();

      groupCreate.startGroupMemberPoll('token-rearm', groupId);
      await vi.advanceTimersByTimeAsync(60000);
      expect(postAPIRaw).not.toHaveBeenCalled();

      account.settings().powerMode = 'normal';
      const pending = account.saveSettings();
      expect(runtime.powerHooks.groupPowerModeChanged).toHaveBeenCalledTimes(1);
      await pending;

      await vi.advanceTimersByTimeAsync(4999);
      expect(postAPIRaw).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(postAPIRaw).toHaveBeenCalledTimes(1);
      expect(postAPIRaw).toHaveBeenLastCalledWith('/group/info', { token: 'token-rearm' });
      stopped = true;
    } finally {
      useRealTimers();
    }
  });

  it('re-arms the vault idle lock through the real saveSettings power-mode path', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    try {
      const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
      const account = runtime.initMessenger();
      const values = new Map([['brz-vault-idle-lock', '1']]);
      let blocked = false;
      const vault = {
        enabled: () => true,
        isBlocked: () => blocked,
        assert: () => { if (blocked) throw new Error('blocked'); },
        lock: vi.fn(async () => { blocked = true; }),
      };
      const idleLock = createIdleLock({
        vault,
        storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) },
        target: new EventTarget(),
        document: new EventTarget(),
        signal: ac.signal,
        MS: { SEC: 1000, MIN: 60000 },
        powerFloor: () => runtime.floorMs(),
        dbg: vi.fn(),
        channel: null,
      });
      runtime.powerHooks.idlePowerModeChanged.mockImplementation(() => idleLock?.powerModeChanged?.());
      await account.loadSettings();
      runtime.powerHooks.idlePowerModeChanged.mockClear();

      await vi.advanceTimersByTimeAsync(30000);
      expect(vault.lock).not.toHaveBeenCalled();
      account.settings().powerMode = 'normal';
      const pending = account.saveSettings();
      expect(runtime.powerHooks.idlePowerModeChanged).toHaveBeenCalledTimes(1);
      await pending;

      await vi.advanceTimersByTimeAsync(29999);
      expect(vault.lock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(vault.lock).toHaveBeenCalledTimes(1);
    } finally {
      ac.abort();
      useRealTimers();
    }
  });

  it('re-arms the disappearing-message sweep through the real saveSettings power-mode path', async () => {
    vi.useFakeTimers();
    let expiry;
    try {
      const runtime = productionPowerScopeHarness({ powerMode: 'emergency' });
      const account = runtime.initMessenger();
      const all = vi.fn(async () => []);
      expiry = createDisappearing({
        db: null,
        dom: () => null,
        document: { querySelectorAll: () => [] },
        ms: { SEC: 1000 },
        now: () => Date.now(),
        myId: () => 'self',
        active: () => null,
        blocked: () => false,
        idle: () => runtime.presenceOff(),
        all,
        del: vi.fn(async () => true),
        contacts: vi.fn(async () => []),
        pruneTransfers: vi.fn(),
        render: vi.fn(),
        dbg: vi.fn(),
        checkMs: 10000,
        floor: () => runtime.floorMs(),
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: handle => clearTimeout(handle),
      });
      runtime.powerHooks.expiryPowerModeChanged.mockImplementation(() => expiry.powerModeChanged?.());
      expiry.start();
      await account.loadSettings();
      runtime.powerHooks.expiryPowerModeChanged.mockClear();

      await vi.advanceTimersByTimeAsync(60000);
      expect(all).not.toHaveBeenCalled();
      account.settings().powerMode = 'normal';
      const pending = account.saveSettings();
      expect(runtime.powerHooks.expiryPowerModeChanged).toHaveBeenCalledTimes(1);
      await pending;

      await vi.advanceTimersByTimeAsync(9999);
      expect(all).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(all).toHaveBeenCalledTimes(1);
    } finally {
      useRealTimers(() => expiry?.clear());
    }
  });
});

describe('power mode — phase-aligned polling windows', () => {
  it('returns the full interval when now is exactly on a 10-minute boundary', () => {
    const p = harness();
    expect(p._powerWindowDelayMs(600000, 600000)).toBe(600000);
  });
  it('returns the remainder to the next 10-minute boundary mid-window', () => {
    const p = harness();
    expect(p._powerWindowDelayMs(600000, 600000 + 12345)).toBe(600000 - 12345);
  });
  it('follows the same boundary rule for a one-minute interval', () => {
    const p = harness();
    expect(p._powerWindowDelayMs(60000, 60000)).toBe(60000);
    expect(p._powerWindowDelayMs(60000, 60000 + 12345)).toBe(60000 - 12345);
  });
  it('returns zero unchanged when there is no interval', () => {
    const p = harness();
    expect(p._powerWindowDelayMs(0, 12345)).toBe(0);
  });
  it('uses the window delay when schedulePoll has a power floor', () => {
    expect(html).toContain('_powerWindowDelayMs(interval, Date.now())');
  });
});

// The presence CHECK is listening, not sending, so the same power gate applies.
// Slice the deployed polling loop and drive it with the real power-mode helpers.
const pollingBlock = slice('  function startPresencePolling() {', '\n  startPresencePolling();');
const createPolling = new Function(
  'API', 'dbGetAll', 'peers', '_presenceCache', '_lastSeenCache', 'renderContacts', 'postAPIRaw', '_dbg', '_devRegTs',
  '_attribDevCache', 'deliverPeerRelayQueue', 'connectPeer', 'CONFIG', '_intervals',
  'setInterval', 'setTimeout', 'clearTimeout', '_powerPresenceOff', '_powerPollFloorMs',
  'let _presencePollTimer = null, _presencePollGen = 0;\n' + pollingBlock + '\nreturn startPresencePolling;');

function presenceHarness(settings) {
  const power = create({ MIN: 60000 }, settings, {}, () => {});
  const postAPIRaw = vi.fn(async () => ({ ok: true, json: async () => ({ online: { c1: true } }) }));
  const dbGetAll = vi.fn(async () => [{ id: 'c1', pubB64: 'pub1', isGroup: false }]);
  const timers = [];
  const cleared = [];
  const renderContacts = vi.fn();
  const start = createPolling(
    'https://api.test',
    dbGetAll,
    {},
    {},
    {},
    renderContacts,
    postAPIRaw,
    () => {},
    {},
    new Map(),
    () => {},
    () => {},
    { PRESENCE_INTERVAL_MS: 30000 },
    [],
    (fn, ms) => { timers.push({ fn, ms, type: 'interval' }); return timers.length; },
    (fn, ms) => { timers.push({ fn, ms, type: 'timeout' }); return timers.length; },
    (id) => { cleared.push(id); },
    power._powerPresenceOff,
    power._powerPollFloorMs,
  );
  start();
  return { postAPIRaw, dbGetAll, renderContacts, timers, cleared, start };
}
async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('power mode — presence checks', () => {
  it('skips the /presence request in saver and emergency, then resumes live in normal', async () => {
    const settings = { powerMode: 'saver' };
    const h = presenceHarness(settings);
    await flushMicrotasks();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(60000);
    // The pre-fix request-only gate still read IndexedDB and re-rendered in saver;
    // presence polling must now return before every one of those side effects.
    expect(h.dbGetAll).not.toHaveBeenCalled();
    expect(h.renderContacts).not.toHaveBeenCalled();
    expect(h.postAPIRaw).not.toHaveBeenCalled();

    await h.timers[0].fn();
    expect(h.dbGetAll).not.toHaveBeenCalled();
    expect(h.renderContacts).not.toHaveBeenCalled();
    expect(h.postAPIRaw).not.toHaveBeenCalled();

    settings.powerMode = 'normal';
    await h.timers.at(-1).fn();
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    expect(h.postAPIRaw).toHaveBeenLastCalledWith('/presence', { ids: ['c1'], check: true });
    const dbCallsInNormal = h.dbGetAll.mock.calls.length;
    const renderCallsInNormal = h.renderContacts.mock.calls.length;

    settings.powerMode = 'emergency';
    await h.timers.at(-1).fn();
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    expect(h.dbGetAll).toHaveBeenCalledTimes(dbCallsInNormal);
    expect(h.renderContacts).toHaveBeenCalledTimes(renderCallsInNormal);
  });

  it('keeps the immediate check in normal mode', async () => {
    const h = presenceHarness({ powerMode: 'normal' });
    await flushMicrotasks();
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    expect(h.postAPIRaw).toHaveBeenLastCalledWith('/presence', { ids: ['c1'], check: true });
  });

  it.each([
    ['normal', 30000],
    ['saver', 60000],
    ['emergency', 600000],
  ])('schedules the first tick in %s mode at %i ms', async (mode, ms) => {
    const h = presenceHarness({ powerMode: mode });
    await flushMicrotasks();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(ms);
    expect(h.timers[0].type).toBe('timeout');
  });

  it('reschedules through emergency and re-evaluates back down to normal', async () => {
    const settings = { powerMode: 'emergency' };
    const h = presenceHarness(settings);
    await flushMicrotasks();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);

    await h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();

    settings.powerMode = 'normal';
    await h.timers[1].fn();
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(30000);
  });

  it('keeps the chain alive when a poll tick throws', async () => {
    const h = presenceHarness({ powerMode: 'normal' });
    await flushMicrotasks();
    h.dbGetAll.mockRejectedValueOnce(Error('idb unavailable'));
    await h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(30000);
  });

  it('restarts an armed chain immediately through the existing start entry when power returns to normal', async () => {
    const settings = { powerMode: 'emergency' };
    const h = presenceHarness(settings);
    await flushMicrotasks();
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);

    settings.powerMode = 'normal';
    h.start();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(30000);
    await flushMicrotasks();
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);

    // A timeout callback that was already in flight when the restart happened
    // belongs to the old generation and must not arm a parallel chain.
    await h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
  });

  it('restarts an armed chain into the emergency floor and applies the gate before the next tick', async () => {
    const settings = { powerMode: 'normal' };
    const h = presenceHarness(settings);
    await flushMicrotasks();
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    h.postAPIRaw.mockClear();

    settings.powerMode = 'emergency';
    h.start();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);
    await flushMicrotasks();
    expect(h.postAPIRaw).not.toHaveBeenCalled();
  });

  it('clears the chain timer explicitly on account switch', () => {
    const cleanup = slice('_messengerCleanup = () => {', '\n      // Discard this account');
    expect(cleanup).toContain('if (_presencePollTimer) { clearTimeout(_presencePollTimer); _presencePollTimer = null; }');
  });
});

const networkBlock = slice('  // ===== v3.3: Network quality tracking =====', '\n  // ===== Share ID');
const createNetworkQuality = new Function(
  'API', '_isOffline', 'fetchT', '_DOM', 'activeContact', 'peers',
  'setTimeout', 'clearTimeout', 'MS', '_powerPresenceOff', '_powerPollFloorMs',
  networkBlock + '\nreturn { measure: measureNetworkQuality, reschedule: scheduleNetworkQuality, setActiveContact: c => { activeContact = c; } };');

function networkHarness(settings) {
  const power = create({ MIN: 60000 }, settings, {}, () => {});
  const fetchT = vi.fn(async () => ({ ok: true }));
  const timers = [];
  const cleared = [];
  const probe = createNetworkQuality(
    'https://api.test',
    false,
    fetchT,
    { get: () => null },
    null,
    {},
    (fn, ms) => { timers.push({ fn, ms, type: 'timeout' }); return timers.length; },
    (id) => { cleared.push(id); },
    { MIN: 60000 },
    power._powerPresenceOff,
    power._powerPollFloorMs,
  );
  return { fetchT, timers, cleared, ...probe };
}

describe('power mode — network quality probe', () => {
  it.each([
    ['normal', 60000],
    ['saver', 60000],
    ['emergency', 600000],
  ])('schedules the first periodic tick in %s mode at %i ms', (mode, ms) => {
    const h = networkHarness({ powerMode: mode });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(ms);
    expect(h.timers[0].type).toBe('timeout');
  });

  it('re-evaluates the power floor when the mode changes between cycles', () => {
    const settings = { powerMode: 'emergency' };
    const h = networkHarness(settings);
    expect(h.timers[0].ms).toBe(600000);

    h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);

    settings.powerMode = 'normal';
    h.timers[1].fn();
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(60000);
  });

  it('does not fetch on a periodic tick while no conversation is open, even in normal mode', async () => {
    const h = networkHarness({ powerMode: 'normal' });
    h.timers[0].fn();
    await flushMicrotasks();
    expect(h.fetchT).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(2);
  });

  it('fetches on a periodic tick in normal mode when a conversation is open', async () => {
    const h = networkHarness({ powerMode: 'normal' });
    h.setActiveContact({ pubB64: 'pub1' });
    h.timers[0].fn();
    await flushMicrotasks();
    expect(h.fetchT).toHaveBeenCalledTimes(1);
    expect(h.fetchT.mock.calls[0][0]).toBe('https://api.test/health');
    expect(h.timers).toHaveLength(2);
  });

  it.each(['saver', 'emergency'])('does not fetch on a periodic tick in %s mode even when a conversation is open', async (mode) => {
    const h = networkHarness({ powerMode: mode });
    h.setActiveContact({ pubB64: 'pub1' });
    h.timers[0].fn();
    await flushMicrotasks();
    expect(h.fetchT).not.toHaveBeenCalled();
    expect(h.timers).toHaveLength(2);
  });

  it('keeps direct measureNetworkQuality calls live without the periodic gates', async () => {
    const h = networkHarness({ powerMode: 'emergency' });
    await h.measure();
    expect(h.fetchT).toHaveBeenCalledTimes(1);
    expect(h.fetchT.mock.calls[0][0]).toBe('https://api.test/health');
  });

  it('re-arms an already-scheduled probe immediately through the existing reschedule entry', () => {
    const settings = { powerMode: 'emergency' };
    const h = networkHarness(settings);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);

    settings.powerMode = 'normal';
    h.reschedule();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(60000);

    settings.powerMode = 'emergency';
    h.reschedule();
    expect(h.cleared).toEqual([1, 2]);
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(600000);
  });

  it('clears the chain timer explicitly on account switch', () => {
    const cleanup = slice('_messengerCleanup = () => {', '\n      // Discard this account');
    expect(cleanup).toContain('if (_netQualityTimer) { clearTimeout(_netQualityTimer); _netQualityTimer = null; }');
  });
});

const signalPollBlock = slice('  function startSignalPoll(', '\n  async function connectPeer(');
function signalPollHarness(floor, poll = vi.fn(async () => false)) {
  const floorFn = typeof floor === 'function' ? floor : () => floor;
  const start = new Function('MS', '_dbg', '_powerPollFloorMs',
    signalPollBlock + '\nreturn startSignalPoll;')({ SEC: 1000, MIN: 60000 }, () => {}, floorFn);
  return { controller: start(poll, () => false), poll };
}

describe('power mode — signal poll discovery floor', () => {
  it('holds the not-connected discovery loop at the floor instead of the backoff cadence', async () => {
    vi.useFakeTimers();
    try {
      const h = signalPollHarness(600000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(58000);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(541999);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.poll).toHaveBeenCalledTimes(2);
      h.controller.stop();
    } finally { vi.useRealTimers(); }
  });

  it('keeps the two-second active discovery cadence when the floor is zero', async () => {
    vi.useFakeTimers();
    try {
      const h = signalPollHarness(0, vi.fn(async () => true));
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.poll).toHaveBeenCalledTimes(2);
      h.controller.stop();
    } finally { vi.useRealTimers(); }
  });

  it('keeps wake immediate while a floor is set', async () => {
    vi.useFakeTimers();
    try {
      const h = signalPollHarness(600000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.poll).toHaveBeenCalledTimes(1);
      h.controller.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.poll).toHaveBeenCalledTimes(2);
      h.controller.stop();
    } finally { vi.useRealTimers(); }
  });

  it('applies the floor to a failed not-connected retry but not to a connected retry', async () => {
    vi.useFakeTimers();
    try {
      const offline = signalPollHarness(600000, vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(false));
      await vi.advanceTimersByTimeAsync(2000);
      expect(offline.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(58000);
      expect(offline.poll).toHaveBeenCalledTimes(1);
      offline.controller.stop();

      const connected = signalPollHarness(600000, vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(false));
      connected.controller.setConnected(true);
      await vi.advanceTimersByTimeAsync(15000);
      expect(connected.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(connected.poll).toHaveBeenCalledTimes(2);
      connected.controller.stop();
    } finally { vi.useRealTimers(); }
  });

  it('refresh re-arms a sleeping discovery timer in both power-floor directions', async () => {
    vi.useFakeTimers();
    try {
      const floor = { ms: 0 };
      const h = signalPollHarness(() => floor.ms);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.poll).toHaveBeenCalledTimes(1);

      floor.ms = 600000;
      h.controller.refresh();
      await vi.advanceTimersByTimeAsync(4000);
      expect(h.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(596000);
      expect(h.poll).toHaveBeenCalledTimes(2);

      floor.ms = 0;
      h.controller.refresh();
      await vi.advanceTimersByTimeAsync(7999);
      expect(h.poll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.poll).toHaveBeenCalledTimes(3);
      h.controller.stop();
    } finally { vi.useRealTimers(); }
  });
});


function lineContaining(needle) {
  const at = html.indexOf(needle);
  if (at < 0) throw Error('device-alerts registration moved');
  const start = html.lastIndexOf('\n', at) + 1;
  const end = html.indexOf('\n', at);
  return html.slice(start, end < 0 ? undefined : end).trim();
}
function functionSource(needle) {
  const at = html.indexOf(needle);
  if (at < 0) throw Error('timer function moved');
  const open = html.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) return html.slice(at, i + 1).trim();
  }
  throw Error('timer function is unterminated');
}

// The device-alerts check is periodic network work, so its timer must both honour
// the power gate and stop waking the device merely to evaluate that gate. Extract
// the deployed registration verbatim and drive its self-rescheduling chain with
// the real power-mode helpers.
const deviceAlertsRegistration = slice('    _deviceAlerts?.check();', '\n    await _contactVerify.migrate();').trim();
const deviceAlertsSchedule = functionSource('function _scheduleDeviceAlerts()');
const runDeviceAlertsRegistration = new Function(
  '_deviceAlerts', '_intervals', 'setInterval', 'setTimeout', 'clearTimeout', 'MS', '_powerPresenceOff', '_powerPollFloorMs',
  'let _deviceAlertsTimer = null, _deviceAlertsGen = 0;\n' + deviceAlertsSchedule + '\n' + deviceAlertsRegistration + '\nreturn { pendingTimer: () => _deviceAlertsTimer, generation: () => _deviceAlertsGen, rearm: _scheduleDeviceAlerts };');

function deviceAlertsHarness(settings) {
  const power = create({ MIN: 60000 }, settings, {}, () => {});
  const check = vi.fn();
  const timers = [];
  const cleared = [];
  const intervals = [];
  const registration = runDeviceAlertsRegistration(
    { check },
    intervals,
    (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    (id) => { cleared.push(id); },
    { MIN: 60000 },
    power._powerPresenceOff,
    power._powerPollFloorMs,
  );
  return { check, timers, cleared, intervals, registration };
}

describe('power mode — device alerts check', () => {
  it.each([
    ['normal', 60000],
    ['saver', 60000],
    ['emergency', 600000],
  ])('starts immediately and schedules the first tick in %s mode at %i ms', (mode, ms) => {
    const h = deviceAlertsHarness({ powerMode: mode });
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(ms);
    expect(h.registration.pendingTimer()).toBe(1);
    expect(h.intervals).toHaveLength(0);
  });

  it('skips the check but still reschedules at the emergency floor, then re-evaluates live in normal mode', () => {
    const settings = { powerMode: 'emergency' };
    const h = deviceAlertsHarness(settings);
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(h.timers[0].ms).toBe(600000);

    h.timers[0].fn();
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);
    expect(h.registration.pendingTimer()).toBe(2);

    settings.powerMode = 'normal';
    h.timers[1].fn();
    expect(h.check).toHaveBeenCalledTimes(2);
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(60000);
    expect(h.registration.pendingTimer()).toBe(3);

    settings.powerMode = 'saver';
    h.timers[2].fn();
    expect(h.check).toHaveBeenCalledTimes(2);
    expect(h.timers).toHaveLength(4);
    expect(h.timers[3].ms).toBe(60000);
    expect(h.registration.pendingTimer()).toBe(4);
  });

  it('keeps the chain alive when the check throws', () => {
    const h = deviceAlertsHarness({ powerMode: 'normal' });
    h.check.mockImplementationOnce(() => { throw Error('device alerts boom'); });
    expect(() => h.timers[0].fn()).toThrow('device alerts boom');
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(60000);
    expect(h.registration.pendingTimer()).toBe(2);

    h.timers[1].fn();
    expect(h.check).toHaveBeenCalledTimes(3);
    expect(h.timers).toHaveLength(3);
  });

  it('keeps the immediate session-start call direct, ungated, and ahead of the timer entry', () => {
    const directCall = deviceAlertsRegistration.indexOf('_deviceAlerts?.check();');
    const scheduleCall = deviceAlertsRegistration.indexOf('_scheduleDeviceAlerts();');
    const firstStatement = deviceAlertsRegistration.split('\n', 1)[0];
    expect(directCall).toBe(0);
    expect(scheduleCall).toBeGreaterThan(directCall);
    expect(deviceAlertsSchedule).toContain('setTimeout(');
    expect(firstStatement).toBe('_deviceAlerts?.check();');
    expect(firstStatement).not.toContain('_powerPresenceOff');
    expect(deviceAlertsRegistration).not.toContain('setInterval(');
    expect(deviceAlertsRegistration).not.toContain('_intervals');

    const h = deviceAlertsHarness({ powerMode: 'emergency' });
    expect(h.check).toHaveBeenCalledTimes(1);
  });

  it('re-arms a pending chain immediately in both floor directions through the schedule entry', () => {
    const settings = { powerMode: 'emergency' };
    const h = deviceAlertsHarness(settings);
    expect(h.timers[0].ms).toBe(600000);
    expect(h.registration.generation()).toBe(1);

    settings.powerMode = 'normal';
    h.registration.rearm();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(60000);
    expect(h.registration.pendingTimer()).toBe(2);
    expect(h.registration.generation()).toBe(2);

    settings.powerMode = 'emergency';
    h.registration.rearm();
    expect(h.cleared).toEqual([1, 2]);
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(600000);
    expect(h.registration.pendingTimer()).toBe(3);
    expect(h.registration.generation()).toBe(3);
  });

  it('does not arm a parallel chain when an old tick fires after a power-mode re-arm', () => {
    const settings = { powerMode: 'emergency' };
    const h = deviceAlertsHarness(settings);

    settings.powerMode = 'normal';
    h.registration.rearm();
    expect(h.timers).toHaveLength(2);

    h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.registration.pendingTimer()).toBe(2);
    expect(h.registration.generation()).toBe(2);
  });

  it('clears the pending chain explicitly in messenger cleanup', () => {
    const cleanupBlock = slice('  function _registerMessengerCleanup() {', '\n  async function _startLiveSession()');
    expect(cleanupBlock).toContain('if (_deviceAlertsTimer) { clearTimeout(_deviceAlertsTimer); _deviceAlertsTimer = null; }');
    expect(cleanupBlock).toContain('++_deviceAlertsGen;');
  });
});

// The disappearing-message cleanup is local periodic work, but it still wakes the
// CPU and scans the whole message store. Slice the deployed registration verbatim
// and drive its self-rescheduling chain with the real power-mode helpers.

function disappearHarness(settings, rows = []) {
  const power = create({ MIN: 60000 }, settings, {}, () => {}), timers = [];
  const all = vi.fn(async () => rows), del = vi.fn(), dbg = vi.fn(), cancel = vi.fn();
  const policy = createDisappearing({
    dom: () => null, document: { querySelectorAll: () => [] }, ms: { SEC: 1000 }, now: Date.now,
    all, del, contacts: async () => [], blocked: () => false, idle: power._powerPresenceOff, dbg,
    clearReply() {}, pruneTransfers() {}, render() {}, checkMs: 10000, floor: power._powerPollFloorMs,
    schedule: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, cancel,
  });
  policy.start();
  return { timers, all, del, policy, dbg, cancel };
}
describe('power mode — disappearing message cleanup', () => {
  it.each([['normal', 10000], ['saver', 60000], ['emergency', 600000]])('schedules the first tick in %s mode at %i ms', (mode, ms) => {
    const h = disappearHarness({ powerMode: mode });
    expect(h.timers[0].ms).toBe(ms); expect(h.all).not.toHaveBeenCalled();
  });
  it.each(['saver', 'emergency'])('defers disk scans in %s mode without stopping the chain', async mode => {
    const h = disappearHarness({ powerMode: mode });
    await h.timers[0].fn(); await h.timers[1].fn();
    expect(h.timers).toHaveLength(3); expect(h.all).not.toHaveBeenCalled();
  });
  it('re-evaluates the power gate and floor on each tick', async () => {
    const settings = { powerMode: 'emergency' }, h = disappearHarness(settings);
    await h.timers[0].fn(); expect(h.all).not.toHaveBeenCalled();
    settings.powerMode = 'normal'; await h.timers[1].fn();
    expect(h.all).toHaveBeenCalledOnce(); expect(h.timers[2].ms).toBe(10000);
  });
  it('deletes only expired content in normal mode', async () => {
    const h = disappearHarness({ powerMode: 'normal' }, [{ msgId: 'expired', disappearAt: Date.now() - 1 }, { msgId: 'live', disappearAt: Date.now() + 60000 }, { msgId: 'plain' }]);
    await h.timers[0].fn(); expect(h.del).toHaveBeenCalledOnce(); expect(h.del).toHaveBeenCalledWith('expired');
  });
  it('keeps the chain alive after an adapter failure and cancels on account cleanup', async () => {
    const h = disappearHarness({ powerMode: 'normal' });
    h.all.mockRejectedValueOnce(new Error('storage'));
    await h.timers[0].fn(); expect(h.dbg).toHaveBeenCalled(); expect(h.timers[1].ms).toBe(10000);
    h.policy.clear(); expect(h.cancel).toHaveBeenCalledWith(2);
    expect(html).toContain('_expiry?.clear(); _files?.clear();');
  });
});


describe('power mode — group member poll', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function groupPollHarness(powerOff, powerFloorMs) {
    const groupId = 'g_test';
    const postAPIRaw = vi.fn(() => ({ ok: true, json: async () => ({ members: [] }) }));
    const delays = [];
    const deps = {
      hasApi: () => true,
      postAPIRaw,
      dbGet: async () => ({ id: groupId, members: [{ id: 'me' }] }),
      pushInterval: () => {},
      minMs: () => 60000,
      myId: () => 'me',
      dbg: () => {},
    };
    if (powerOff) deps.powerOff = powerOff;
    if (powerFloorMs) deps.powerFloorMs = powerFloorMs;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      delays.push(ms);
      return originalSetTimeout(fn, ms, ...args);
    };
    try {
      createGroupCreate(deps).startGroupMemberPoll('token123', groupId);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    return { postAPIRaw, delays };
  }

  it('never calls /group/info while power mode keeps background presence off', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness(() => true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
  });

  it('calls /group/info on the normal tick when power is on', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness(() => false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.postAPIRaw).toHaveBeenCalledWith('/group/info', { token: 'token123' });
  });

  it('keeps polling when the optional powerOff dep is absent', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.postAPIRaw).toHaveBeenCalledWith('/group/info', { token: 'token123' });
  });

  it('schedules the first wake at the saver floor while the power gate stays on', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness(() => true, () => 60000);
    expect(h.delays[0]).toBe(60000);
    await vi.advanceTimersByTimeAsync(20000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
  });

  it('waits for the saver floor before the first /group/info call when power is on', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness(() => false, () => 60000);
    expect(h.delays[0]).toBe(60000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40000);
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    expect(h.postAPIRaw).toHaveBeenCalledWith('/group/info', { token: 'token123' });
  });

  it('waits for the emergency floor before the first /group/info call', async () => {
    vi.useFakeTimers();
    const h = groupPollHarness(() => false, () => 600000);
    expect(h.delays[0]).toBe(600000);
    await vi.advanceTimersByTimeAsync(60000);
    expect(h.postAPIRaw).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(540000);
    expect(h.postAPIRaw).toHaveBeenCalledTimes(1);
    expect(h.postAPIRaw).toHaveBeenCalledWith('/group/info', { token: 'token123' });
  });

  it('wires the deployed power-presence gate and poll floor into the group-create deps', () => {
    const depsBlock = slice('globalThis.__breezeGroupCreate?.createGroupCreate({', '\n  });');
    expect(depsBlock).toContain('powerOff: () => _powerPresenceOff()');
    expect(depsBlock).toContain('hasApi: () => (globalThis.__brzApiReady?.() ?? !!API), powerOff: () => _powerPresenceOff(), powerFloorMs: () => _powerPollFloorMs(),');
  });
});

// The focus-mode countdown banner is display-only — expiry is enforced by the
// _focusActive() timestamp checks in _shouldAlert, not by this timer — so its
// self-rescheduling setTimeout chain is pure wake cost. Extract the deployed
// _updateFocusBanner verbatim and drive it with a controllable power floor.
const focusBannerBlock = slice('  function _updateFocusBanner() {', '\n\n  // ═══ Quiet messenger');

function focusBannerHarness(floor) {
  const floorFn = typeof floor === 'function' ? floor : () => floor;
  const state = { active: true };
  const timers = [];
  const cleared = [];
  const bar = {
    classList: { add: vi.fn(), remove: vi.fn() },
    textContent: '',
    onclick: null,
  };
  const run = new Function(
    '_DOM', '_focusActive', '_settings', '_focusRemainingMin', 't', 'MS',
    'setTimeout', 'clearTimeout', 'saveSettings', 'showToast', '_powerPollFloorMs',
    'let _focusTimer = null;\n' + focusBannerBlock + '\nreturn { update: _updateFocusBanner };',
  );
  const { update } = run(
    { get: () => bar },
    () => state.active,
    { focusStrict: false, focusUntil: 0 },
    () => 42,
    (key) => key,
    { MIN: 60000 },
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    (id) => { cleared.push(id); },
    async () => {},
    () => {},
    floorFn,
  );
  update();
  return { state, timers, cleared, bar, update };
}

describe('power mode — focus banner countdown floor', () => {
  it('reschedules every minute in normal mode (floor 0)', () => {
    const h = focusBannerHarness(0);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(60000);
  });

  it('reschedules every minute in saver mode (floor MS.MIN)', () => {
    const h = focusBannerHarness(60000);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(60000);
  });

  it('stretches the reschedule to ten minutes in emergency mode', () => {
    const h = focusBannerHarness(600000);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);
  });

  it('keeps the chain alive in emergency mode — the timer is rescheduled, not skipped', () => {
    const h = focusBannerHarness(600000);
    expect(h.timers).toHaveLength(1);
    expect(typeof h.timers[0].fn).toBe('function');
    h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);
  });

  it('re-invoking the existing banner update entry re-arms the pending countdown in both floor directions', () => {
    const floor = { ms: 600000 };
    const h = focusBannerHarness(() => floor.ms);
    expect(h.timers[0].ms).toBe(600000);

    floor.ms = 0;
    h.update();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(60000);

    floor.ms = 600000;
    h.update();
    expect(h.cleared).toEqual([1, 2]);
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(600000);
  });

  it('schedules no timer and deactivates the banner when focus is inactive', () => {
    const h = focusBannerHarness(600000);
    expect(h.timers).toHaveLength(1); // active run still reschedules
    h.state.active = false;
    h.timers.length = 0;
    h.update();
    expect(h.timers).toHaveLength(0);
    expect(h.bar.classList.remove).toHaveBeenCalledWith('active');
    expect(h.bar.textContent).toBe('');
  });
});
// The conversation-status refresh is display-only periodic work bundled into
// the presence heartbeat tick. Extract the deployed tick line verbatim and
// drive it with the real power helpers.
const presenceTickRegistration = lineContaining('_presenceTimer = setTimeout(() => { if (!_powerPresenceOff()) { beat();');
const runPresenceTickRegistration = new Function(
  '_presenceTimer', 'setTimeout', 'document', 'CONFIG', 'interval', '_powerPresenceOff', 'beat', 'activeContact', 'updateConvStatus', 'schedulePresence',
  presenceTickRegistration + '\nreturn true;');

function presenceTickHarness(settings) {
  const power = create({ MIN: 60000 }, settings, {}, () => {});
  const beat = vi.fn();
  const updateConvStatus = vi.fn();
  const schedulePresence = vi.fn();
  const activeContact = { id: 'c1' };
  const timers = [];
  let interval = 30000;
  runPresenceTickRegistration(
    null,
    (fn, ms) => { timers.push({ fn, ms }); return 1; },
    { hidden: false },
    { PRESENCE_INTERVAL_MS: 30000, PRESENCE_BG_INTERVAL_MS: 120000 },
    interval,
    power._powerPresenceOff,
    beat,
    activeContact,
    updateConvStatus,
    schedulePresence,
  );
  return { beat, updateConvStatus, schedulePresence, activeContact, timers };
}

describe('power mode — presence tick conversation status', () => {
  it('skips beat and the status refresh outside normal mode while continuing to re-schedule', () => {
    const settings = { powerMode: 'emergency' };
    const h = presenceTickHarness(settings);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(30000);

    h.timers[0].fn();
    h.timers[0].fn();
    h.timers[0].fn();
    expect(h.beat).not.toHaveBeenCalled();
    expect(h.updateConvStatus).not.toHaveBeenCalled();
    expect(h.schedulePresence).toHaveBeenCalledTimes(3);

    settings.powerMode = 'normal';
    h.timers[0].fn();
    expect(h.beat).toHaveBeenCalledTimes(1);
    expect(h.updateConvStatus).toHaveBeenCalledTimes(1);
    expect(h.updateConvStatus).toHaveBeenLastCalledWith(h.activeContact);
    expect(h.schedulePresence).toHaveBeenCalledTimes(4);

    settings.powerMode = 'saver';
    h.timers[0].fn();
    h.timers[0].fn();
    expect(h.beat).toHaveBeenCalledTimes(1);
    expect(h.updateConvStatus).toHaveBeenCalledTimes(1);
    expect(h.schedulePresence).toHaveBeenCalledTimes(6);
  });

  it('keeps every tick live in normal mode', () => {
    const h = presenceTickHarness({ powerMode: 'normal' });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(30000);

    h.timers[0].fn();
    h.timers[0].fn();
    h.timers[0].fn();
    expect(h.beat).toHaveBeenCalledTimes(3);
    expect(h.updateConvStatus).toHaveBeenCalledTimes(3);
    expect(h.updateConvStatus).toHaveBeenNthCalledWith(1, h.activeContact);
    expect(h.updateConvStatus).toHaveBeenNthCalledWith(2, h.activeContact);
    expect(h.updateConvStatus).toHaveBeenNthCalledWith(3, h.activeContact);
    expect(h.schedulePresence).toHaveBeenCalledTimes(3);
  });
});

// The heartbeat interval itself is wake-up cost: even when the tick body is
// power-gated, a short self-rescheduling chain still wakes the CPU just to check
// the gate. Extract the deployed schedulePresence verbatim and drive it with the
// real power helpers, mutable visibility, and controllable timers.
const presenceScheduleBlock = slice('    function schedulePresence() {', '\n    schedulePresence();');
const createPresenceSchedule = new Function(
  'document', 'CONFIG', 'setTimeout', 'clearTimeout', '_powerPresenceOff', '_powerPollFloorMs', 'beat', 'activeContact', 'updateConvStatus',
  'let _presenceTimer = null;\n' + presenceScheduleBlock + '\nreturn schedulePresence;');

function presenceScheduleHarness(settings, hidden = false) {
  const power = create({ MIN: 60000 }, settings, {}, () => {});
  const timers = [];
  const cleared = [];
  let nextTimer = 0;
  const beat = vi.fn();
  const updateConvStatus = vi.fn();
  const schedule = createPresenceSchedule(
    { hidden },
    { PRESENCE_INTERVAL_MS: 30000, PRESENCE_BG_INTERVAL_MS: 120000 },
    (fn, ms) => { timers.push({ fn, ms }); return ++nextTimer; },
    (id) => { cleared.push(id); },
    power._powerPresenceOff,
    power._powerPollFloorMs,
    beat,
    null,
    updateConvStatus,
  );
  schedule();
  return { beat, updateConvStatus, timers, cleared, schedule };
}

describe('power mode — presence heartbeat schedule floor', () => {
  it('keeps the 30-second foreground and 120-second background intervals in normal mode', () => {
    const foreground = presenceScheduleHarness({ powerMode: 'normal' });
    expect(foreground.timers).toHaveLength(1);
    expect(foreground.timers[0].ms).toBe(30000);

    const background = presenceScheduleHarness({ powerMode: 'normal' }, true);
    expect(background.timers).toHaveLength(1);
    expect(background.timers[0].ms).toBe(120000);
  });

  it('floors the foreground interval at one minute in saver mode while background stays at two minutes', () => {
    const foreground = presenceScheduleHarness({ powerMode: 'saver' });
    expect(foreground.timers).toHaveLength(1);
    expect(foreground.timers[0].ms).toBe(60000);

    const background = presenceScheduleHarness({ powerMode: 'saver' }, true);
    expect(background.timers).toHaveLength(1);
    expect(background.timers[0].ms).toBe(120000);
  });

  it('floors foreground and background intervals at ten minutes in emergency mode', () => {
    const foreground = presenceScheduleHarness({ powerMode: 'emergency' });
    expect(foreground.timers).toHaveLength(1);
    expect(foreground.timers[0].ms).toBe(600000);

    const background = presenceScheduleHarness({ powerMode: 'emergency' }, true);
    expect(background.timers).toHaveLength(1);
    expect(background.timers[0].ms).toBe(600000);
  });

  it('keeps the chain alive outside normal mode and re-evaluates the interval after returning to normal', () => {
    const settings = { powerMode: 'emergency' };
    const h = presenceScheduleHarness(settings);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);

    h.timers[0].fn();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(600000);
    expect(h.beat).not.toHaveBeenCalled();
    expect(h.updateConvStatus).not.toHaveBeenCalled();

    settings.powerMode = 'normal';
    h.timers[1].fn();
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(30000);
    expect(h.beat).toHaveBeenCalledTimes(1);
  });

  it('re-invoking the existing schedule entry re-arms the pending heartbeat immediately', () => {
    const settings = { powerMode: 'emergency' };
    const h = presenceScheduleHarness(settings);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(600000);

    settings.powerMode = 'normal';
    h.schedule();
    expect(h.cleared).toEqual([1]);
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBe(30000);

    settings.powerMode = 'emergency';
    h.schedule();
    expect(h.cleared).toEqual([1, 2]);
    expect(h.timers).toHaveLength(3);
    expect(h.timers[2].ms).toBe(600000);
  });

  it('keeps the heartbeat visibility listener single when the existing start entry is re-invoked', () => {
    const startBlock = slice('  function startPresence() {', '\n\n  // v3.3: Shared lock screen');
    expect(startBlock).toContain('if (!_presenceListenerWired)');
    expect((startBlock.match(/addEventListener\('visibilitychange'/g) || [])).toHaveLength(1);
  });
});

// The per-message disappearing countdown is display-only — expiry is enforced by
// the gated DB sweep above — but each rendered message owns a self-rescheduling
// timer chain. Extract the deployed scheduler and updateCountdown closure verbatim
// and drive them with controlled clocks, timers, DOM nodes, and power floors.
const countdownSchedule = functionSource('function _scheduleCountdown');
const countdownRearm = functionSource('function _rearmCountdowns');
const countdownBlock = slice('        const updateCountdown = () => {', '\n        requestAnimationFrame(() => _scheduleCountdown(timerId, updateCountdown, MS.SEC));');
const createCountdown = new Function(
  '_DOM', 'CONFIG', 'MS', 'setTimeout', 'clearTimeout', 'timerId', 'disappearAt', 'Date', '_powerPollFloorMs',
  'let _countdownTimers = new Map();\n' + countdownSchedule + '\n' + countdownRearm + '\nconst meta = { msgId: "countdown" }; const calls = []; const _expiry = { release(id) { calls.push(id); }, sweep() { calls.push("sweep"); } };' + countdownBlock + '\nreturn { updateCountdown, calls, rearm: _rearmCountdowns, timerCount: () => _countdownTimers.size, registered: () => _countdownTimers.has(timerId) };');

function countdownHarness(floor, remainingMs) {
  const now = 1000000;
  const power = { floor };
  const timeouts = [];
  const cleared = [];
  const msgEl = { classList: { add: vi.fn() }, remove: vi.fn() };
  const badge = {
    textContent: '',
    classList: { add: vi.fn() },
    closest: vi.fn(() => msgEl),
  };
  const domGet = vi.fn(() => badge);
  const countdown = createCountdown(
    { get: domGet },
    { FADE_OUT_MS: 250 },
    { SEC: 1000, MIN: 60000 },
    (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    (id) => { cleared.push(id); },
    'ttl-test',
    now + remainingMs,
    { now: () => now },
    () => power.floor,
  );
  countdown.updateCountdown();
  return { ...countdown, timeouts, cleared, badge, msgEl, domGet, setFloor(ms) { power.floor = ms; } };
}

describe('power mode — disappearing message countdown floor', () => {
  it('keeps the 30-second reschedule in normal mode while more than a minute remains', () => {
    const h = countdownHarness(0, 120000);
    expect(h.timeouts).toHaveLength(1);
    expect(h.timeouts[0].ms).toBe(30000);
    expect(h.timerCount()).toBe(1);
  });

  it('keeps the one-second reschedule in normal mode during the final minute', () => {
    const h = countdownHarness(0, 60000);
    expect(h.timeouts).toHaveLength(1);
    expect(h.timeouts[0].ms).toBe(1000);
  });

  it('stretches the reschedule to one minute in saver mode', () => {
    const h = countdownHarness(60000, 120000);
    expect(h.timeouts).toHaveLength(1);
    expect(h.timeouts[0].ms).toBe(60000);
  });

  it('caps the emergency floor at the actual content deadline', () => {
    const h = countdownHarness(600000, 120000);
    expect(h.timeouts).toHaveLength(1);
    expect(h.timeouts[0].ms).toBe(120000);
  });

  it('keeps the chain alive in emergency mode — each tick reschedules rather than stopping', () => {
    const h = countdownHarness(600000, 120000);
    expect(h.timeouts).toHaveLength(1);
    expect(typeof h.timeouts[0].fn).toBe('function');
    h.timeouts[0].fn();
    expect(h.timeouts).toHaveLength(2);
    expect(h.timeouts[1].ms).toBe(120000);
    expect(h.timerCount()).toBe(1);
  });

  it('re-arms the pending countdown immediately in both floor directions without a parallel chain', () => {
    const h = countdownHarness(600000, 900000);
    expect(h.timeouts[0].ms).toBe(600000);

    h.setFloor(0);
    h.rearm();
    expect(h.cleared).toEqual([1]);
    expect(h.timeouts).toHaveLength(2);
    expect(h.timeouts[1].ms).toBe(30000);
    expect(h.timerCount()).toBe(1);

    h.setFloor(600000);
    h.rearm();
    expect(h.cleared).toEqual([1, 2]);
    expect(h.timeouts).toHaveLength(3);
    expect(h.timeouts[2].ms).toBe(600000);
    expect(h.timerCount()).toBe(1);

    h.timeouts[0].fn();
    h.timeouts[1].fn();
    expect(h.timeouts).toHaveLength(3);
    expect(h.timerCount()).toBe(1);

    h.timeouts[2].fn();
    expect(h.timeouts).toHaveLength(4);
    expect(h.timeouts[3].ms).toBe(600000);
    expect(h.timerCount()).toBe(1);
  });

  it('drops the registry entry when the row disappears before expiry', () => {
    const h = countdownHarness(0, 120000);
    expect(h.timerCount()).toBe(1);
    h.domGet.mockReturnValue(null);
    h.timeouts[0].fn();
    expect(h.timeouts).toHaveLength(1);
    expect(h.timerCount()).toBe(0);
    expect(h.registered()).toBe(false);
  });

  it('releases immediately and requests cleanup at the expiry boundary', () => {
    const h = countdownHarness(600000, -1);
    expect(h.badge.closest).toHaveBeenCalledWith('.msg');
    expect(h.calls).toEqual(['countdown', 'sweep']);
    expect(h.timeouts).toHaveLength(0);
    expect(h.registered()).toBe(false);
  });
});
