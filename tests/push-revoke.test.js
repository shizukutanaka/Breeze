import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { handlePushSubscribe, handlePushManage, handleDeviceSet, sendPushToUser } from '../_worker.js';
import { makeEnv, apiRequest } from './helpers/mockKV.js';
import { bindingText } from '../src/app/device-keys.js';
import { deviceConsentText } from '../src/app/device-revocation.js';
import { pushManageText, pushAssociationText, createPushReview } from '../src/app/push-review.js';

const enc = new TextEncoder(), b64 = b => Buffer.from(b).toString('base64');
const hash = async s => Buffer.from(await crypto.subtle.digest('SHA-256', enc.encode(s))).subarray(0, 16).toString('hex');
const req = apiRequest('/api/push/manage', {});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function identity(env) {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const ed = b64(await crypto.subtle.exportKey('raw', pair.publicKey)), pub = b64(crypto.getRandomValues(new Uint8Array(32))), id = pub.slice(0, 12);
  const owner = JSON.stringify({ identityKey: pub, edIdentityKey: ed });
  await env.KV.put(`prekey:${id}`, owner); await env.KV.put(`prekey-owner:${id}`, owner);
  return { id, pub, ed, sign: async s => b64(await crypto.subtle.sign('Ed25519', pair.privateKey, enc.encode(s))) };
}
async function certificate(root, device) {
  const b = { v: 1, root: root.pub, rootEd: root.ed, pub: device.pub, ed: device.ed, nonce: 'a'.repeat(32), issuedAt: Date.now() - 10 };
  b.sig = await root.sign(bindingText(b)); b.deviceSig = await device.sign(deviceConsentText(b)); return b;
}
async function registry(env, root, devices, ts = Date.now()) {
  const body = { accountId: root.id, root: root.pub, devices, ts, sig: await root.sign(`breeze-device-set:${root.id}:${ts}:${await hash(JSON.stringify(devices.map(d => d.pub)))}`) };
  return handleDeviceSet(body, env, req);
}
async function manage(env, signer, action = 'list', opts = {}) {
  const body = { accountId: signer.id, reader: signer.id, action, ts: Date.now(), nonce: b64(crypto.getRandomValues(new Uint8Array(24))).replace(/[^a-f0-9]/g, 'a').slice(0, 32), ...opts };
  body.sig = await signer.sign(pushManageText(body));
  return { body, response: await handlePushManage(body, env, req) };
}
async function subscribe(env, who, name = 'one', binding) {
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/' + name, keys: { p256dh: 'test-public-key', auth: 'test-secret' } }, ts = Date.now();
  const body = { userId: who.id, subscription, ts, sig: await who.sign(`breeze-push-subscribe:${who.id}:${ts}:${subscription.endpoint}:${subscription.keys.p256dh}:${subscription.keys.auth}`) };
  if (binding) Object.assign(body, { binding, associationSig: await who.sign(pushAssociationText(binding, subscription, who.id, ts)) });
  return { body, id: await hash(subscription.endpoint), response: await handlePushSubscribe(body, env, req) };
}
async function fixture() {
  const env = makeEnv(), root = await identity(env), device = await identity(env), outsider = await identity(env), b = await certificate(root, device);
  expect((await registry(env, root, [{ pub: root.pub }, { pub: device.pub, binding: b }])).status).toBe(200);
  return { env, root, device, outsider, b };
}

