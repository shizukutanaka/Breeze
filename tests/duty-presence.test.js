import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createDutyPresence, presenceAuthFields } from '../src/app/duty-presence.js';
import { decodeDutyAdvertisement, buildDutyRoster } from '../src/app/duty-wire.js';
import { DUTY_WINDOW_MS, decideDuty } from '../src/app/duty-roster.js';

const NOW = 20 * DUTY_WINDOW_MS + 1234;
const WINDOW = 20;

function presence(battery) {
  return createDutyPresence({ battery: () => battery, now: () => NOW });
}

function baseBeat() {
  return { id: 'self000001', pub: 'self-pub', name: 'Self', inst: 'inst0001', privatePresence: true };
}

function authInput() {
  return { pub: 'self-pub', name: 'Self', caps: null, inst: 'inst0001' };
}

describe('duty presence beat assembly', () => {
  it('turns a Battery API snapshot into a duty advertisement accepted by the duty-wire decoder', () => {
    const p = presence({ available: true, charging: false, percent: 73 });
    const prep = p.prepareBeat(baseBeat(), authInput());
    expect(prep.duty).toEqual({ r: 2, w: WINDOW, t: NOW });
    expect(decodeDutyAdvertisement(prep.duty)).toEqual(prep.duty);
    expect(Object.keys(prep.duty)).toEqual(['r', 'w', 't']);
    expect(JSON.stringify(prep.duty)).not.toContain('percent');
  });

  it('uses the coarse rank only at the rank boundaries, including charging', () => {
    expect(presence({ available: true, charging: true, percent: 5 }).measure()).toMatchObject({ r: 3 });
    expect(presence({ available: true, charging: false, percent: 50 }).measure()).toMatchObject({ r: 1 });
    expect(presence({ available: true, charging: false, percent: 19 }).measure()).toMatchObject({ r: 0 });
  });

  it('keeps the legacy beat body and legacy auth fields byte-identical when no battery is available', () => {
    const base = baseBeat();
    const prep = presence({ available: false }).prepareBeat(base, authInput());
    expect(prep.duty).toBeNull();
    expect(prep.body).toEqual(base);
    expect(Object.keys(prep.body)).toEqual(['id', 'pub', 'name', 'inst', 'privatePresence']);
    expect(prep.authFields).toEqual(['self-pub', 'Self', null, 'inst0001', true]);
  });

  it('signs a present duty after inst and before the private-presence marker without altering earlier fields', () => {
    const p = presence({ available: true, charging: false, percent: 73 });
    const prep = p.prepareBeat(baseBeat(), authInput());
    expect(prep.authFields).toEqual(['self-pub', 'Self', null, 'inst0001', prep.duty, true]);
    expect(prep.authFields).toHaveLength(6);
  });

  it('uses the measured object in both the body and signature input (no boundary-time split)', () => {
    const p = presence({ available: true, charging: false, percent: 73 });
    const prep = p.prepareBeat(baseBeat(), authInput());
    expect(prep.body.duty).toBe(prep.duty);
    expect(prep.authFields[4]).toBe(prep.duty);
  });

  it('presenceAuthFields alone preserves the optional positional contract', () => {
    const duty = { r: null, w: WINDOW, t: NOW };
    expect(presenceAuthFields({ pub: 'p', name: 'n', caps: ['x'], inst: 'i', duty, privatePresence: true }))
      .toEqual(['p', 'n', ['x'], 'i', duty, true]);
    expect(presenceAuthFields({ pub: 'p', name: 'n', caps: null, inst: 'i', privatePresence: true }))
      .toEqual(['p', 'n', null, 'i', true]);
  });
});

