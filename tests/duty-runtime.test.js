import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createDutyRuntime, dutyParticipationGroups } from '../src/app/duty-runtime.js';
import { DUTY_WINDOW_MS } from '../src/app/duty-roster.js';
import { encodeDutyAdvertisement } from '../src/app/duty-wire.js';

const BASE_WINDOW = 20;
const BASE = BASE_WINDOW * DUTY_WINDOW_MS + 1000;
const SELF = 'me0000000000';

function member(id, pubB64 = id + '-pub') {
  return { id, pubB64, name: 'Member ' + id };
}

function group(id, members) {
  return { id, isGroup: true, name: 'Group ' + id, members, pubB64: '' };
}

function makeHarness(overrides = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(overrides.at ?? BASE);
  let rank = overrides.rank ?? 2;
  let powerMode = overrides.powerMode ?? 'emergency';
  let peerRank = overrides.peerRank ?? 0;
  const alice = member('alice000001');
  const bob = member('bob00000001');
  const carol = member('carol000001');
  const self = member(SELF);
  const contacts = overrides.contacts || [
    group('g1', [self, alice, { ...alice, name: 'duplicate spelling' }, bob, { id: 'nopub0000001', pubB64: '' }]),
    group('g2', [self, carol]),
    group('off', [self, member('off000000001')]),
    { id: 'g1-copy', isGroup: true, members: [self, member('copy00000001')], pubB64: '' },
  ];
  const settings = overrides.settings || { dutyGroups: ['missing', 'g2', 'g1', 'g1', 7, null] };
  const wire = { send: overrides.send || vi.fn(async () => true) };
  const measure = vi.fn(at => encodeDutyAdvertisement(rank, at));
  const duty = {
    measure,
    selfRank: vi.fn(() => rank),
    advertisements: vi.fn(() => [alice, bob, carol].map(row => ({
      id: row.id,
      advertisement: encodeDutyAdvertisement(peerRank, Date.now()),
    }))),
  };
  const notifyListening = vi.fn();
  const schedule = vi.fn((fn, ms) => setTimeout(fn, ms));
  const cancel = vi.fn(handle => clearTimeout(handle));
  const runtime = createDutyRuntime({
    now: () => Date.now(),
    schedule,
    cancel,
    duty: () => duty,
    wire,
    settings: () => settings,
    contacts: overrides.contactsFn || (() => contacts),
    selfId: () => SELF,
    powerMode: () => powerMode,
    notifyListening,
    dbg: () => {},
    exposeTestOnlyRunOnce: true,
  });
  return {
    runtime, wire, measure, notifyListening, schedule, cancel, settings, contacts,
    alice, bob, carol, self,
    setRank(value) { rank = value; },
    setPeerRank(value) { peerRank = value; },
    setPowerMode(value) { powerMode = value; },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

async function flushMicrotasks() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

describe('duty participation construction', () => {
  it('joins normalized enabled ids to real groups, removes self and duplicate members, and ignores unknown rows', () => {
    const alice = member('alice000001');
    const groups = dutyParticipationGroups(
      { dutyGroups: ['g2', 'g1', 'g1', 'missing', 4, ''] },
      [
        group('g1', [member(SELF), alice, { ...alice, name: 'duplicate' }]),
        group('g2', [member(SELF)]),
        group('off', [member('off000000001')]),
        { id: 'g2', isGroup: false, members: [member('notgroup0001')] },
      ],
      SELF,
    );
    expect(groups).toEqual([
      { id: 'g1', enabled: true, participants: [alice] },
      { id: 'g2', enabled: true, participants: [] },
    ]);
  });
});

describe('duty runtime test-only runOnce surface', () => {
  it('omits runOnce without the explicit test-only option and exposes a working single pass with it', async () => {
    const productionLike = createDutyRuntime();
    expect(Object.prototype.hasOwnProperty.call(productionLike, 'runOnce')).toBe(false);
    expect(productionLike.runOnce).toBeUndefined();
    expect(Object.keys(productionLike).sort()).toEqual(['requestRun', 'start', 'stop']);
    expect(Object.prototype.hasOwnProperty.call(createDutyRuntime({ exposeTestOnlyRunOnce: 1 }), 'runOnce')).toBe(false);

    const h = makeHarness({
      contacts: [group('g1', [member(SELF), member('alice000001')])],
      settings: { dutyGroups: ['g1'] },
    });
    expect(typeof h.runtime.runOnce).toBe('function');
    await h.runtime.runOnce();
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.wire.send).toHaveBeenCalledTimes(1);
  });
});

describe('duty runtime window timer', () => {
  it('sleeps until the next window boundary, then wakes once per boundary', async () => {
    const h = makeHarness();
    expect(h.runtime.start()).toBe(true);
    expect(h.measure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS - 1001);
    expect(h.measure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.measure).toHaveBeenLastCalledWith((BASE_WINDOW + 1) * DUTY_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS);
    expect(h.measure).toHaveBeenCalledTimes(2);
    h.runtime.stop();
  });

  it('uses the remaining window as the per-recipient send timeout', async () => {
    const at = (BASE_WINDOW + 1) * DUTY_WINDOW_MS + 10000;
    const h = makeHarness({ at });
    await h.runtime.runOnce();
    const sendTimeouts = h.schedule.mock.calls.filter(([, ms]) => ms === DUTY_WINDOW_MS - 10000);
    expect(sendTimeouts.length).toBeGreaterThan(0);
  });

  it('automatically retries a timed-out recipient at the next boundary without overlapping fan-outs', async () => {
    let resolveSecond;
    const send = vi.fn(() => new Promise(resolve => { resolveSecond = resolve; }));
    const h = makeHarness({
      at: BASE,
      send,
      contacts: [group('g1', [member(SELF), member('alice000001')])],
      settings: { dutyGroups: ['g1'] },
    });
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS - 1000);
    expect(send).toHaveBeenCalledTimes(1);
    const firstBoundaryRetry = vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS);
    await firstBoundaryRetry;
    expect(send).toHaveBeenCalledTimes(2);
    resolveSecond(true);
    h.runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no wake or send timeout behind after stop', async () => {
    const h = makeHarness();
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS - 1000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    h.runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
    const before = h.wire.send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3 * DUTY_WINDOW_MS);
    expect(h.wire.send).toHaveBeenCalledTimes(before);
  });
});

