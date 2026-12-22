import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { planDutyAdvertisementSends } from '../src/app/duty-policy.js';
import { createDutySession } from '../src/app/duty-session.js';
import { createDutyMailboxWire } from '../src/app/duty-mailbox-wire.js';
import { encodeDutyMailboxPayload } from '../src/app/duty-mailbox.js';
import { createDutyPresence } from '../src/app/duty-presence.js';
import { encodeDutyAdvertisement } from '../src/app/duty-wire.js';

const WINDOW_MS = 600000;
const NOW = 20 * WINDOW_MS + 1234;
const WINDOW = 20;

function advertisement(rank = 2, windowNumber = WINDOW, measuredAtMs = NOW) {
  return { r: rank, w: windowNumber, t: measuredAtMs };
}

function measuredAdvertisement(rank = 2, measuredAtMs = NOW) {
  const value = encodeDutyAdvertisement(rank, measuredAtMs);
  expect(value).not.toBeNull();
  return value;
}

function contact(id, pubB64 = `${id}-pub`) {
  return { id, pubB64, name: `Contact ${id}` };
}

function group(id, participants, enabled = true) {
  return { id, enabled, participants };
}

function plan(overrides = {}) {
  const input = {
    powerMode: 'emergency',
    selfAdvertisement: measuredAdvertisement(),
    lastSent: {},
    groups: [group('g1', [contact('alice000001')])],
    ...overrides,
  };
  return planDutyAdvertisementSends(input);
}

function positiveDecision(id = 'alice000001') {
  const c = contact(id);
  return { contact: c, advertisement: measuredAdvertisement(), send: true };
}

describe('duty send policy power gate', () => {
  it.each(['normal', 'saver', 'auto', '', null, undefined])('sends to nobody in %s mode', powerMode => {
    expect(plan({ powerMode })).toEqual([]);
  });

  it('sends an unsent advertisement to enabled-group participants in emergency mode', () => {
    const alice = contact('alice000001');
    const bob = contact('bob00000001');
    const self = measuredAdvertisement(1);
    const decisions = plan({
      selfAdvertisement: self,
      groups: [group('g1', [alice, bob])],
    });
    expect(decisions).toEqual([
      { contact: alice, advertisement: self, send: true },
      { contact: bob, advertisement: self, send: true },
    ]);
    expect(decisions[0].advertisement).not.toBe(self);
    expect(decisions[1].advertisement).not.toBe(decisions[0].advertisement);
  });
});

describe('duty send policy group participation', () => {
  it('does not send to participants reachable only through disabled groups', () => {
    const disabledOnly = contact('disabled001');
    const mixed = contact('mixed000001');
    const decisions = plan({
      groups: [
        group('disabled', [disabledOnly, mixed], false),
        group('enabled', [mixed], true),
      ],
    });
    expect(decisions).toEqual([
      { contact: mixed, advertisement: measuredAdvertisement(), send: true },
    ]);
  });

  it('deduplicates a participant across enabled groups and returns a deterministic id order', () => {
    const zed = contact('zed00000001');
    const alice = contact('alice000001');
    const decisions = plan({
      groups: [
        group('g1', [zed, alice]),
        group('g2', [{ ...zed, name: 'duplicate spelling' }]),
      ],
    });
    expect(decisions.map(d => d.contact.id)).toEqual(['alice000001', 'zed00000001']);
    expect(decisions[1].contact).toBe(zed);
  });

  it('skips entries that cannot be called as the stage-2b per-contact primitive target', () => {
    const valid = contact('valid000001');
    const decisions = plan({
      groups: [group('g1', [
        valid,
        contact('nogrouppub01', ''),
        { id: '', pubB64: 'pub' },
        { id: 'groupentry01', pubB64: 'pub', isGroup: true },
        null,
        'peer-id-only',
      ])],
    });
    expect(decisions.map(d => d.contact)).toEqual([valid]);
  });

  it('fails closed rather than reading a hostile participant accessor', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'id', { get() { throw new Error('hostile'); } });
    expect(plan({ groups: [group('g1', [hostile])] })).toEqual([]);
  });
});

