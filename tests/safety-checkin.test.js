// Safety Check-in broadcast: wire payload strictness (fail-closed,
// P-13), cooldown fences, recipient planning, TTL markers, and the
// engine's fan-out over the existing transports with fake deps.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  CAPS_SAFETY, SAFETY_TTL_MS, SAFETY_COOLDOWN_SAME_MS, SAFETY_COOLDOWN_ANY_MS,
  sanitizeSafetyKind, buildSafetyPayload, parseSafetyPayload,
  sanitizeSafetyStatus, safetyStatusActive, planSafetyRecipients,
  createSafetyCooldown, createSafetyCheckin,
} from '../src/app/safety-checkin.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('wire payload', () => {
  it('round-trips both kinds and carries nothing else', () => {
    for (const kind of ['safe', 'help']) {
      const wire = buildSafetyPayload(kind);
      expect(parseSafetyPayload(wire)).toEqual({ kind });
      // v1 has NO location field — the payload keys are exactly these.
      expect(Object.keys(JSON.parse(wire)).sort()).toEqual(['kind', 'type', 'v']);
    }
    expect(buildSafetyPayload('ok')).toBeNull();
    expect(buildSafetyPayload('')).toBeNull();
    expect(buildSafetyPayload(null)).toBeNull();
  });

  it('fails closed on every malformed shape (P-13)', () => {
    const bad = [
      null, undefined, 42, {}, [], '', 'not json', '{', '[]', '{}', 'null', '"safety"',
      '{"type":"safety"}',
      '{"type":"safety","v":1}',
      '{"type":"safety","v":1,"kind":"ok"}',
      '{"type":"safety","v":1,"kind":"SAFE"}',
      '{"type":"safety","v":1,"kind":" safe"}',
      '{"type":"safety","v":1,"kind":"__proto__"}',
      '{"type":"safety","v":2,"kind":"safe"}',
      '{"type":"safety","v":"1","kind":"safe"}',
      '{"type":"location","v":1,"kind":"safe"}',
      '{"type":"safety","v":1,"kind":null}',
      '{"type":"safety","v":1,"kind":["safe"]}',
    ];
    for (const b of bad) expect(parseSafetyPayload(b)).toBeNull();
    // Oversized input is refused before parsing.
    expect(parseSafetyPayload('{"type":"safety","v":1,"kind":"safe","pad":"' + 'x'.repeat(600) + '"}')).toBeNull();
  });

  it('a payload smuggling coordinates still yields only the kind', () => {
    const p = parseSafetyPayload('{"type":"safety","v":1,"kind":"help","lat":35.6,"lng":139.7,"loc":{"lat":1,"lng":2}}');
    expect(p).toEqual({ kind: 'help' });
    expect(JSON.stringify(p)).not.toContain('35.6');
  });
});

describe('stored status + TTL', () => {
  const now = 1_700_000_000_000;
  it('sanitizes stored records and rejects garbage', () => {
    expect(sanitizeSafetyStatus({ kind: 'safe', ts: 100, at: 200 })).toEqual({ kind: 'safe', ts: 100, at: 200 });
    expect(sanitizeSafetyStatus({ kind: 'help', ts: 100 })).toEqual({ kind: 'help', ts: 100, at: 100 });
    expect(sanitizeSafetyStatus({ kind: 'ok', ts: 100 })).toBeNull();
    expect(sanitizeSafetyStatus({ kind: 'safe', ts: 0 })).toBeNull();
    expect(sanitizeSafetyStatus({ kind: 'safe', ts: -5 })).toBeNull();
    expect(sanitizeSafetyStatus({ kind: 'safe', ts: NaN })).toBeNull();
    expect(sanitizeSafetyStatus(null)).toBeNull();
    expect(sanitizeSafetyStatus('safe')).toBeNull();
    expect(sanitizeSafetyStatus([])).toBeNull();
  });

  it('is active inside 24h from receipt and dead at the boundary', () => {
    const st = { kind: 'safe', ts: now - 1000, at: now - 1000 };
    expect(safetyStatusActive(st, now)).toBe(true);
    expect(safetyStatusActive(st, now + SAFETY_TTL_MS - 1000 - 1)).toBe(true);
    expect(safetyStatusActive(st, now + SAFETY_TTL_MS - 1000)).toBe(false);
    expect(safetyStatusActive(null, now)).toBe(false);
    expect(safetyStatusActive({ kind: 'safe', ts: 'x' }, now)).toBe(false);
  });

  it('a far-future sender clock cannot pin the marker forever', () => {
    // ts is display-only; the TTL runs from local receipt time `at`.
    const st = { kind: 'help', ts: now + 365 * 24 * 3600 * 1000, at: now };
    expect(safetyStatusActive(st, now + SAFETY_TTL_MS)).toBe(false);
  });
});