describe('duty runtime send decisions', () => {
  it('sends only in emergency mode through enabled real groups, excluding self and undeliverable members', async () => {
    const h = makeHarness();
    await h.runtime.runOnce();
    expect(h.wire.send).toHaveBeenCalledTimes(3);
    expect(h.wire.send.mock.calls.map(([contact]) => contact.id)).toEqual(['alice000001', 'bob00000001', 'carol000001']);
    expect(h.wire.send.mock.calls.every(([contact]) => contact.id !== SELF && contact.pubB64)).toBe(true);
    const ad = h.wire.send.mock.calls[0][1];
    expect(ad).toEqual({ r: 2, w: BASE_WINDOW, t: BASE });
    expect(Object.keys(ad).sort()).toEqual(['r', 't', 'w']);
  });

  it.each(['normal', 'saver', 'auto'])('makes no send decision in %s mode', async powerMode => {
    const h = makeHarness({ powerMode });
    await h.runtime.runOnce();
    expect(h.wire.send).not.toHaveBeenCalled();
  });

  it('does nothing when no normalized enabled id matches a real group', async () => {
    const h = makeHarness({ settings: { dutyGroups: ['missing', 4, null] } });
    await h.runtime.runOnce();
    expect(h.wire.send).not.toHaveBeenCalled();
    expect(h.notifyListening).not.toHaveBeenCalledWith(true, expect.anything());
  });
});