describe('duty send policy resend conditions', () => {
  it('sends when the rank changed', () => {
    const alice = contact('alice000001');
    const prior = advertisement(1, WINDOW, NOW - 1000);
    const decisions = plan({
      selfAdvertisement: advertisement(2, WINDOW, NOW),
      lastSent: { [alice.id]: prior },
    });
    expect(decisions).toEqual([{ contact: alice, advertisement: advertisement(2, WINDOW, NOW), send: true }]);
  });

  it('sends when the window changed even if the rank did not', () => {
    const alice = contact('alice000001');
    const decisions = plan({
      selfAdvertisement: advertisement(2, WINDOW + 1, NOW + WINDOW_MS),
      lastSent: { [alice.id]: advertisement(2, WINDOW, NOW) },
    });
    expect(decisions[0].send).toBe(true);
  });

  it('does not resend the same rank in the same window, including a timestamp-only refresh', () => {
    const alice = contact('alice000001');
    for (const current of [
      advertisement(2, WINDOW, NOW),
      advertisement(2, WINDOW, NOW + 1000),
    ]) {
      const decisions = plan({
        selfAdvertisement: current,
        lastSent: { [alice.id]: advertisement(2, WINDOW, NOW) },
      });
      expect(decisions).toEqual([{ contact: alice, advertisement: current, send: false }]);
    }
  });

  it('treats a missing or malformed memory record as never sent', () => {
    const alice = contact('alice000001');
    const malformed = advertisement(2, WINDOW, NOW);
    malformed.extra = true;
    for (const lastSent of [{}, { [alice.id]: malformed }, { [alice.id]: null }]) {
      expect(plan({ lastSent, groups: [group('g1', [alice])] })[0].send).toBe(true);
    }
  });

  it('does not send when the local advertisement is absent or malformed', () => {
    for (const selfAdvertisement of [null, undefined, {}, { r: 2, w: WINDOW }, { r: 2, w: WINDOW, t: NOW, percent: 73 }]) {
      expect(plan({ selfAdvertisement })).toEqual([]);
    }
  });

  it('does not mutate its input', () => {
    const alice = contact('alice000001');
    const self = measuredAdvertisement();
    const prior = advertisement(1, WINDOW, NOW - 1);
    const input = {
      powerMode: 'emergency',
      selfAdvertisement: self,
      lastSent: { [alice.id]: prior },
      groups: [group('g1', [alice])],
    };
    const snapshot = JSON.parse(JSON.stringify(input));
    planDutyAdvertisementSends(input);
    expect(input).toEqual(snapshot);
  });
});