describe('recipient planning', () => {
  it('keeps only reachable 1:1 contacts', () => {
    const contacts = [
      { id: 'a', pubB64: 'PA' },
      { id: 'b', pubB64: 'PB', isGroup: true },
      { id: 'c', pubB64: 'PC', blocked: true },
      { id: 'd' },
      { id: 'e', pubB64: '' },
      { id: 'me', pubB64: 'PM' },
      { id: 'f', pubB64: 'PF', offlinePairing: { state: 'pending' } },
      { id: 'g', pubB64: 'PG', offlinePairing: { state: 'paired' } },
      null, 'junk', { pubB64: 'PX' },
    ];
    expect(planSafetyRecipients(contacts, 'me').map((c) => c.id)).toEqual(['a', 'g']);
    expect(planSafetyRecipients(null, 'me')).toEqual([]);
    expect(planSafetyRecipients('x', 'me')).toEqual([]);
  });
});

describe('cooldown fences', () => {
  const t0 = 1_700_000_000_000;
  it('same kind waits 5 min, any kind waits 60 s', () => {
    const cd = createSafetyCooldown(null);
    expect(cd.check('safe', t0)).toEqual({ ok: true });
    cd.record('safe', t0);
    expect(cd.check('safe', t0 + 1000).ok).toBe(false);
    expect(cd.check('safe', t0 + 1000).retryAfterMs).toBe(SAFETY_COOLDOWN_SAME_MS - 1000);
    expect(cd.check('help', t0 + 30 * 1000).ok).toBe(false);
    expect(cd.check('help', t0 + SAFETY_COOLDOWN_ANY_MS).ok).toBe(true);
    expect(cd.check('safe', t0 + SAFETY_COOLDOWN_SAME_MS).ok).toBe(true);
    expect(cd.check('bogus', t0).ok).toBe(false);
  });

  it('state survives a reload via the persisted record', () => {
    const cd = createSafetyCooldown(null);
    cd.record('help', t0);
    const restored = createSafetyCooldown(cd.state());
    expect(restored.check('help', t0 + 60 * 1000).ok).toBe(false);
    expect(restored.check('safe', t0 + 60 * 1000).ok).toBe(true);
    expect(createSafetyCooldown({ kind: 'x', ts: t0 }).state()).toBeNull();
    expect(createSafetyCooldown({ kind: 'safe', ts: -1 }).state()).toBeNull();
  });
});

// --- Engine with fake deps -------------------------------------------------
function makeEngine({ contacts = [], caps = {}, rateOk = true, persisted = null, offerMesh = null } = {}) {
  const stores = { messages: new Map(), contacts: new Map(contacts.map((c) => [c.id, { ...c }])) };
  const calls = { relay: [], fanout: [], appends: [], notifs: 0, cooldownSaved: undefined, mesh: [] };
  let tsCounter = 1_700_000_000_000;
  const D = {
    t: (k) => k, esc: (s) => String(s), dbg: () => {},
    dbGet: async (store, id) => stores[store].get(id),
    dbPut: async (store, rec) => { stores[store].set(store === 'messages' ? rec.msgId : rec.id, rec); },
    dbGetAll: async (store) => [...stores[store].values()],
    encryptFor: async (wire, pub) => 'enc[' + pub + ']' + wire,
    relaySend: async (to, payload) => { calls.relay.push({ to, payload }); },
    offerMesh: offerMesh || (async (contact, payload, ts, flags) => { calls.mesh.push({ id: contact.id, payload, ts, flags }); }),
    fanOut: async (contact, wire, ts, extra, sfExtra) => { calls.fanout.push({ id: contact.id, wire, extra, sfExtra }); },
    fetchMemberCapsBatch: async () => caps,
    shouldAlert: () => true, playNotif: () => { calls.notifs++; },
    renderContacts: () => {}, appendMsg: (...a) => { calls.appends.push(a); },
    activeId: () => null,
    myId: () => 'me', myPubB64: () => 'PM', myName: () => 'Me',
    now: () => tsCounter,
    nextTs: () => ++tsCounter,
    rateLimit: () => rateOk,
    getCooldown: () => persisted,
    setCooldown: (rec) => { calls.cooldownSaved = rec; },
  };
  return { engine: createSafetyCheckin(D), stores, calls, D };
}