describe('push subscription authorization and monotonic revocation', () => {
  it('lists opaque labels/times without endpoints, keys or writes; legacy unknown times and empty lists work', async () => {
    const env = makeEnv(), who = await identity(env);
    expect(await (await manage(env, who)).response.json()).toEqual({ subscriptions: [] });
    const sub = await subscribe(env, who); expect(sub.response.status).toBe(200);
    await env.KV.put(`push:${who.id}`, JSON.stringify([sub.body.subscription, { endpoint: 'https://push.apple.com/legacy' }]));
    const snapshot = [...env.KV.store.entries()];
    const data = await (await manage(env, who)).response.json();
    expect([...env.KV.store.entries()]).toEqual(snapshot);
    expect(data.subscriptions[0]).toMatchObject({ id: sub.id, label: sub.id.slice(0, 8), createdAt: expect.any(Number), lastSeenAt: expect.any(Number), revoked: false });
    expect(data.subscriptions[1]).toMatchObject({ createdAt: null, lastSeenAt: null });
    const wire = JSON.stringify(data); for (const secret of ['endpoint', 'p256dh', 'auth', 'googleapis', 'test-secret', 'test-public-key']) expect(wire).not.toContain(secret);
    const first = data.subscriptions[0].createdAt; await subscribe(env, who);
    expect((await (await manage(env, who)).response.json()).subscriptions.find(s => s.id === sub.id).createdAt).toBe(first);
  });
  it('requires the immutable account signing pin, rejects forged/altered targets and stale requests', async () => {
    const { env, root, outsider } = await fixture(), sub = await subscribe(env, root);
    const signed = await manage(env, outsider, 'revoke', { accountId: root.id, reader: root.id, target: root.id, id: sub.id });
    expect(signed.response.status).toBe(403);
    await env.KV.put(`prekey:${root.id}`, JSON.stringify({ identityKey: root.pub, edIdentityKey: outsider.ed }));
    expect((await handlePushManage(signed.body, env, req)).status).toBe(403);
    expect((await manage(env, root, 'revoke', { target: root.id, id: sub.id, ts: Date.now() - 300001 })).response.status).toBe(400);
    const valid = await manage(env, root, 'revoke', { target: root.id, id: sub.id }); expect(valid.response.status).toBe(200);
    expect((await handlePushManage({ ...valid.body, id: 'f'.repeat(32) }, env, req)).status).toBe(403);
    expect((await handlePushManage({ ...valid.body, ts: Date.now() + 300001 }, env, req)).status).toBe(400);
  });
  it('rejects observed replays, makes concurrent replay harmless and never restores old endpoints', async () => {
    const env = makeEnv(), who = await identity(env), sub = await subscribe(env, who);
    const signed = await manage(env, who, 'revoke', { target: who.id, id: sub.id }); expect(signed.response.status).toBe(200);
    expect((await handlePushManage(signed.body, env, req)).status).toBe(409);
    await env.KV.delete(`push-nonce:${who.id}:${signed.body.nonce}`);
    const results = await Promise.all([handlePushManage(signed.body, env, req), handlePushManage(signed.body, env, req)]);
    expect(results.every(r => [200, 409].includes(r.status))).toBe(true);
    expect(await env.KV.get(`push-revoked:${who.id}:${sub.id}`)).toBe('1');
    expect(env.KV.exp.has(`push-revoked:${who.id}:${sub.id}`)).toBe(false);
    expect((await handlePushSubscribe(sub.body, env, req)).status).toBe(403);
    expect((await handlePushSubscribe({ userId: who.id, subscription: sub.body.subscription }, env, req)).status).toBe(403);
  });
  it('authorizes certified, consenting readers; only the root or the subscription identity can revoke', async () => {
    const { env, root, device, outsider, b } = await fixture(), sub = await subscribe(env, device, 'bound', b);
    expect(sub.response.status).toBe(200);
    expect((await manage(env, device, 'list', { accountId: root.id, binding: b })).response.status).toBe(200);
    expect((await manage(env, device, 'revoke', { accountId: root.id, binding: b, target: device.id, id: sub.id })).response.status).toBe(403);
    expect((await manage(env, outsider, 'list', { accountId: root.id, binding: b })).response.status).toBe(403);
    expect((await manage(env, device, 'list', { accountId: root.id, binding: { ...b, deviceSig: b.sig } })).response.status).toBe(403);
    expect((await (await manage(env, root)).response.json()).subscriptions).toHaveLength(1);
    expect((await manage(env, root, 'revoke', { target: device.id, id: sub.id })).response.status).toBe(200);
  });
  it('does not grant cross-account authority through unilateral registry membership or a root-only certificate', async () => {
    const { env, root, device, b } = await fixture(), sub = await subscribe(env, device, 'legacy');
    expect((await (await manage(env, root)).response.json()).subscriptions).toHaveLength(0);
    expect((await manage(env, root, 'revoke', { target: device.id, id: sub.id })).response.status).toBe(403);
    const forged = { ...b, deviceSig: b.sig }, invalid = await subscribe(env, device, 'forged', forged);
    expect(invalid.response.status).toBe(403);
    expect((await registry(env, root, [{ pub: root.pub }], Date.now() + 1)).status).toBe(200);
    expect(await env.KV.get(`push-revoked:${device.id}:${sub.id}`)).toBeNull();
    expect((await handlePushSubscribe(sub.body, env, req)).status).toBe(200);
    expect((await manage(env, device, 'revoke', { target: device.id, id: sub.id })).response.status).toBe(200);
  });
  it('automatically tombstones consent-bound subscriptions on unlink, including legacy overwrite attempts', async () => {
    const { env, root, device, b } = await fixture(), sub = await subscribe(env, device, 'unlink', b);
    expect((await registry(env, root, [{ pub: root.pub }], Date.now() + 1)).status).toBe(200);
    expect(await env.KV.get(`push-revoked:${device.id}:${sub.id}`)).toBe('1');
    expect((await handlePushSubscribe({ userId: device.id, subscription: sub.body.subscription }, env, req)).status).toBe(403);
    expect((await subscribe(env, device, 'new-old-cert', b)).response.status).toBe(403);
    expect((await registry(env, root, [{ pub: root.pub }, { pub: device.pub, binding: b }], Date.now() + 2)).status).toBe(200);
    expect((await subscribe(env, device, 'new-replayed-cert', b)).response.status).toBe(403);
    expect((await handlePushSubscribe(sub.body, env, req)).status).toBe(403);
  });
  it('signed device revocation blocks certificate reuse without changing uncertified subscriptions', async () => {
    const { env, root, device, b } = await fixture(), sub = await subscribe(env, device, 'checkpoint', b);
    const legacy = await subscribe(env, device, 'untagged');
    expect((await manage(env, root, 'revoke-device', { target: device.id })).response.status).toBe(200);
    expect(await env.KV.get(`push-revoked:${device.id}:${sub.id}`)).toBe('1');
    expect(await env.KV.get(`push-revoked:${device.id}:${legacy.id}`)).toBeNull();
    expect((await subscribe(env, device, 'certificate-reuse', b)).response.status).toBe(403);
    expect((await manage(env, device, 'list', { accountId: root.id, binding: b })).response.status).toBe(403);
  });
  it('keeps consent separate from concurrent legacy metadata/array overwrites', async () => {
    const { env, root, device, b } = await fixture(), sub = await subscribe(env, device, 'concurrent', b);
    const key = `push-association:${device.id}:${sub.id}`, association = await env.KV.get(key), get = env.KV.get.bind(env.KV);
    env.KV.get = async k => k === key || k === `push-meta:${device.id}:${sub.id}` ? null : get(k);
    expect((await handlePushSubscribe({ userId: device.id, subscription: sub.body.subscription }, env, req)).status).toBe(200);
    env.KV.get = get;
    expect(await env.KV.get(key)).toBe(association);
    expect((await (await manage(env, root)).response.json()).subscriptions).toHaveLength(1);
    await manage(env, root, 'revoke-device', { target: device.id });
    await env.KV.put(`push:${device.id}`, JSON.stringify([sub.body.subscription]));
    expect((await handlePushSubscribe({ userId: device.id, subscription: sub.body.subscription }, env, req)).status).toBe(403);
  });
  it('device tombstones survive missing subscription-array reads and never affect unconsenting legacy endpoints', async () => {
    const { env, root, device, b } = await fixture(), sub = await subscribe(env, device, 'late-consent');
    await env.KV.delete(`push:${device.id}`);
    expect((await manage(env, root, 'revoke-device', { target: device.id })).response.status).toBe(200);
    expect((await handlePushSubscribe(sub.body, env, req)).status).toBe(200);
    expect((await subscribe(env, device, 'late-certified', b)).response.status).toBe(403);
  });
  it('fails closed on tombstone-read errors and reports persistence errors', async () => {
    const env = makeEnv(), who = await identity(env), sub = await subscribe(env, who), get = env.KV.get.bind(env.KV);
    env.KV.get = async k => { if (k.startsWith('push-revoked:')) throw Error('unavailable'); return get(k); };
    expect((await handlePushSubscribe(sub.body, env, req)).status).toBe(503);
    env.KV.get = get;
    env.KV.put = async () => { throw Error('write failed'); };
    expect((await manage(env, who, 'revoke', { target: who.id, id: sub.id })).response.status).toBe(503);
  });
  it('routes and rate-limits management requests', async () => {
    const env = makeEnv(), who = await identity(env), signed = await manage(env, who);
    globalThis._rateLimitMap = new Map();
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await worker.fetch(apiRequest('/api/push/manage', signed.body), env, { waitUntil() {} })).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200)); expect(statuses[10]).toBe(429);
  });
});