describe('duty session invocation layer', () => {
  it('calls the injected stage-2b wire once for each positive decision with the exact pair', async () => {
    const first = positiveDecision('alice000001');
    const second = positiveDecision('bob00000001');
    const skipped = { ...positiveDecision('carol000001'), send: false };
    const wire = { send: vi.fn(async () => true) };
    const session = createDutySession({ wire });
    const results = await session.send([first, skipped, second]);
    expect(wire.send).toHaveBeenCalledTimes(2);
    expect(wire.send).toHaveBeenNthCalledWith(1, first.contact, first.advertisement);
    expect(wire.send).toHaveBeenNthCalledWith(2, second.contact, second.advertisement);
    expect(results).toEqual([
      { contact: first.contact, advertisement: first.advertisement, ok: true },
      { contact: second.contact, advertisement: second.advertisement, ok: true },
    ]);
  });

  it('contains one recipient failure and still attempts the remaining recipients', async () => {
    const first = positiveDecision('alice000001');
    const failed = positiveDecision('failed00001');
    const last = positiveDecision('zed00000001');
    const wire = {
      send: vi.fn(async c => {
        if (c === failed.contact) throw new Error('deposit failed');
        return c !== first.contact;
      }),
    };
    const dbg = vi.fn();
    const session = createDutySession({ wire, dbg });
    const results = await session.send([first, failed, last]);
    expect(wire.send).toHaveBeenCalledTimes(3);
    expect(wire.send).toHaveBeenNthCalledWith(3, last.contact, last.advertisement);
    expect(results.map(r => r.ok)).toEqual([false, false, true]);
    expect(dbg).toHaveBeenCalledTimes(1);
  });

  it('reports false without throwing when the wire bridge is absent or malformed', async () => {
    const decision = positiveDecision();
    for (const wire of [null, {}, () => { throw new Error('bridge'); }]) {
      const session = createDutySession({ wire });
      await expect(session.send([decision])).resolves.toEqual([
        { contact: decision.contact, advertisement: decision.advertisement, ok: false },
      ]);
    }
  });

  it('ignores malformed decision input rather than inventing sends', async () => {
    const wire = { send: vi.fn(async () => true) };
    const session = createDutySession({ wire });
    await expect(session.send(null)).resolves.toEqual([]);
    await expect(session.send([null, { send: false }, { send: true }])).resolves.toEqual([]);
    expect(wire.send).not.toHaveBeenCalled();
  });

  it('carries a measured advertisement through policy, the real stage-2b primitive, and the memory record', async () => {
    const alice = contact('alice000001');
    const bob = contact('bob00000001');
    const presence = createDutyPresence({
      battery: () => ({ available: true, charging: false, percent: 73 }),
      now: () => NOW,
    });
    const selfAdvertisement = presence.measure();
    expect(selfAdvertisement).toEqual(measuredAdvertisement(2));
    const decisions = plan({
      selfAdvertisement,
      groups: [group('g1', [alice, bob])],
    });
    expect(decisions.map(d => d.send)).toEqual([true, true]);

    const encryptFor = vi.fn(async () => 'direct-ratchet-ciphertext');
    const relaySend = vi.fn(async () => true);
    const wire = createDutyMailboxWire({
      encryptFor,
      relaySend,
      myId: 'me0000000000',
      myPubB64: 'me-pub',
      myName: 'Me',
      now: () => NOW + 1000,
    });
    const session = createDutySession({ wire });
    const results = await session.send(decisions);
    expect(results.map(r => r.ok)).toEqual([true, true]);
    expect(encryptFor).toHaveBeenCalledTimes(2);
    expect(encryptFor).toHaveBeenNthCalledWith(1, encodeDutyMailboxPayload(selfAdvertisement), alice.pubB64);
    expect(relaySend).toHaveBeenCalledTimes(2);
    expect(relaySend.mock.calls[0][0]).toBe(alice.id);
    expect(relaySend.mock.calls[0][1]).toMatchObject({ to: alice.id, isProfile: true, payload: 'direct-ratchet-ciphertext' });
    expect(relaySend.mock.calls[0][2]).toBe(alice.pubB64);

    const lastSent = {};
    for (const result of results) if (result.ok) lastSent[result.contact.id] = result.advertisement;
    const secondPass = plan({
      selfAdvertisement,
      lastSent,
      groups: [group('g1', [alice, bob])],
    });
    expect(secondPass.map(d => d.send)).toEqual([false, false]);
  });
});

describe('stage boundary source guards', () => {
  const policySource = readFileSync(new URL('../src/app/duty-policy.js', import.meta.url), 'utf8');
  const sessionSource = readFileSync(new URL('../src/app/duty-session.js', import.meta.url), 'utf8');

  it('the policy part has no network, storage, timer, or DOM access', () => {
    for (const forbidden of [
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bWebSocket\b/,
      /\bsetTimeout\s*\(/,
      /\bsetInterval\s*\(/,
      /\brequestAnimationFrame\s*\(/,
      /\bsetImmediate\s*\(/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /\bindexedDB\b/,
      /\bdocument\s*[.\[]/,
      /\bwindow\s*[.\[]/,
      /\bDate\.now\b/,
    ]) {
      expect(policySource, String(forbidden)).not.toMatch(forbidden);
    }
    expect(policySource).not.toContain('import(');
  });

  it('the invocation layer has no scheduler, storage, DOM, clock, or settings access', () => {
    for (const forbidden of [
      /\bsetTimeout\s*\(/,
      /\bsetInterval\s*\(/,
      /\brequestAnimationFrame\s*\(/,
      /\bsetImmediate\s*\(/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /\bindexedDB\b/,
      /\bdocument\s*[.\[]/,
      /\bwindow\s*[.\[]/,
      /\bDate\.now\b/,
    ]) {
      expect(sessionSource, String(forbidden)).not.toMatch(forbidden);
    }
    expect(sessionSource).not.toContain('planDutyWindow');
    expect(sessionSource).not.toContain('powerMode');
  });
});