const CAPABLE = { id: 'cap', pubB64: 'PCAP', name: 'Cap' };
const LEGACY = { id: 'leg', pubB64: 'PLEG', name: 'Leg' };

describe('engine broadcast', () => {
  it('sends structured to capable peers and degrades to text for legacy peers', async () => {
    const { engine, calls, stores } = makeEngine({
      contacts: [CAPABLE, LEGACY],
      caps: { cap: [CAPS_SAFETY], leg: [] },
    });
    const res = await engine.broadcast('safe');
    expect(res).toEqual({ ok: true, sent: 1, fellBack: 1, total: 2 });
    const capRelay = calls.relay.find((r) => r.to === 'cap');
    expect(capRelay.payload.isSafety).toBe(true);
    expect(parseSafetyPayload(capRelay.payload.payload.replace('enc[PCAP]', ''))).toEqual({ kind: 'safe' });
    const legRelay = calls.relay.find((r) => r.to === 'leg');
    expect(legRelay.payload.isSafety).toBeUndefined();
    expect(legRelay.payload.payload).toContain('checkinFallbackSafe');
    // Fan-out mirrors the same flags (multi-device copies stay typed).
    expect(calls.fanout.find((f) => f.id === 'cap').extra).toEqual({ isSafety: true });
    // Local records: banner shape for the capable peer, plain text for legacy.
    const recs = [...stores.messages.values()];
    expect(recs.find((r) => r.contactId === 'cap').safety).toEqual({ kind: 'safe' });
    expect(recs.find((r) => r.contactId === 'leg').safety).toBeUndefined();
    // The cooldown was recorded and persisted (stamped after the sends,
    // which advanced the fake clock by one tick per recipient).
    expect(calls.cooldownSaved).toEqual({ kind: 'safe', ts: 1_700_000_000_002 });
  });

  it('offers every send to the mesh: structured with its flag, degraded as plain', async () => {
    const { engine, calls } = makeEngine({
      contacts: [CAPABLE, LEGACY],
      caps: { cap: [CAPS_SAFETY], leg: [] },
    });
    const res = await engine.broadcast('safe');
    expect(res.ok).toBe(true);
    expect(calls.mesh).toHaveLength(2);
    const capMesh = calls.mesh.find((m) => m.id === 'cap');
    expect(capMesh.flags).toEqual({ isSafety: true });
    expect(capMesh.payload).toBe(calls.relay.find((r) => r.to === 'cap').payload.payload);
    const legMesh = calls.mesh.find((m) => m.id === 'leg');
    expect(legMesh.flags).toEqual({});
    expect(legMesh.payload).toBe(calls.relay.find((r) => r.to === 'leg').payload.payload);
  });

  it('a failing mesh offer never fails the broadcast', async () => {
    const { engine } = makeEngine({
      contacts: [CAPABLE],
      caps: { cap: [CAPS_SAFETY] },
      offerMesh: async () => { throw new Error('mesh down'); },
    });
    const res = await engine.broadcast('safe');
    expect(res).toEqual({ ok: true, sent: 1, fellBack: 0, total: 1 });
  });

  it('a second broadcast inside the fence sends nothing', async () => {
    const { engine, calls } = makeEngine({ contacts: [CAPABLE], caps: { cap: [CAPS_SAFETY] } });
    expect((await engine.broadcast('help')).ok).toBe(true);
    const n = calls.relay.length;
    const res = await engine.broadcast('help');
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('cooldown');
    expect(calls.relay.length).toBe(n);
  });

  it('respects the app-wide rate limiter and the empty address book', async () => {
    const limited = makeEngine({ contacts: [CAPABLE], caps: { cap: [CAPS_SAFETY] }, rateOk: false });
    expect((await limited.engine.broadcast('safe')).reason).toBe('rate');
    const empty = makeEngine({ contacts: [] });
    expect((await empty.engine.broadcast('safe')).reason).toBe('no-contacts');
    const bad = makeEngine({ contacts: [CAPABLE] });
    expect((await bad.engine.broadcast('bogus')).reason).toBe('kind');
  });

  it('a caps lookup failure degrades everyone instead of throwing', async () => {
    const { engine, calls, D } = makeEngine({ contacts: [CAPABLE] });
    D.fetchMemberCapsBatch = async () => { throw new Error('offline'); };
    const res = await engine.broadcast('safe');
    expect(res).toEqual({ ok: true, sent: 0, fellBack: 1, total: 1 });
    expect(calls.relay[0].payload.isSafety).toBeUndefined();
  });
});