describe('presence response extraction and retention', () => {
  it('extracts a valid duty from a single-check response and returns defensive copies', () => {
    const p = presence({ available: false });
    const duty = { r: 1, w: WINDOW, t: NOW };
    expect(p.captureCheck('peer000001', { online: true, caps: [], duty })).toBe(true);
    const rows = p.advertisements();
    expect(rows).toEqual([{ id: 'peer000001', advertisement: duty }]);
    expect(rows[0].advertisement).not.toBe(duty);
    rows[0].advertisement.r = 3;
    expect(p.advertisements()[0].advertisement.r).toBe(1);
  });

  it('extracts duties from the batch-shaped top-level duty map', () => {
    const p = presence({ available: false });
    const alice = { r: 2, w: WINDOW, t: NOW };
    const bob = { r: null, w: WINDOW, t: NOW };
    const count = p.captureBatch({
      online: { alice000001: true, bob00000001: true },
      duty: { alice000001: alice, bob00000001: bob },
    });
    expect(count).toBe(2);
    expect(p.advertisements()).toEqual([
      { id: 'alice000001', advertisement: alice },
      { id: 'bob00000001', advertisement: bob },
    ]);
  });

  it('does not retain malformed duties, including when a malformed response replaces a valid one', () => {
    const p = presence({ available: false });
    expect(p.captureCheck('peer000001', { duty: { r: 2, w: WINDOW, t: NOW } })).toBe(true);
    for (const malformed of [
      { r: '2', w: WINDOW, t: NOW },
      { r: 2, w: WINDOW, t: NOW, percent: 73 },
      [2, WINDOW, NOW],
      null,
    ]) {
      expect(p.captureCheck('peer000001', { duty: malformed })).toBe(false);
      expect(p.advertisements()).toEqual([]);
      expect(p.captureCheck('peer000001', { duty: { r: 2, w: WINDOW, t: NOW } })).toBe(true);
    }
  });

  it('treats an id missing from a present batch duty map as no current advertisement', () => {
    const p = presence({ available: false });
    p.captureCheck('alice000001', { duty: { r: 2, w: WINDOW, t: NOW } });
    p.captureCheck('bob00000001', { duty: { r: 1, w: WINDOW, t: NOW } });
    p.captureBatch({
      online: { alice000001: true, bob00000001: true },
      duty: { bob00000001: { r: 1, w: WINDOW, t: NOW } },
    });
    expect(p.advertisements()).toEqual([{ id: 'bob00000001', advertisement: { r: 1, w: WINDOW, t: NOW } }]);
  });

  it('leaves existing advertisements alone for a legacy batch response with no duty map, then prunes deleted contacts', () => {
    const p = presence({ available: false });
    const duty = { r: 2, w: WINDOW, t: NOW };
    p.captureCheck('peer000001', { duty });
    expect(p.captureBatch({ online: { peer000001: true } })).toBe(0);
    expect(p.advertisements()).toEqual([{ id: 'peer000001', advertisement: duty }]);
    p.prune(new Set(['other000001']));
    expect(p.advertisements()).toEqual([]);
  });
});

describe('roster handoff', () => {
  it('combines held advertisements and the current self rank into buildDutyRoster input accepted by decideDuty', () => {
    const p = presence({ available: true, charging: false, percent: 21 });
    p.captureBatch({
      online: { alice000001: true, bob00000001: true },
      duty: {
        alice000001: { r: 2, w: WINDOW, t: NOW },
        bob00000001: { r: 3, w: WINDOW, t: NOW },
      },
    });
    const roster = p.roster('self000001', WINDOW, NOW);
    expect(roster).toEqual(buildDutyRoster('self000001', 1, [
      { id: 'alice000001', advertisement: { r: 2, w: WINDOW, t: NOW } },
      { id: 'bob00000001', advertisement: { r: 3, w: WINDOW, t: NOW } },
    ], WINDOW, NOW));
    expect(roster).toEqual([
      { id: 'self000001', rank: 1 },
      { id: 'alice000001', rank: 2 },
      { id: 'bob00000001', rank: 3 },
    ]);
    expect(decideDuty(roster, WINDOW)).toBe('bob00000001');
  });

  it('keeps malformed or stale advertisements below every known rank in the decideDuty handoff', () => {
    const p = presence({ available: true, charging: false, percent: 10 });
    const staleTime = NOW - (2 * DUTY_WINDOW_MS) - 1;
    p.captureCheck('stale000001', { duty: { r: 3, w: WINDOW - 2, t: staleTime } });
    const roster = p.roster('self000001', WINDOW, NOW);
    expect(roster).toEqual([
      { id: 'self000001', rank: 0 },
      { id: 'stale000001', rank: null },
    ]);
    expect(decideDuty(roster, WINDOW)).toBe('self000001');
  });
});

describe('deployed wiring shape', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

  it('loads the adapter dynamically, exposes window.__breezeDuty, and does not create a static precache requirement', () => {
    expect(html).toContain("import('./src/app/duty-presence.js')");
    expect(html).not.toContain("from './src/app/duty-presence.js'");
    expect(html).toContain('window.__breezeDuty = _dutyPresence');
  });

  it('routes the beat through prepareBeat and sends the prepared body', () => {
    expect(html).toContain('globalThis.__breezeDuty?.prepareBeat(baseBeat');
    expect(html).toContain("postAPIRelay(relay, '/presence', { ...prep.body");
    expect(html).toContain('JSON.stringify(prep.authFields)');
  });

  it('captures batch responses and prunes retained advertisements with the presence caches', () => {
    expect(html).toContain('globalThis.__breezeDuty?.captureBatch(d)');
    expect(html).toContain('globalThis.__breezeDuty?.prune(liveIds)');
  });
});
