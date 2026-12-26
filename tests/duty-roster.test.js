import { describe, it, expect } from 'vitest';
import { DUTY_WINDOW_MS, getDutyWindow, batteryRank, decideDuty, isDuty } from '../src/app/duty-roster.js';

describe('duty roster windows', () => {
  it('changes windows exactly at the 10-minute boundary (9:59.999 vs 10:00.000)', () => {
    const before = getDutyWindow(DUTY_WINDOW_MS - 1);
    const at = getDutyWindow(DUTY_WINDOW_MS);
    expect(before).toEqual({ number: 0, start: 0 });
    expect(at).toEqual({ number: 1, start: DUTY_WINDOW_MS });
    expect(at.number).not.toBe(before.number);
  });

  it('aligns windows to every hour boundary', () => {
    const hour = 60 * 60 * 1000;
    expect(getDutyWindow(hour - 1)).toEqual({ number: 5, start: 5 * DUTY_WINDOW_MS });
    expect(getDutyWindow(hour)).toEqual({ number: 6, start: hour });
    expect(hour % DUTY_WINDOW_MS).toBe(0);
  });

  it('uses the same arithmetic away from the epoch and rejects a non-finite clock', () => {
    const base = 1_766_000_000_000;
    const w = getDutyWindow(base);
    expect(w.start).toBe(w.number * DUTY_WINDOW_MS);
    expect(base - w.start).toBeGreaterThanOrEqual(0);
    expect(base - w.start).toBeLessThan(DUTY_WINDOW_MS);
    expect(getDutyWindow(NaN)).toBeNull();
    expect(getDutyWindow(Infinity)).toBeNull();
  });
});

describe('battery rank', () => {
  it('charging outranks every battery-driven percentage, including a high one', () => {
    expect(batteryRank({ available: true, charging: true, percent: 95 })).toBe(3);
    expect(batteryRank({ available: true, charging: false, percent: 95 })).toBe(2);
    expect(batteryRank({ available: true, charging: true, percent: 5 })).toBe(3);
  });

  it('pins the 50% and 20% boundaries without off-by-one drift', () => {
    expect(batteryRank({ available: true, charging: false, percent: 51 })).toBe(2);
    expect(batteryRank({ available: true, charging: false, percent: 50 })).toBe(1);
    expect(batteryRank({ available: true, charging: false, percent: 20 })).toBe(1);
    expect(batteryRank({ available: true, charging: false, percent: 19 })).toBe(0);
  });

  it('honestly returns null when battery state is unavailable or malformed', () => {
    expect(batteryRank({ available: false, charging: true, percent: 100 })).toBeNull();
    expect(batteryRank({ available: true, charging: false, percent: null })).toBeNull();
    expect(batteryRank({ available: true, charging: false, percent: -1 })).toBeNull();
    expect(batteryRank({ available: true, charging: false, percent: 101 })).toBeNull();
    expect(batteryRank(null)).toBeNull();
  });

  it('returns only a coarse rank primitive, never a structure carrying raw percent', () => {
    const rank = batteryRank({ available: true, charging: false, percent: 73 });
    expect(rank).toBe(2);
    expect(typeof rank).toBe('number');
    expect(rank).not.toBe(73);
    expect(JSON.stringify(rank)).not.toContain('73');
  });
});

describe('duty decision', () => {
  const abc = [
    { id: 'charlie', rank: 2 },
    { id: 'alice', rank: 2 },
    { id: 'bob', rank: 2 },
  ];

  it('is deterministic when the same roster arrives in a different order', () => {
    const reversed = [...abc].reverse();
    const shuffled = [abc[1], abc[2], abc[0]];
    for (const windowNumber of [0, 1, 2, 7, 123456]) {
      const expected = decideDuty(abc, windowNumber);
      expect(decideDuty(reversed, windowNumber)).toBe(expected);
      expect(decideDuty(shuffled, windowNumber)).toBe(expected);
    }
  });

  it('rotates equally ranked holders through consecutive windows until everyone has a turn', () => {
    const sequence = [0, 1, 2, 3, 4, 5].map(w => decideDuty(abc, w));
    expect(sequence).toEqual(['alice', 'bob', 'charlie', 'alice', 'bob', 'charlie']);
    expect(new Set(sequence.slice(0, 3))).toEqual(new Set(['alice', 'bob', 'charlie']));
    expect(sequence[0]).not.toBe(sequence[1]);
    expect(sequence[1]).not.toBe(sequence[2]);
  });

  it('selects a higher rank over lower ranks, so charging devices carry the listening burden', () => {
    const members = [
      { id: 'battery-high', rank: 2 },
      { id: 'charging', rank: 3 },
      { id: 'battery-low', rank: 0 },
    ];
    for (const windowNumber of [0, 1, 2, 99]) expect(decideDuty(members, windowNumber)).toBe('charging');
  });

  it('treats an unknown rank as below rank 0, but rotates when everyone is unknown', () => {
    expect(decideDuty([
      { id: 'unknown', rank: null },
      { id: 'low-but-known', rank: 0 },
    ], 0)).toBe('low-but-known');

    const allUnknown = [
      { id: 'u2', rank: null },
      { id: 'u1', rank: null },
    ];
    expect(decideDuty(allUnknown, 0)).toBe('u1');
    expect(decideDuty(allUnknown, 1)).toBe('u2');
    expect(decideDuty(allUnknown, 2)).toBe('u1');
  });

  it('returns null for an empty roster and the sole member for a one-person roster', () => {
    expect(decideDuty([], 0)).toBeNull();
    expect(decideDuty([{ id: 'me', rank: 0 }], 0)).toBe('me');
    expect(decideDuty([{ id: 'me', rank: null }], 0)).toBe('me');
  });

  it('does not let malformed rows outrank a valid duty holder', () => {
    expect(decideDuty([
      null,
      { id: '', rank: 3 },
      { id: 'valid', rank: 1 },
      { id: 'malformed-rank', rank: 99 },
    ], 0)).toBe('valid');
    expect(decideDuty('not-an-array', 0)).toBeNull();
    expect(decideDuty(abc, 0.5)).toBeNull();
  });

  it('keeps duplicate conflicting ids deterministic and fail-conservative', () => {
    const forward = [
      { id: 'device', rank: 3 },
      { id: 'device', rank: null },
      { id: 'other', rank: 2 },
    ];
    const backward = [...forward].reverse();
    expect(decideDuty(forward, 0)).toBe('other');
    expect(decideDuty(backward, 0)).toBe('other');
  });
});

describe('isDuty', () => {
  it('answers whether this window\'s duty holder is the given self id', () => {
    const members = [{ id: 'me', rank: 2 }, { id: 'peer', rank: 2 }];
    const holder = decideDuty(members, 0);
    expect(isDuty(members, 0, holder)).toBe(true);
    expect(isDuty(members, 0, holder === 'me' ? 'peer' : 'me')).toBe(false);
    expect(isDuty([], 0, 'me')).toBe(false);
    expect(isDuty(members, 0, '')).toBe(false);
  });
});