describe('engine receive', () => {
  it('stores the record, marks the contact, and counts unread', async () => {
    const { engine, stores, calls } = makeEngine({ contacts: [{ ...CAPABLE }] });
    const ok = await engine.applySafety(stores.contacts.get('cap'), { kind: 'help' }, 4242);
    expect(ok).toBe(true);
    const rec = stores.messages.get('cap:4242');
    expect(rec.safety).toEqual({ kind: 'help' });
    expect(rec.mine).toBe(false);
    const c = stores.contacts.get('cap');
    expect(c.safety.kind).toBe('help');
    expect(c.safety.ts).toBe(4242);
    expect(c.unread).toBe(1);
    expect(calls.notifs).toBe(1);
    // Duplicate delivery is handled by being ignored.
    expect(await engine.applySafety(c, { kind: 'help' }, 4242)).toBe(true);
    expect(stores.messages.size).toBe(1);
    expect(stores.contacts.get('cap').unread).toBe(1);
  });

  it('refuses a null or garbage payload outright', async () => {
    const { engine, stores } = makeEngine({ contacts: [{ ...CAPABLE }] });
    const c = stores.contacts.get('cap');
    expect(await engine.applySafety(c, null, 1)).toBe(false);
    expect(await engine.applySafety(c, { kind: 'boom' }, 1)).toBe(false);
    expect(await engine.applySafety(null, { kind: 'safe' }, 1)).toBe(false);
    expect(stores.messages.size).toBe(0);
    expect(stores.contacts.get('cap').safety).toBeUndefined();
  });
});

describe('rendering helpers', () => {
  it('cardHtml renders kind + ack only for received cards, nothing for garbage', async () => {
    const { engine } = makeEngine({});
    const mine = engine.cardHtml({ kind: 'safe' }, { mine: true, msgId: 'me:1' });
    expect(mine).toContain('checkinSafe');
    expect(mine).not.toContain('safety-ack');
    const theirs = engine.cardHtml({ kind: 'help' }, { mine: false, msgId: 'cap:9', senderName: 'Cap' });
    expect(theirs).toContain('safety-help');
    expect(theirs).toContain('data-action="safety-ack"');
    expect(theirs).toContain('Cap');
    expect(engine.cardHtml({ kind: 'boom' }, {})).toBe('');
    expect(engine.cardHtml(null, {})).toBe('');
  });

  it('markerFor shows a fresh status and hides an expired or garbage one', async () => {
    const { engine } = makeEngine({});
    const now = 1_700_000_000_000;
    expect(engine.markerFor({ safety: { kind: 'safe', ts: now, at: now } }, now)).toContain('✅');
    expect(engine.markerFor({ safety: { kind: 'help', ts: now, at: now } }, now)).toContain('🆘');
    expect(engine.markerFor({ safety: { kind: 'safe', ts: now, at: now - SAFETY_TTL_MS } }, now)).toBe('');
    expect(engine.markerFor({ safety: { kind: 'x', ts: now } }, now)).toBe('');
    expect(engine.markerFor({}, now)).toBe('');
  });
});

describe('wiring pins', () => {
  it('index.html carries the feature end to end', () => {
    expect(html).toContain("from './src/app/safety-checkin.js'");
    expect(html).toContain('caps.push(CAPS_SAFETY)');
    expect(html).toContain('msg.isSafety');
    expect(html).toContain('data-action="safety-ack"');
    expect(html).toContain('id="b-msg-safety"');
    expect(html).toContain('checkinTitle: "Safety check-in"');
    expect(html).toContain('safetyCheckinLast: null');
  });

  it('the capability string matches the module constant', () => {
    expect(html).toContain(`const CAPS_SAFETY = '${CAPS_SAFETY}'`);
    expect(CAPS_SAFETY).toBe('safety-v1');
  });
});
