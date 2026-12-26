import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  DUTY_ADVERTISEMENT_MAX_AGE_MS,
  DUTY_ADVERTISEMENT_MAX_FUTURE_MS,
  encodeDutyAdvertisement,
  decodeDutyAdvertisement,
  isDutyAdvertisementFresh,
  freshDutyRank,
  buildDutyRoster,
} from '../src/app/duty-wire.js';
import { DUTY_WINDOW_MS, decideDuty, getDutyWindow } from '../src/app/duty-roster.js';

const TARGET_WINDOW = 20;
const TARGET_START = TARGET_WINDOW * DUTY_WINDOW_MS;
const NOW = TARGET_START + 1_000;

function advertisement(rank, measuredAtMs) {
  const encoded = encodeDutyAdvertisement(rank, measuredAtMs);
  expect(encoded).not.toBeNull();
  return encoded;
}

describe('duty advertisement encoding and decoding', () => {
  it('round-trips every representable rank exactly, including null', () => {
    for (const rank of [0, 1, 2, 3, null]) {
      const encoded = encodeDutyAdvertisement(rank, NOW);
      expect(encoded).toEqual({ r: rank, w: TARGET_WINDOW, t: NOW });
      expect(Object.keys(encoded).sort()).toEqual(['r', 't', 'w']);
      expect(decodeDutyAdvertisement(encoded)).toEqual(encoded);
    }
  });

  it('derives the advertised window from the measurement time', () => {
    const measuredAt = (37 * DUTY_WINDOW_MS) + 123;
    const encoded = encodeDutyAdvertisement(2, measuredAt);
    expect(encoded.w).toBe(37);
    expect(encoded.w).toBe(getDutyWindow(measuredAt).number);
  });

  it('returns an independent decoded copy rather than aliasing the received object', () => {
    const received = advertisement(1, NOW);
    const decoded = decodeDutyAdvertisement(received);
    expect(decoded).not.toBe(received);
    received.r = 3;
    expect(decoded.r).toBe(1);
  });

  it('does not admit a structured rank object, so raw battery percentages cannot ride along', () => {
    expect(encodeDutyAdvertisement({ rank: 2, percent: 73 }, NOW)).toBeNull();
    expect(decodeDutyAdvertisement({ r: 2, w: TARGET_WINDOW, t: NOW, percent: 73 })).toBeNull();
  });
});

describe('strict malformed-advertisement rejection', () => {
  const malformed = [
    ['null', null],
    ['array', [2, TARGET_WINDOW, NOW]],
    ['string', '2,20,12000000'],
    ['missing rank', { w: TARGET_WINDOW, t: NOW }],
    ['missing window', { r: 2, t: NOW }],
    ['missing time', { r: 2, w: TARGET_WINDOW }],
    ['extra field', { r: 2, w: TARGET_WINDOW, t: NOW, x: true }],
    ['string rank', { r: '2', w: TARGET_WINDOW, t: NOW }],
    ['decimal rank', { r: 1.5, w: TARGET_WINDOW, t: NOW }],
    ['negative rank', { r: -1, w: TARGET_WINDOW, t: NOW }],
    ['rank above range', { r: 4, w: TARGET_WINDOW, t: NOW }],
    ['NaN rank', { r: NaN, w: TARGET_WINDOW, t: NOW }],
    ['negative window', { r: 2, w: -1, t: NOW }],
    ['decimal window', { r: 2, w: TARGET_WINDOW + 0.5, t: NOW }],
    ['string window', { r: 2, w: String(TARGET_WINDOW), t: NOW }],
    ['NaN time', { r: 2, w: TARGET_WINDOW, t: NaN }],
    ['infinite time', { r: 2, w: TARGET_WINDOW, t: Infinity }],
    ['string time', { r: 2, w: TARGET_WINDOW, t: String(NOW) }],
  ];

  it('rejects every malformed shape as absent, without throwing', () => {
    for (const [name, value] of malformed) {
      expect(decodeDutyAdvertisement(value), name).toBeNull();
      expect(isDutyAdvertisementFresh(value, TARGET_WINDOW, NOW), name).toBe(false);
      expect(freshDutyRank(value, TARGET_WINDOW, NOW), name).toBeNull();
    }
  });

  it('does not throw for hostile objects whose accessors throw', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'r', {
      enumerable: true,
      get() { throw new Error('getter'); },
    });
    Object.defineProperty(hostile, 'w', { enumerable: true, value: TARGET_WINDOW });
    Object.defineProperty(hostile, 't', { enumerable: true, value: NOW });
    expect(decodeDutyAdvertisement(hostile)).toBeNull();
    expect(isDutyAdvertisementFresh(hostile, TARGET_WINDOW, NOW)).toBe(false);
  });
});

