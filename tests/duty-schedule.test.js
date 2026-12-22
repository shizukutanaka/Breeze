import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DUTY_WINDOW_MS, decideDuty } from '../src/app/duty-roster.js';
import { planDutyWindow, nextDutyWindow } from '../src/app/duty-schedule.js';

const WINDOW = 20;
const WINDOW_START = WINDOW * DUTY_WINDOW_MS;
const NOW = WINDOW_START + 1234;
const END = WINDOW_START + DUTY_WINDOW_MS;

const tied = [
  { id: 'charlie', rank: 2 },
  { id: 'alice', rank: 2 },
  { id: 'bob', rank: 2 },
];

describe('planDutyWindow', () => {
  it('plans a self-duty window with duty role, self id, and the window end as the next check', () => {
    const roster = [{ id: 'me', rank: 3 }, { id: 'peer', rank: 0 }];
    expect(decideDuty(roster, WINDOW)).toBe('me');
    expect(planDutyWindow('me', roster, WINDOW, NOW)).toEqual({
      role: 'duty',
      dutyId: 'me',
      windowEndMs: END,
      nextCheckMs: END,
    });
  });

  it('plans a rest window with the highest-ranked peer as duty and the same boundary wake', () => {
    const roster = [
      { id: 'me', rank: 0 },
      { id: 'peer-low', rank: 1 },
      { id: 'peer-charging', rank: 3 },
    ];
    expect(decideDuty(roster, WINDOW)).toBe('peer-charging');
    expect(planDutyWindow('me', roster, WINDOW, NOW)).toEqual({
      role: 'rest',
      dutyId: 'peer-charging',
      windowEndMs: END,
      nextCheckMs: END,
    });
  });

  it('matches decideDuty exactly through tie rotation, independent of roster order', () => {
    const shuffled = [tied[1], tied[2], tied[0]];
    for (const windowNumber of [0, 1, 2, 3, 7, 123]) {
      const now = windowNumber * DUTY_WINDOW_MS + 1;
      for (const selfId of ['alice', 'bob', 'charlie']) {
        const forward = planDutyWindow(selfId, tied, windowNumber, now);
        const backward = planDutyWindow(selfId, [...shuffled].reverse(), windowNumber, now);
        const holder = decideDuty(tied, windowNumber);
        expect(forward).toEqual(backward);
        expect(forward.dutyId).toBe(holder);
        expect(forward.role).toBe(holder === selfId ? 'duty' : 'rest');
      }
    }
  });

  it('still alternates duty when every rank is honestly unknown', () => {
    const roster = [{ id: 'u2', rank: null }, { id: 'u1', rank: null }];
    expect(planDutyWindow('u1', roster, 0, 1)).toMatchObject({ role: 'duty', dutyId: 'u1' });
    expect(planDutyWindow('u1', roster, 1, DUTY_WINDOW_MS + 1)).toMatchObject({ role: 'rest', dutyId: 'u2' });
    expect(planDutyWindow('u1', roster, 2, 2 * DUTY_WINDOW_MS + 1)).toMatchObject({ role: 'duty', dutyId: 'u1' });
  });

  it('computes the exclusive window end at exact epoch-aligned boundaries', () => {
    const roster = [{ id: 'me', rank: null }];
    for (const now of [WINDOW_START, END - 1]) {
      expect(planDutyWindow('me', roster, WINDOW, now)).toMatchObject({
        windowEndMs: END,
        nextCheckMs: END,
      });
    }
  });

  it('does not mutate or silently reinterpret a valid roster', () => {
    const roster = [{ id: 'me', rank: 1 }, { id: 'peer', rank: 2 }];
    const before = JSON.stringify(roster);
    const plan = planDutyWindow('me', roster, WINDOW, NOW);
    expect(JSON.stringify(roster)).toBe(before);
    expect(plan.dutyId).toBe('peer');
    expect(plan.role).toBe('rest');
  });
});

describe('planDutyWindow invalid inputs', () => {
  const roster = [{ id: 'me', rank: 1 }, { id: 'peer', rank: 2 }];

  it('returns null rather than throwing or inventing a role when self is absent', () => {
    for (const selfId of ['missing', '', null, undefined, 7]) {
      expect(planDutyWindow(selfId, roster, WINDOW, NOW)).toBeNull();
    }
  });

  it('returns null for an empty or non-array roster', () => {
    for (const bad of [[], null, undefined, 'roster', { id: 'me', rank: 1 }]) {
      expect(planDutyWindow('me', bad, WINDOW, NOW)).toBeNull();
    }
  });

  it('accepts a self row whose rank is unknown or malformed because decideDuty owns rank meaning', () => {
    expect(planDutyWindow('me', [{ id: 'me', rank: null }], WINDOW, NOW)).not.toBeNull();
    expect(planDutyWindow('me', [{ id: 'me', rank: 99 }], WINDOW, NOW)).toMatchObject({ role: 'duty', dutyId: 'me' });
  });

  it('returns null for negative, non-integer, or non-finite window numbers', () => {
    for (const bad of [-1, 0.5, NaN, Infinity, -Infinity, '20']) {
      expect(planDutyWindow('me', roster, bad, NOW)).toBeNull();
    }
  });

  it('returns null for a non-finite or non-numeric clock input instead of reading a clock itself', () => {
    for (const bad of [NaN, Infinity, -Infinity, 'now', null, undefined]) {
      expect(planDutyWindow('me', roster, WINDOW, bad)).toBeNull();
    }
  });
});