describe('duty runtime memory-only lastSent handling', () => {
  it('updates only successful recipients: a same-window rerun retries failures but not successes', async () => {
    let firstBob = true;
    const send = vi.fn(async contact => !(firstBob && contact.id === 'bob00000001'));
    const h = makeHarness({ send });
    await h.runtime.runOnce();
    expect(send).toHaveBeenCalledTimes(3);
    send.mockClear();
    firstBob = false;
    await h.runtime.runOnce();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(h.bob, expect.objectContaining({ w: BASE_WINDOW }));
    send.mockClear();
    await h.runtime.runOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not rewrite a successful memory record when the session result is false or malformed', async () => {
    const session = { send: vi.fn(async decisions => decisions.map(({ contact, advertisement }) => ({ contact, advertisement, ok: false }))) };
    const h = makeHarness();
    const runtime = createDutyRuntime({
      now: () => Date.now(), schedule: (fn, ms) => setTimeout(fn, ms), cancel: handle => clearTimeout(handle),
      duty: () => ({
        measure: at => encodeDutyAdvertisement(2, at),
        selfRank: () => 2,
        advertisements: () => [],
      }),
      session,
      settings: () => ({ dutyGroups: ['g1'] }),
      contacts: () => [group('g1', [member(SELF), h.alice])],
      selfId: () => SELF,
      powerMode: () => 'emergency',
      exposeTestOnlyRunOnce: true,
    });
    await runtime.runOnce();
    await runtime.runOnce();
    expect(session.send).toHaveBeenCalledTimes(2);
  });

  it('resends when the rank changes even inside the same window', async () => {
    const h = makeHarness({ contacts: [group('g1', [member(SELF), member('alice000001')])], settings: { dutyGroups: ['g1'] } });
    await h.runtime.runOnce();
    expect(h.wire.send).toHaveBeenCalledTimes(1);
    await h.runtime.runOnce();
    expect(h.wire.send).toHaveBeenCalledTimes(1);
    h.setRank(1);
    await h.runtime.runOnce();
    expect(h.wire.send).toHaveBeenCalledTimes(2);
    expect(h.wire.send.mock.calls[1][1].r).toBe(1);
  });

  it('resends when the window changes even if the rank did not', async () => {
    const h = makeHarness({ contacts: [group('g1', [member(SELF), member('alice000001')])], settings: { dutyGroups: ['g1'] } });
    await h.runtime.runOnce();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS);
    await h.runtime.runOnce();
    expect(h.wire.send).toHaveBeenCalledTimes(2);
    expect(h.wire.send.mock.calls[1][1].w).toBe(BASE_WINDOW + 1);
  });

  it('does not report listening after stop during the initial live-data read', async () => {
    let releaseContacts;
    let entered = false;
    const gate = new Promise(resolve => { releaseContacts = resolve; });
    const rows = [group('g1', [member(SELF), member('alice000001')])];
    const h = makeHarness({
      contactsFn: async () => { entered = true; await gate; return rows; },
      contacts: rows,
      settings: { dutyGroups: ['g1'] },
    });
    h.runtime.start();
    const run = h.runtime.runOnce();
    for (let i = 0; i < 20 && !entered; i++) await Promise.resolve();
    expect(entered).toBe(true);
    h.runtime.stop();
    releaseContacts();
    await run;
    expect(h.notifyListening).not.toHaveBeenCalledWith(true, expect.anything());
    expect(h.wire.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not continue fan-out after stop during an in-flight send', async () => {
    const send = vi.fn(() => new Promise(() => {}));
    const h = makeHarness({
      send,
      contacts: [group('g1', [member(SELF), member('alice000001'), member('bob00000001')])],
      settings: { dutyGroups: ['g1'] },
    });
    h.runtime.start();
    const run = h.runtime.runOnce();
    for (let i = 0; i < 20 && send.mock.calls.length === 0; i++) await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    h.runtime.stop();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS);
    await run;
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a hung send past the remaining window as failure and retries that recipient', async () => {
    let calls = 0;
    const send = vi.fn(() => {
      calls++;
      return calls === 1 ? new Promise(() => {}) : Promise.resolve(true);
    });
    const at = (BASE_WINDOW + 1) * DUTY_WINDOW_MS;
    const h = makeHarness({
      at,
      send,
      contacts: [group('g1', [member(SELF), member('alice000001')])],
      settings: { dutyGroups: ['g1'] },
    });
    const run = h.runtime.runOnce();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS);
    await run;
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await h.runtime.runOnce();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('duty runtime listening hook', () => {
  it('reports true only while self is an emergency duty holder and reports false on transition or stop', async () => {
    const h = makeHarness({
      rank: 3,
      peerRank: 0,
      contacts: [group('g1', [member(SELF), member('alice000001')])],
      settings: { dutyGroups: ['g1'] },
    });
    h.runtime.start();
    await h.runtime.runOnce();
    expect(h.notifyListening).toHaveBeenCalledTimes(1);
    expect(h.notifyListening).toHaveBeenLastCalledWith(true, { windowNumber: BASE_WINDOW, groups: ['g1'] });
    h.setRank(0);
    h.setPeerRank(3);
    await h.runtime.runOnce();
    expect(h.notifyListening).toHaveBeenCalledTimes(2);
    expect(h.notifyListening).toHaveBeenLastCalledWith(false, { windowNumber: BASE_WINDOW, groups: ['g1'] });
    h.setRank(3);
    h.setPeerRank(0);
    await h.runtime.runOnce();
    expect(h.notifyListening).toHaveBeenLastCalledWith(true, { windowNumber: BASE_WINDOW, groups: ['g1'] });
    h.runtime.stop();
    expect(h.notifyListening).toHaveBeenLastCalledWith(false, { windowNumber: null, groups: [] });
  });

  it('never reports duty listening outside emergency mode or without an enabled real group', async () => {
    const h = makeHarness({ rank: 3, powerMode: 'saver' });
    await h.runtime.runOnce();
    expect(h.notifyListening).not.toHaveBeenCalled();
    h.setPowerMode('emergency');
    h.settings.dutyGroups = ['missing'];
    await h.runtime.runOnce();
    expect(h.notifyListening).not.toHaveBeenCalledWith(true, expect.anything());
  });
});


describe('duty runtime serialized re-evaluation entry', () => {
  function onePeerHarness(overrides = {}) {
    return makeHarness({
      contacts: [group('g1', [member(SELF), member('alice000001')])],
      settings: { dutyGroups: ['g1'] },
      ...overrides,
    });
  }

  it('defers a pre-start request and runs it once when the leader runtime starts', async () => {
    const h = onePeerHarness();
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.measure).not.toHaveBeenCalled();

    h.runtime.start();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.wire.send).toHaveBeenCalledTimes(1);
    h.runtime.stop();
  });

  it('drops a pre-start request when the runtime is stopped before leadership starts it', async () => {
    const h = onePeerHarness();
    h.runtime.requestRun();
    h.runtime.stop();
    h.runtime.start();
    await flushMicrotasks();
    expect(h.measure).not.toHaveBeenCalled();
    expect(h.wire.send).not.toHaveBeenCalled();
    h.runtime.stop();
  });

  it('sends an advertisement when a requested pass re-evaluates into emergency mode', async () => {
    const h = onePeerHarness({ powerMode: 'normal' });
    h.runtime.start();
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.wire.send).not.toHaveBeenCalled();

    h.setPowerMode('emergency');
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(2);
    expect(h.wire.send).toHaveBeenCalledTimes(1);
    h.runtime.stop();
  });

  it.each(['normal', 'saver', 'auto'])('sends nothing when a requested pass re-evaluates into %s mode', async powerMode => {
    const h = onePeerHarness();
    h.runtime.start();
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.wire.send).toHaveBeenCalledTimes(1);

    h.setPowerMode(powerMode);
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(2);
    expect(h.wire.send).toHaveBeenCalledTimes(1);
    h.runtime.stop();
  });

  it('queues overlapping requests without parallel fan-out or duplicate advertisements', async () => {
    const events = [];
    let resolveFirst;
    const send = vi.fn(() => {
      events.push('send:start');
      return new Promise(resolve => {
        resolveFirst = () => { events.push('send:end'); resolve(true); };
      });
    });
    const h = onePeerHarness({ send });
    h.measure.mockImplementation(at => { events.push('measure'); return encodeDutyAdvertisement(2, at); });
    h.runtime.start();
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(1);

    h.runtime.requestRun();
    h.runtime.requestRun();
    await flushMicrotasks();
    expect(events).toEqual(['measure', 'send:start']);
    expect(send).toHaveBeenCalledTimes(1);

    resolveFirst();
    await flushMicrotasks();
    expect(events).toEqual(['measure', 'send:start', 'send:end', 'measure']);
    expect(send).toHaveBeenCalledTimes(1);
    h.runtime.stop();
  });

  it('keeps lastSent success-only when a boundary wake and a re-evaluation request compete', async () => {
    let calls = 0;
    let resolveFirst;
    const send = vi.fn(() => {
      calls++;
      if (calls === 1) return new Promise(resolve => { resolveFirst = () => resolve(false); });
      return Promise.resolve(calls === 3);
    });
    const h = onePeerHarness({ at: BASE, send });
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(DUTY_WINDOW_MS - 1000);
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(1);

    h.runtime.requestRun();
    resolveFirst();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);

    h.runtime.requestRun();
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(3);

    h.runtime.requestRun();
    await flushMicrotasks();
    expect(h.measure).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(3);
    h.runtime.stop();
  });
});