describe('push delivery suppression', () => {
  it.each([false, true])('suppresses revoked endpoints and failed reads; certified=%s preserves the correct payload', async certified => {
    const { env, device, b } = await fixture(), who = device, dead = await subscribe(env, who, 'revoked', certified ? b : undefined), live = await subscribe(env, who, 'live', certified ? b : undefined);
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const keys = { p256dh: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url'), auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url') };
    await env.KV.put(`push:${who.id}`, JSON.stringify([dead.body.subscription, live.body.subscription].map(s => ({ ...s, keys }))));
    const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    env.VAPID_PRIVATE_KEY = (await crypto.subtle.exportKey('jwk', vapid.privateKey)).d;
    env.VAPID_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', vapid.publicKey)).toString('base64url');
    await manage(env, who, 'revoke', { target: who.id, id: dead.id });
    const fetch = vi.fn(async () => ({ status: 201 })); vi.stubGlobal('fetch', fetch);
    await sendPushToUser(who.id, { title: 'PRIVATE SENDER', body: 'secret', contactId: 'private-contact' }, env);
    expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0][0]).toBe(live.body.subscription.endpoint);
    const encoded = fetch.mock.calls[0][1].body, serverPub = encoded.slice(21, 21 + encoded[20]);
    const server = await crypto.subtle.importKey('raw', serverPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: server }, pair.privateKey, 256);
    const derive = async (ikm, salt, info, bits) => crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bits);
    const clientPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const ikm = await derive(shared, Buffer.from(keys.auth, 'base64url'), Buffer.concat([enc.encode('WebPush: info\0'), clientPub, serverPub]), 256);
    const salt = encoded.slice(0, 16), cek = await derive(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 128), nonce = await derive(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 96);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), encoded.slice(21 + encoded[20])));
    expect(JSON.parse(new TextDecoder().decode(plain.slice(0, -1)))).toEqual(certified ? { title: 'Breeze', body: 'New message', tag: 'breeze' } : { title: 'PRIVATE SENDER', body: 'secret', contactId: 'private-contact' });
    fetch.mockClear(); const get = env.KV.get.bind(env.KV);
    env.KV.get = async k => { if (k.startsWith('push-revoked:')) throw Error('read failed'); return get(k); };
    await sendPushToUser(who.id, {}, env); expect(fetch).not.toHaveBeenCalled();
  });
});

describe('client push management transcripts', () => {
  it('signs the same domain-separated management and association transcripts, with no association for legacy accounts', async () => {
    const { root, device, b } = await fixture(), rows = new Map([['account', { root: root.pub }], ['verify:device-link', { binding: b }]]), post = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    const sign = vi.fn(device.sign), ui = createPushReview({ get: async (_, key) => rows.get(key), myId: () => device.id, me: () => device.pub, sign, post });
    await ui.revokePushDevice(device.pub);
    const body = post.mock.calls[0][1]; expect(body).toMatchObject({ accountId: root.id, reader: device.id, action: 'revoke-device', target: device.id, binding: b });
    expect(sign).toHaveBeenCalledWith(pushManageText(body));
    const sub = { endpoint: 'https://push.apple.com/test', keys: {} }, ts = Date.now();
    expect(await ui.pushAssociation(sub, ts)).toMatchObject({ binding: b, associationSig: expect.any(String) });
    expect(sign).toHaveBeenCalledWith(pushAssociationText(b, sub, device.id, ts));
    rows.clear(); expect(await ui.pushAssociation(sub, ts)).toEqual({});
  });
});
