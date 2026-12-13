// Announce-only (host-only posting) — decision brief 4, option 2 (2026-12-13).
// The flag used to live only on the toggling admin's own device (the client's
// /admin announce command set a local `announceOnly` and nothing else), so it
// restricted nobody. These tests pin the completed path: the relay record is
// the source of truth (handleGroupPosting, creator-or-admin, signed-auth
// parity), group/info + group/join surface the mode so clients sync it, the
// plain relay path refuses non-admin group posts, and the client wires the
// toggle to the server and the member poll syncs the mode locally.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeEnv, apiRequest } from './helpers/mockKV.js';
import {
  handleGroupCreate, handleGroupJoin, handleGroupInfo, handleGroupAdmin,
  handleGroupPosting, handleMsgSend, handlePreKeyUpload,
} from '../_worker.js';
import { createGroupCreate } from '../src/app/group-create.js';

const req = (b) => apiRequest('/api/group/x', b);
const toB64 = (bytes) => Buffer.from(bytes).toString('base64');

async function setupGroup(env) {
  const create = await handleGroupCreate(
    { name: 'g', creatorId: 'creator1', creatorPub: 'creator1pub', creatorName: 'C' }, env, req({}));
  const { token } = await create.json();
  await handleGroupJoin({ token, memberId: 'bob00001', memberPub: 'bob00001bpub', memberName: 'B' }, env, req({}));
  await handleGroupJoin({ token, memberId: 'carol001', memberPub: 'carol001cpub2', memberName: 'Ca' }, env, req({}));
  return token;
}

describe('group announce-only posting mode (relay record)', () => {
  it('defaults to off and is surfaced by group/info and group/join', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    const info = await (await handleGroupInfo({ token }, env, req({}))).json();
    expect(info.announceOnly).toBe(false);
    expect(info.creatorId).toBe('creator1');
    const join = await handleGroupJoin({ token, memberId: 'dave0001', memberPub: 'dave0001dpub', memberName: 'D' }, env, req({}));
    const jj = await join.json();
    expect(jj.announceOnly).toBe(false);
    expect(jj.creatorId).toBe('creator1');
    expect(jj.admins).toEqual([]);
  });

  it('the creator can turn it on, and group/info then reports it', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    const res = await handleGroupPosting({ token, adminId: 'creator1', announceOnly: true }, env, req({}));
    expect(res.status).toBe(200);
    expect((await res.json()).announceOnly).toBe(true);
    const info = await (await handleGroupInfo({ token }, env, req({}))).json();
    expect(info.announceOnly).toBe(true);
    // Idempotent re-set is a no-op success.
    const again = await handleGroupPosting({ token, adminId: 'creator1', announceOnly: true }, env, req({}));
    expect(again.status).toBe(200);
  });

  it('a promoted admin can toggle it, a regular member and a non-member cannot', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    const member = await handleGroupPosting({ token, adminId: 'carol001', announceOnly: true }, env, req({}));
    expect(member.status).toBe(403);
    expect((await member.json()).code).toBe('FORBIDDEN');
    const outsider = await handleGroupPosting({ token, adminId: 'dave0001', announceOnly: true }, env, req({}));
    expect(outsider.status).toBe(403);
    await handleGroupAdmin({ token, adminId: 'creator1', targetId: 'bob00001', action: 'promote' }, env, req({}));
    const admin = await handleGroupPosting({ token, adminId: 'bob00001', announceOnly: true }, env, req({}));
    expect(admin.status).toBe(200);
    const info = await (await handleGroupInfo({ token }, env, req({}))).json();
    expect(info.announceOnly).toBe(true);
  });

  it('rejects a non-boolean mode and an unknown group', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    const bad = await handleGroupPosting({ token, adminId: 'creator1', announceOnly: 'on' }, env, req({}));
    expect(bad.status).toBe(400);
    const missing = await handleGroupPosting({ token: 'zzzzzzzzzzzz', adminId: 'creator1', announceOnly: true }, env, req({}));
    expect(missing.status).toBe(404);
  });

  it('signed auth binds the target mode (a signed "off" cannot be flipped to "on")', async () => {
    const env = makeEnv({ GROUP_REQUIRE_AUTH: 'true' });
    const ed = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const edIdentityKey = toB64(new Uint8Array(await crypto.subtle.exportKey('raw', ed.publicKey)));
    const up = await handlePreKeyUpload({
      userId: 'creator1', identityKey: 'creator1pub', edIdentityKey,
      signedPreKey: 'SPKtest', oneTimePreKeys: ['o0'],
    }, env, req({}));
    expect(up.status).toBe(200);
    // Seed the group record directly: under GROUP_REQUIRE_AUTH the
    // create/join calls would each need their own signatures, which is
    // group-join-auth.test.js's subject, not this one's.
    const token = 'abc123def456';
    await env.KV.put('grp:' + token, JSON.stringify({
      name: 'g', creatorId: 'creator1', creatorPub: 'creator1pub', creatorName: 'C',
      members: [{ id: 'creator1', pub: 'creator1pub', name: 'C' }], epoch: 0, createdAt: Date.now(),
    }));
    const sign = async (mode, ts) => toB64(new Uint8Array(await crypto.subtle.sign(
      { name: 'Ed25519' }, ed.privateKey,
      new TextEncoder().encode(`breeze-group-posting:${token}:creator1:${ts}:${mode}`))));
    // Unsigned is refused outright under GROUP_REQUIRE_AUTH.
    const unsigned = await handleGroupPosting({ token, adminId: 'creator1', announceOnly: true }, env, req({}));
    expect(unsigned.status).toBe(403);
    expect((await unsigned.json()).code).toBe('AUTH_REQUIRED');
    // A signature over "off" does not authorize turning the mode on.
    const ts1 = Date.now();
    const flipped = await handleGroupPosting(
      { token, adminId: 'creator1', announceOnly: true, ts: ts1, sig: await sign('off', ts1) }, env, req({}));
    expect(flipped.status).toBe(403);
    expect((await flipped.json()).code).toBe('SIG_INVALID');
    // The correctly bound signature goes through.
    const ts2 = Date.now();
    const ok = await handleGroupPosting(
      { token, adminId: 'creator1', announceOnly: true, ts: ts2, sig: await sign('on', ts2) }, env, req({}));
    expect(ok.status).toBe(200);
    const info = await (await handleGroupInfo({ token }, env, req({}))).json();
    expect(info.announceOnly).toBe(true);
  });
});

