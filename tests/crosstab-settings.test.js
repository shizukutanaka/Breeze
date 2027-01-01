import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

// Cross-tab operational-settings propagation: index.html is one closure, so the
// test extracts the real broadcast handler plus the real settings load/save and
// power-resync blocks, then joins two independently evaluated tab contexts to
// one in-memory IndexedDB record and one BroadcastChannel bus.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function slice(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  if (a < 0 || b < 0) throw Error('cross-tab settings markers moved');
  return html.slice(a, b);
}
const powerBlock = slice('const _powerState', '\nfunction _updateNetInfo()');
const tabChannelBlock = slice('  // v3.4: WEB LOCKS + BROADCAST CHANNEL', '\n  async function acquireLeaderLock()');
const defaultsBlock = slice('  const _defaultSettings = {', '\n  };\n  let _settings') + '\n  };';
const settingsDeclLine = html.split('\n').find(l => l.includes('let _settings = { ..._defaultSettings }'));
const syncBlock = slice('  function _syncPowerModeTimers', '\n\n  async function loadSettings()');
const loadSettingsBlock = slice('  async function loadSettings() {', '\n  async function saveSettings()');
const saveSettingsBlock = slice('  async function saveSettings() {', '\n\n  // Focus banner');
const relayResolveBlock = slice('  function _servingRelayUrl() {', '\n  function relayApiBase(relay)');
const focusRuleBlock = slice('  function _focusActive()', '\n\n  // v3.3: ENTERPRISE');

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
async function flushMicrotasks() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function twoTabHarness(initialSettings = {}) {
  const stored = { settings: { powerMode: 'auto', dutyGroups: [], sound: true, ...clone(initialSettings) } };
  const channels = new Set();
  const posted = [];
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      channels.add(this);
    }
    postMessage(message) {
      posted.push(clone(message));
      for (const peer of channels) {
        if (peer === this || peer.name !== this.name) continue;
        queueMicrotask(() => peer.onmessage?.({ data: clone(message) }));
      }
    }
    close() { channels.delete(this); }
  }

  function makeTab(label) {
    const hooks = {
      label,
      schedulePoll: vi.fn(), startPresence: vi.fn(), startPresencePolling: vi.fn(),
      refreshSignalPolls: vi.fn(), scheduleNetworkQuality: vi.fn(), updateFocus: vi.fn(),
      dutyRequestRun: vi.fn(), meshPolicyChanged: vi.fn(), deviceAlertsRearm: vi.fn(), countdownsRearm: vi.fn(),
      groupPowerModeChanged: vi.fn(), idlePowerModeChanged: vi.fn(), expiryPowerModeChanged: vi.fn(),
    };
    hooks.dutyRuntime = { requestRun: hooks.dutyRequestRun, start: vi.fn(), stop: vi.fn() };
    const dbGet = vi.fn(async (store, key) => store === 'settings' && key === 'app' ? clone(stored.settings) : null);
    const dbPut = vi.fn(async (store, value, key) => {
      if (store === 'settings' && key === 'app') stored.settings = clone(value);
      return true;
    });
    const source = powerBlock + `
      function initTab() {
        const dbName = 'breeze-messenger';
        const _meshRelay = { policyChanged: hooks.meshPolicyChanged };
        ${tabChannelBlock}
        const sliceNoSplit = (s, n) => { const o = s.slice(0, n); return o.length && o.charCodeAt(o.length - 1) >= 0xD800 && o.charCodeAt(o.length - 1) <= 0xDBFF ? o.slice(0, -1) : o; };
        ${relayResolveBlock}
        ${defaultsBlock}
        ${settingsDeclLine}
        let _pollTimer = 1, _focusTimer = 1, _presenceTimer = 1, _presencePollTimer = 1, _netQualityTimer = 1, _deviceAlertsTimer = 1, _countdownTimers = { size: 1 };
        const schedulePoll = () => hooks.schedulePoll(), startPresence = () => hooks.startPresence(),
          startPresencePolling = () => hooks.startPresencePolling(), refreshSignalPolls = () => hooks.refreshSignalPolls(),
          scheduleNetworkQuality = () => hooks.scheduleNetworkQuality(), _updateFocusBanner = () => hooks.updateFocus(),
          _scheduleDeviceAlerts = () => hooks.deviceAlertsRearm(), _rearmCountdowns = () => hooks.countdownsRearm(), _dutyRuntime = hooks.dutyRuntime,
          _groupCreate = { powerModeChanged: () => hooks.groupPowerModeChanged() },
          _idleLock = { powerModeChanged: () => hooks.idlePowerModeChanged() }, _expiry = { powerModeChanged: () => hooks.expiryPowerModeChanged() };
        ${syncBlock}
        ${loadSettingsBlock}
        ${saveSettingsBlock}
        const myName = 'Receiver Name', myAlias = 'receiver';
        ${focusRuleBlock}
        return {
          loadSettings, saveSettings, broadcastToTabs,
          settings: () => _settings,
          homeRelays,
          shouldAlert: (contact, text) => _shouldAlert(contact, text),
          channel: () => _tabChannel,
          setLeader: value => { _isLeaderTab = value; },
          isLeader: () => _isLeaderTab,
        };
      }
      return initTab();`;
    const tab = new Function(
      'MS', 'navigator', '_dbg', 'db', 'dbGet', 'dbPut', 'localStorage', 'document', 'BroadcastChannel', 'location', 'hooks',
      source,
    )(
      { MIN: 60000 },
      {},
      () => {},
      { objectStoreNames: { contains: () => true } },
      dbGet,
      dbPut,
      { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      { body: { classList: { contains: () => false } } },
      MockBroadcastChannel,
      { origin: 'https://primary.example' },
      hooks,
    );
    return { tab, hooks, dbGet, dbPut };
  }

  const sender = makeTab('sender');
  const receiver = makeTab('receiver');
  receiver.tab.setLeader(true);
  return { sender, receiver, posted, stored };
}