describe('receiver-computed freshness', () => {
  it('uses an advertisement from the same window', () => {
    const ad = advertisement(2, TARGET_START + 500);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, NOW)).toBe(true);
    expect(freshDutyRank(ad, TARGET_WINDOW, NOW)).toBe(2);
  });

  it('uses an advertisement from the previous window while it is within the age bound', () => {
    const ad = advertisement(3, TARGET_START - 1);
    expect(ad.w).toBe(TARGET_WINDOW - 1);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, TARGET_START + DUTY_WINDOW_MS - 1)).toBe(true);
  });

  it('accepts age exactly two windows and rejects one millisecond beyond it', () => {
    const ad = advertisement(1, TARGET_START);
    const boundaryNow = TARGET_START + DUTY_ADVERTISEMENT_MAX_AGE_MS;
    expect(DUTY_ADVERTISEMENT_MAX_AGE_MS).toBe(2 * DUTY_WINDOW_MS);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, boundaryNow)).toBe(true);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, boundaryNow + 1)).toBe(false);
  });

  it('rejects an advertisement whose window is two or more behind the target', () => {
    const ad = advertisement(3, TARGET_START - (2 * DUTY_WINDOW_MS));
    expect(ad.w).toBe(TARGET_WINDOW - 2);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, NOW)).toBe(false);
    expect(freshDutyRank(ad, TARGET_WINDOW, NOW)).toBeNull();
  });

  it('accepts future lead exactly one window and rejects one millisecond beyond it', () => {
    const now = TARGET_START;
    const futureWindow = TARGET_WINDOW + 1;
    const atBoundary = advertisement(2, now + DUTY_ADVERTISEMENT_MAX_FUTURE_MS);
    const pastBoundary = advertisement(2, now + DUTY_ADVERTISEMENT_MAX_FUTURE_MS + 1);
    expect(DUTY_ADVERTISEMENT_MAX_FUTURE_MS).toBe(DUTY_WINDOW_MS);
    expect(atBoundary.w).toBe(futureWindow);
    expect(pastBoundary.w).toBe(futureWindow);
    expect(isDutyAdvertisementFresh(atBoundary, futureWindow, now)).toBe(true);
    expect(isDutyAdvertisementFresh(pastBoundary, futureWindow, now)).toBe(false);
  });

  it('rejects malformed target windows and clocks instead of inventing freshness', () => {
    const ad = advertisement(2, NOW);
    for (const windowNumber of [-1, 0.5, NaN, '20']) {
      expect(isDutyAdvertisementFresh(ad, windowNumber, NOW)).toBe(false);
    }
    for (const nowMs of [NaN, Infinity, 'now']) {
      expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, nowMs)).toBe(false);
    }
  });
});

describe('duty roster assembly', () => {
  it('includes self and passes missing, malformed, or stale peer ranks as null', () => {
    const fresh = advertisement(3, NOW);
    const stale = advertisement(2, NOW - DUTY_ADVERTISEMENT_MAX_AGE_MS - 1);
    const peers = [
      { id: 'fresh-peer', advertisement: fresh },
      { id: 'stale-peer', advertisement: stale },
      { id: 'missing-peer', advertisement: null },
      { id: 'malformed-peer', advertisement: { r: '3', w: TARGET_WINDOW, t: NOW } },
    ];
    const roster = buildDutyRoster('self', 1, peers, TARGET_WINDOW, NOW);
    expect(roster).toEqual([
      { id: 'self', rank: 1 },
      { id: 'fresh-peer', rank: 3 },
      { id: 'stale-peer', rank: null },
      { id: 'missing-peer', rank: null },
      { id: 'malformed-peer', rank: null },
    ]);
  });

  it('keeps an honestly unknown fresh null rank as null', () => {
    const ad = advertisement(null, NOW);
    expect(isDutyAdvertisementFresh(ad, TARGET_WINDOW, NOW)).toBe(true);
    expect(freshDutyRank(ad, TARGET_WINDOW, NOW)).toBeNull();
    expect(buildDutyRoster('self', null, [{ id: 'peer', advertisement: ad }], TARGET_WINDOW, NOW)).toEqual([
      { id: 'self', rank: null },
      { id: 'peer', rank: null },
    ]);
  });

  it('skips unidentifiable peer rows without throwing and normalizes a malformed self rank to unknown', () => {
    const roster = buildDutyRoster('self', 99, [
      null,
      { advertisement: advertisement(3, NOW) },
      { id: '', advertisement: advertisement(3, NOW) },
      { id: 'peer', advertisement: advertisement(2, NOW) },
    ], TARGET_WINDOW, NOW);
    expect(roster).toEqual([
      { id: 'self', rank: null },
      { id: 'peer', rank: 2 },
    ]);
  });

  it('keeps an identified peer as unknown when its advertisement accessor throws', () => {
    const peer = { id: 'peer' };
    Object.defineProperty(peer, 'advertisement', {
      get() { throw new Error('getter'); },
    });
    expect(buildDutyRoster('self', 1, [peer], TARGET_WINDOW, NOW)).toEqual([
      { id: 'self', rank: 1 },
      { id: 'peer', rank: null },
    ]);
  });

  it('feeds decideDuty deterministically when peer advertisements arrive in a different order', () => {
    const peers = [
      { id: 'charlie', advertisement: advertisement(2, TARGET_START + 100) },
      { id: 'alice', advertisement: advertisement(2, TARGET_START + 200) },
      { id: 'unknown', advertisement: null },
    ];
    const forward = buildDutyRoster('self', 2, peers, TARGET_WINDOW, NOW);
    const backward = buildDutyRoster('self', 2, [...peers].reverse(), TARGET_WINDOW, NOW);
    for (const windowNumber of [TARGET_WINDOW, TARGET_WINDOW + 1, TARGET_WINDOW + 2, TARGET_WINDOW + 17]) {
      expect(decideDuty(forward, windowNumber)).toBe(decideDuty(backward, windowNumber));
    }
  });
});

describe('purity boundary', () => {
  it('has no network, storage, timer, DOM, or battery API dependency', () => {
    const source = readFileSync(new URL('../src/app/duty-wire.js', import.meta.url), 'utf8');
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'indexedDB', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval', 'document.', 'navigator.getBattery']) {
      expect(source).not.toContain(forbidden);
    }
  });
});