describe('announce-only enforcement on the plain relay path (handleMsgSend)', () => {
  const send = (env, body) => handleMsgSend(body, '10.0.0.1', env, apiRequest('/api/msg/send', body));
  const post = (token, from, extra = {}) => ({
    to: from === 'bob00001' ? 'carol001' : 'bob00001', from, fromPub: from + 'pub',
    payload: 'cipher-' + from + '-' + Math.random(),
    ts: Date.now(), isGroupSK: true, groupId: 'g_' + token, ...extra,
  });

  it('refuses non-admin group posts while on; creator, admins and call control still pass', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    // Off by default: a regular member posts fine.
    expect((await send(env, post(token, 'carol001'))).status).toBe(200);
    await handleGroupAdmin({ token, adminId: 'creator1', targetId: 'bob00001', action: 'promote' }, env, req({}));
    await handleGroupPosting({ token, adminId: 'creator1', announceOnly: true }, env, req({}));
    const refused = await send(env, post(token, 'carol001'));
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe('ANNOUNCE_ONLY');
    expect((await send(env, post(token, 'creator1'))).status).toBe(200);
    expect((await send(env, post(token, 'bob00001'))).status).toBe(200); // promoted admin
    // Group-call control from a regular member is not a content post.
    expect((await send(env, post(token, 'carol001', { gctl: true }))).status).toBe(200);
    // Turning the mode back off re-opens posting.
    await handleGroupPosting({ token, adminId: 'creator1', announceOnly: false }, env, req({}));
    expect((await send(env, post(token, 'carol001'))).status).toBe(200);
  });

  it('does not gate 1:1 traffic or groups without a relay record', async () => {
    const env = makeEnv();
    const token = await setupGroup(env);
    await handleGroupPosting({ token, adminId: 'creator1', announceOnly: true }, env, req({}));
    const dm = await send(env, { to: 'bob00001', from: 'carol001', payload: 'plain-dm', ts: Date.now() });
    expect(dm.status).toBe(200);
    const local = await send(env, post('zzzzzzzzzzzz', 'carol001'));
    expect(local.status).toBe(200);
  });
});