describe('nextDutyWindow', () => {
  it('returns the next self-duty window in the tied rotation cycle', () => {
    expect(nextDutyWindow('alice', tied, 0, 6)).toBe(0);
    expect(nextDutyWindow('bob', tied, 0, 6)).toBe(1);
    expect(nextDutyWindow('charlie', tied, 0, 6)).toBe(2);
    expect(nextDutyWindow('alice', tied, 1, 6)).toBe(3);
    expect(nextDutyWindow('bob', tied, 4, 6)).toBe(4);
    expect(nextDutyWindow('charlie', tied, 4, 6)).toBe(5);
  });

  it('returns null when no self-duty window occurs inside the requested range', () => {
    expect(nextDutyWindow('alice', tied, 1, 2)).toBeNull();
    expect(nextDutyWindow('charlie', tied, 0, 2)).toBeNull();
  });

  it('uses the same highest-rank and unknown-rank rules as decideDuty', () => {
    const ranked = [
      { id: 'me', rank: 2 },
      { id: 'charging', rank: 3 },
      { id: 'unknown', rank: null },
    ];
    expect(nextDutyWindow('me', ranked, 0, 10)).toBeNull();
    const allUnknown = [{ id: 'me', rank: null }, { id: 'peer', rank: null }];
    expect(nextDutyWindow('me', allUnknown, 0, 4)).toBe(decideDuty(allUnknown, 0) === 'me' ? 0 : 1);
  });

  it('does not mutate the roster while scanning', () => {
    const roster = [{ id: 'me', rank: 2 }, { id: 'peer', rank: 2 }];
    const before = JSON.stringify(roster);
    expect(nextDutyWindow('me', roster, 9, 5)).not.toBeNull();
    expect(JSON.stringify(roster)).toBe(before);
  });
});

describe('nextDutyWindow invalid inputs', () => {
  const roster = [{ id: 'me', rank: 1 }, { id: 'peer', rank: 1 }];

  it('returns null when self is absent or the roster is empty or malformed as a container', () => {
    for (const selfId of ['missing', '', null, 7]) {
      expect(nextDutyWindow(selfId, roster, 0, 4)).toBeNull();
    }
    for (const bad of [[], null, undefined, 'roster', { id: 'me' }]) {
      expect(nextDutyWindow('me', bad, 0, 4)).toBeNull();
    }
  });

  it('returns null for a negative or non-integer starting window', () => {
    for (const bad of [-1, 0.5, NaN, Infinity, '0']) {
      expect(nextDutyWindow('me', roster, bad, 4)).toBeNull();
    }
  });

  it('returns null for a negative, zero, non-integer, or non-finite maxWindows bound', () => {
    for (const bad of [-1, 0, 0.5, NaN, Infinity, '4', null, undefined]) {
      expect(nextDutyWindow('me', roster, 0, bad)).toBeNull();
    }
  });
});

describe('hostile input objects', () => {
  it('returns null rather than throwing when a roster row accessor throws', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'id', {
      enumerable: true,
      get() { throw new Error('getter'); },
    });
    const withHostileSelfOnly = [hostile, { id: 'peer', rank: 1 }];
    const withValidSelfAndHostilePeer = [{ id: 'me', rank: 1 }, hostile];
    expect(planDutyWindow('me', withHostileSelfOnly, WINDOW, NOW)).toBeNull();
    expect(planDutyWindow('me', withValidSelfAndHostilePeer, WINDOW, NOW)).toBeNull();
    expect(nextDutyWindow('me', withHostileSelfOnly, WINDOW, 4)).toBeNull();
    expect(nextDutyWindow('me', withValidSelfAndHostilePeer, WINDOW, 4)).toBeNull();
  });
});

describe('purity boundary', () => {
  it('has no network, storage, timer, DOM, or direct clock dependency', () => {
    const source = readFileSync(new URL('../src/app/duty-schedule.js', import.meta.url), 'utf8');
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'indexedDB', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval', 'document.', 'Date.now', 'performance.now', 'navigator.getBattery']) {
      expect(source).not.toContain(forbidden);
    }
  });
});
