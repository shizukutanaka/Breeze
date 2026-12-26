import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../_worker.js';
import { makeEnv, apiRequest } from './helpers/mockKV.js';
import { createDutyPresence } from '../src/app/duty-presence.js';
import { buildDutyRoster } from '../src/app/duty-wire.js';
import { DUTY_WINDOW_MS, decideDuty } from '../src/app/duty-roster.js';

const toB64 = bytes => Buffer.from(bytes).toString('base64');

async function digestHex16(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function post(env, body) {
  return worker.fetch(apiRequest('/api/presence', body), env);
}

// A test client is the production boundary adapter plus the same signing
// recipe index.html applies to prep.authFields. The canonical field list is
// never rebuilt here: it comes object-for-object from prepareBeat().
async function makeClient(env, id, battery, measuredAtMs, extraBeat = {}) {
  const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  await env.KV.put(`prekey:${id}`, JSON.stringify({ edIdentityKey: toB64(publicRaw), spkPub: 'x' }));

  const adapter = createDutyPresence({ battery: () => battery, now: () => measuredAtMs });
  const inst = `inst-${id}`.slice(0, 32);
  const base = { id, pub: `pub-${id}`, name: `Name ${id}`, inst, ...extraBeat };
  const prep = adapter.prepareBeat(base, { pub: base.pub, name: base.name, caps: null, inst });

  async function signText(text) {
    const sig = await crypto.subtle.sign({ name: 'Ed25519' }, keyPair.privateKey, new TextEncoder().encode(text));
    return toB64(new Uint8Array(sig));
  }

  async function signedBeat() {
    const ts = Date.now();
    const digest = await digestHex16(JSON.stringify(prep.authFields));
    return {
      ...prep.body,
      instSig: await signText(`breeze-inst:${id}:${inst}`),
      ts,
      sig: await signText(`breeze-presence:${id}:${ts}:${digest}`),
    };
  }

  return { id, adapter, prep, signedBeat };
}

beforeEach(() => {
  globalThis._rateLimitMap = new Map();
  globalThis._presenceCache = new Map();
  globalThis._presenceVerified = new Map();
});

describe('duty presence cross-lane round trip', () => {
  it('carries adapter-signed beats through routed storage and single/batch capture into buildDutyRoster and decideDuty', async () => {
    const env = makeEnv();
    const measuredAt = Date.now();
    const alpha = await makeClient(env, 'alpha0001', { available: true, charging: true, percent: 8 }, measuredAt);
    const beta = await makeClient(env, 'beta00001', { available: true, charging: false, percent: 30 }, measuredAt);

    for (const client of [alpha, beta]) {
      const res = await post(env, await client.signedBeat());
      expect(res.status).toBe(200);
      expect(JSON.parse(await env.KV.get(`presence:${client.id}`)).duty).toEqual(client.prep.duty);
    }

    // Force the read side through the persisted records, not only the warm
    // isolate cache populated by the writes above.
    globalThis._presenceCache = new Map();

    const singleRes = await post(env, { id: alpha.id, check: true });
    expect(singleRes.status).toBe(200);
    const single = await singleRes.json();
    expect(single.online).toBe(true);
    expect(single.duty).toEqual(alpha.prep.duty);

    const observerId = 'observer01';
    const observer = createDutyPresence({
      battery: () => ({ available: true, charging: false, percent: 30 }),
      now: () => measuredAt,
    });
    expect(observer.captureCheck(alpha.id, single)).toBe(true);

    const batchRes = await post(env, { ids: [alpha.id, beta.id], check: true });
    expect(batchRes.status).toBe(200);
    const batch = await batchRes.json();
    expect(batch.online).toEqual({ [alpha.id]: true, [beta.id]: true });
    expect(batch.duty).toEqual({ [alpha.id]: alpha.prep.duty, [beta.id]: beta.prep.duty });
    expect(observer.captureBatch(batch)).toBe(2);
    expect(observer.advertisements()).toEqual([
      { id: alpha.id, advertisement: alpha.prep.duty },
      { id: beta.id, advertisement: beta.prep.duty },
    ]);

    const nowMs = Date.now();
    const windowNumber = Math.floor(nowMs / DUTY_WINDOW_MS);
    const roster = buildDutyRoster(observerId, observer.selfRank(), observer.advertisements(), windowNumber, nowMs);
    expect(roster).toEqual(observer.roster(observerId, windowNumber, nowMs));
    expect(roster).toEqual(expect.arrayContaining([
      { id: observerId, rank: 1 },
      { id: alpha.id, rank: 3 },
      { id: beta.id, rank: 1 },
    ]));
    expect(decideDuty(roster, windowNumber)).toBe(alpha.id);
  });

  it('does not store duty when the signature or a signature-bound duty field is tampered after signing', async () => {
    const env = makeEnv();
    const cases = [
      ['tampered signature', 'tamper001', signed => ({
        ...signed,
        sig: (signed.sig[0] === 'A' ? 'B' : 'A') + signed.sig.slice(1),
      })],
      ['tampered duty', 'tamper002', signed => ({
        ...signed,
        duty: { ...signed.duty, r: 0 },
      })],
    ];
    for (const [name, id, mutate] of cases) {
      const client = await makeClient(env, id, { available: true, charging: false, percent: 70 }, Date.now());
      const signed = await client.signedBeat();
      const tampered = mutate(signed);
      expect(JSON.stringify(tampered)).not.toBe(JSON.stringify(signed));

      const res = await post(env, tampered);
      expect(res.status, name).toBe(403);
      expect((await res.json()).code, name).toBe('SIG_INVALID');
      expect(await env.KV.get(`presence:${client.id}`), name).toBeNull();
    }
  });

  it('stores but never returns duty for a signed privatePresence beat in single or batch queries', async () => {
    const env = makeEnv();
    const client = await makeClient(
      env,
      'private01',
      { available: true, charging: true, percent: 5 },
      Date.now(),
      { privatePresence: true },
    );

    const res = await post(env, await client.signedBeat());
    expect(res.status).toBe(200);
    const stored = JSON.parse(await env.KV.get(`presence:${client.id}`));
    expect(stored.privatePresence).toBe(true);
    expect(stored.duty).toEqual(client.prep.duty);

    globalThis._presenceCache = new Map();
    const single = await (await post(env, { id: client.id, check: true })).json();
    expect(single.online).toBe(false);
    expect(single.duty).toBeUndefined();
    const batch = await (await post(env, { ids: [client.id], check: true })).json();
    expect(batch.online).toEqual({ [client.id]: false });
    expect(batch.duty).toBeUndefined();

    const observer = createDutyPresence({ battery: () => ({ available: false }) });
    expect(observer.captureCheck(client.id, single)).toBe(false);
    expect(observer.captureBatch(batch)).toBe(0);
    expect(observer.advertisements()).toEqual([]);
  });

  it('keeps an adapter-signed legacy beat without duty on the legacy single and batch response shapes', async () => {
    const env = makeEnv();
    const client = await makeClient(env, 'legacy001', { available: false }, Date.now());
    expect(client.prep.duty).toBeNull();
    expect(client.prep.body.duty).toBeUndefined();

    const res = await post(env, await client.signedBeat());
    expect(res.status).toBe(200);
    expect(JSON.parse(await env.KV.get(`presence:${client.id}`)).duty).toBeUndefined();

    globalThis._presenceCache = new Map();
    const single = await (await post(env, { id: client.id, check: true })).json();
    expect(Object.keys(single)).toEqual(['online']);
    expect(single.online).toBe(true);
    const batch = await (await post(env, { ids: [client.id], check: true })).json();
    expect(Object.keys(batch)).toEqual(['online']);
    expect(batch.online).toEqual({ [client.id]: true });

    const observer = createDutyPresence({ battery: () => ({ available: false }) });
    expect(observer.captureBatch(batch)).toBe(0);
    expect(observer.advertisements()).toEqual([]);
  });
});