describe('client wiring for the posting mode', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

  it('/admin announce mirrors the toggle to the relay with the bound signature', () => {
    expect(html).toContain("await _groupAdminPost('posting', 'posting', mode ? 'on' : 'off', { announceOnly: mode });");
    expect(html).toContain('breeze-group-${action}:${activeContact.joinToken}:${myId}:${ts}:${bind}');
  });

  it('receivers drop non-admin content posts in an announce-only group', () => {
    expect(html).toContain('group.announceOnly && member.id !== group.createdBy');
  });

  it('join stores the relay moderation state from the join response', async () => {
    const puts = [];
    const deps = {
      hasApi: () => true,
      postAPIRaw: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          name: 'Team', creatorId: 'creator00001', admins: ['bob00001'], announceOnly: true,
          members: [
            { id: 'creator00001', pub: 'creator00001pub', name: 'C' },
            { id: 'member000001', pub: 'member000001pub', name: 'Me' },
          ],
        }),
      })),
      dbGet: vi.fn(async () => null),
      dbPut: vi.fn(async (store, record) => { puts.push(record); }),
      groupV5: () => false, capsGroupV5: () => 'group-v5',
      myId: () => 'member000001', myPubB64: () => 'member000001pub', myName: () => 'Me',
      addContact: vi.fn(async () => {}), renderContacts: vi.fn(async () => {}),
      openConversation: vi.fn(), cleanUrl: vi.fn(), dbg: vi.fn(), t: (k) => k,
      showToast: vi.fn(), minMs: () => 60000,
    };
    await createGroupCreate(deps).processJoinToken('abc123def456');
    const record = puts.find(r => r && r.isGroup);
    expect(record).toBeTruthy();
    // Relay creator/admin ids land in relay* fields only — createdBy stays
    // unset at join ingress (group-protection's anchor invariant).
    expect(record.createdBy).toBeUndefined();
    expect(record.relayCreatorId).toBe('creator00001');
    expect(record.relayAdmins).toEqual(['bob00001']);
    expect(record.announceOnly).toBe(true);
  });

  it('the member poll syncs a toggled mode even when the roster does not grow', async () => {
    vi.useFakeTimers();
    try {
      const group = {
        id: 'g_abc123def456', name: 'Team', isGroup: true, joinToken: 'abc123def456',
        members: [{ id: 'creator1', pubB64: 'creator1pub', name: 'C' }],
        addedAt: Date.now(), unread: 0, pubB64: '',
      };
      const puts = [];
      const deps = {
        hasApi: () => true,
        postAPIRaw: vi.fn(async () => ({
          ok: true,
          json: async () => ({
            name: 'Team', creatorId: 'creator1', admins: [], announceOnly: true,
            members: [{ id: 'creator1', pub: 'creator1pub', name: 'C' }],
          }),
        })),
        dbGet: vi.fn(async () => group),
        dbPut: vi.fn(async (store, record) => { puts.push(record); }),
        myId: () => 'me00000001', myPubB64: () => 'me00000001pub', myName: () => 'Me',
        addContact: vi.fn(async () => {}), renderContacts: vi.fn(async () => {}),
        syncActiveMembers: vi.fn(), dbg: vi.fn(), t: (k) => k, showToast: vi.fn(),
        minMs: () => 60000,
      };
      createGroupCreate(deps).startGroupMemberPoll('abc123def456', 'g_abc123def456');
      await vi.advanceTimersByTimeAsync(5000);
      expect(puts.length).toBeGreaterThan(0);
      expect(puts[0].announceOnly).toBe(true);
      expect(puts[0].relayCreatorId).toBe('creator1');
      expect(puts[0].createdBy).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  afterEach(() => { vi.useRealTimers(); });
});