describe('duty runtime production wiring source guards', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

  it('is dynamically imported with live settings, contacts, identity, power mode, wire, and hook bindings', () => {
    expect(index).toContain("import('./src/app/duty-runtime.js')");
    expect(index).toContain("contacts: () => dbGetAll('contacts')");
    expect(index).toContain('settings: () => _settings');
    expect(index).toContain('powerMode: () => _effectivePowerMode()');
    expect(index).toContain('if (_dutyRuntime) _dutyRuntime.requestRun?.();');
    expect(index).not.toContain('_dutyRuntime.runOnce()');
    expect(index).not.toContain('exposeTestOnlyRunOnce');
    expect(index).toContain('wire: () => _dutyMailboxWire');
    expect(index).toContain('notifyListening:');
  });

  it('starts with the live session, stops with messenger cleanup, and uses hook state in the receive poll cadence', () => {
    expect(index).toContain('if (_isLeaderTab) _dutyRuntime?.start();');
    expect(index).toContain('startPolling(); _dutyRuntime?.start();');
    expect(index).toContain('_dutyRuntime?.stop()');
    expect(index).toContain('if (!_ac.signal.aborted && _isLeaderTab && (globalThis.__brzApiReady?.() ?? !!API)) { schedulePoll();');
    expect(index).toContain('_dutyListening ? 0 : _powerPollFloorMs()');
    expect(index).toContain('!_dutyListening && _powerPollFloorMs() > 0');
    expect(index).toContain('(!_dutyListening && document.hidden)');
  });
});