async function bootPair(h) {
  await h.sender.tab.loadSettings();
  await h.receiver.tab.loadSettings();
  for (const side of [h.sender, h.receiver]) {
    for (const fn of [side.hooks.schedulePoll, side.hooks.startPresence, side.hooks.startPresencePolling,
      side.hooks.refreshSignalPolls, side.hooks.scheduleNetworkQuality, side.hooks.updateFocus, side.hooks.dutyRequestRun,
      side.hooks.meshPolicyChanged, side.hooks.deviceAlertsRearm, side.hooks.countdownsRearm]) fn.mockClear();
    side.dbGet.mockClear();
    side.dbPut.mockClear();
  }
  h.posted.length = 0;
}

describe('cross-tab operational settings propagation', () => {
  it('a powerMode save in one tab reaches the leader tab, reloads IndexedDB settings, and runs the real timer/duty resync', async () => {
    const h = twoTabHarness();
    await bootPair(h);

    h.sender.tab.settings().powerMode = 'emergency';
    const pending = h.sender.tab.saveSettings();
    expect(h.sender.hooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(h.sender.hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    await pending;
    await flushMicrotasks();

    expect(h.receiver.tab.settings().powerMode).toBe('emergency');
    expect(h.receiver.dbGet).toHaveBeenCalledWith('settings', 'app');
    expect(h.receiver.hooks.schedulePoll).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.startPresence).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.startPresencePolling).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.refreshSignalPolls).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.scheduleNetworkQuality).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.updateFocus).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.deviceAlertsRearm).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.countdownsRearm).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.meshPolicyChanged).not.toHaveBeenCalled();
  });

  it('a dutyGroups-only save reaches the leader tab and re-evaluates duty without a power-mode transition', async () => {
    const h = twoTabHarness();
    await bootPair(h);

    h.sender.tab.settings().dutyGroups = ['group-1'];
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().dutyGroups).toEqual(['group-1']);
    expect(h.receiver.tab.settings().powerMode).toBe('auto');
    expect(h.receiver.hooks.dutyRequestRun).toHaveBeenCalledTimes(1);
    expect(h.receiver.hooks.schedulePoll).not.toHaveBeenCalled();
    expect(h.receiver.hooks.startPresence).not.toHaveBeenCalled();
    expect(h.receiver.hooks.startPresencePolling).not.toHaveBeenCalled();
    expect(h.receiver.hooks.scheduleNetworkQuality).not.toHaveBeenCalled();
    expect(h.receiver.hooks.updateFocus).not.toHaveBeenCalled();
    expect(h.receiver.hooks.deviceAlertsRearm).not.toHaveBeenCalled();
    expect(h.receiver.hooks.countdownsRearm).not.toHaveBeenCalled();
  });



  it('a home-relay save reaches the leader tab and changes the relay set its poll resolver returns', async () => {
    const h = twoTabHarness();
    await bootPair(h);
    const added = { url: 'https://relay-two.example', pin: 'relay-two-key', label: 'relay two' };
    expect(h.receiver.tab.homeRelays().map(r => r.url)).toEqual(['https://primary.example']);

    h.sender.tab.settings().relays = [added];
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().relays).toEqual([added]);
    expect(h.receiver.tab.homeRelays().map(r => r.url)).toEqual(['https://primary.example', added.url]);

    h.sender.tab.settings().relays = [];
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().relays).toEqual([]);
    expect(h.receiver.tab.homeRelays().map(r => r.url)).toEqual(['https://primary.example']);
  });

  it('an origin relayPin save reaches the leader tab', async () => {
    const h = twoTabHarness();
    await bootPair(h);
    expect(h.receiver.tab.settings().relayPin).toBe('');

    h.sender.tab.settings().relayPin = 'origin-relay-key';
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.posted).toEqual([{ type: 'settings-op', data: { dbName: 'breeze-messenger' } }]);
    expect(h.receiver.tab.settings().relayPin).toBe('origin-relay-key');

    h.sender.tab.settings().relayPin = '';
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().relayPin).toBe('');
  });

  it.each([
    ['peerRelayEnabled', false],
    ['peerRelayPersist', true],
  ])('a mesh relay %s save reaches the leader tab and runs the real mesh policy hook', async (key, value) => {
    const h = twoTabHarness();
    await bootPair(h);

    h.sender.tab.settings()[key] = value;
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.posted).toEqual([{ type: 'settings-op', data: { dbName: 'breeze-messenger' } }]);
    expect(h.receiver.tab.settings()[key]).toBe(value);
    expect(h.receiver.hooks.meshPolicyChanged).toHaveBeenCalledTimes(1);
  });

  it('a focusUntil/focusStrict save reaches the leader tab and changes the real alert suppression decision', async () => {
    const h = twoTabHarness();
    await bootPair(h);
    const plainContact = { muted: false, vip: false };
    const vipContact = { muted: false, vip: true };
    expect(h.receiver.tab.shouldAlert(plainContact, 'hello')).toBe(true);

    const until = Date.now() + 30 * 60000;
    h.sender.tab.settings().focusUntil = until;
    h.sender.tab.settings().focusStrict = true;
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().focusUntil).toBe(until);
    expect(h.receiver.tab.settings().focusStrict).toBe(true);
    expect(h.receiver.hooks.updateFocus).toHaveBeenCalledTimes(1);
    expect(h.receiver.tab.shouldAlert(plainContact, 'hello')).toBe(false);
    expect(h.receiver.tab.shouldAlert(vipContact, 'hello')).toBe(false);

    h.sender.tab.settings().focusStrict = false;
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.settings().focusStrict).toBe(false);
    expect(h.receiver.tab.shouldAlert(plainContact, 'hello')).toBe(false);
    expect(h.receiver.tab.shouldAlert(vipContact, 'hello')).toBe(true);

    h.sender.tab.settings().focusUntil = 0;
    h.sender.tab.settings().focusStrict = false;
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.receiver.tab.shouldAlert(plainContact, 'hello')).toBe(true);
  });

  it('ignores an operational invalidation addressed to another account database on the same channel', async () => {
    const h = twoTabHarness();
    await bootPair(h);

    h.receiver.tab.channel().onmessage({ data: { type: 'settings-op', data: { dbName: 'breeze-acc-other' } } });
    await flushMicrotasks();

    expect(h.receiver.dbGet).not.toHaveBeenCalled();
    expect(h.receiver.hooks.schedulePoll).not.toHaveBeenCalled();
    expect(h.receiver.hooks.dutyRequestRun).not.toHaveBeenCalled();
  });

  it.each([
    ['sound', false],
    ['theme', 'light'],
    ['fanout', 3],
  ])('a non-operational %s save neither broadcasts nor resynchronizes the other tab', async (key, value) => {
    const h = twoTabHarness();
    await bootPair(h);

    h.sender.tab.settings()[key] = value;
    await h.sender.tab.saveSettings();
    await flushMicrotasks();

    expect(h.posted).toEqual([]);
    expect(h.receiver.dbGet).not.toHaveBeenCalled();
    expect(h.receiver.hooks.schedulePoll).not.toHaveBeenCalled();
    expect(h.receiver.hooks.dutyRequestRun).not.toHaveBeenCalled();
  });
});
