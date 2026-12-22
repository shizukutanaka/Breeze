import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  DUTY_MAILBOX_TYPE,
  DUTY_MAILBOX_VERSION,
  encodeDutyMailboxPayload,
  decodeDutyMailboxPayload,
} from '../src/app/duty-mailbox.js';
import { encodeDutyAdvertisement } from '../src/app/duty-wire.js';
import * as expiry from '../src/app/disappearing.js';
import { parseProfilePayload, profileNewer, buildProfilePayload } from '../src/app/profile.js';
import { createGroupProtection } from '../src/app/group-protection.js';
import { handleMsgSend } from '../_worker.js';
import { makeEnv, apiRequest } from './helpers/mockKV.js';

globalThis._deviceRevocation = {
  allowed: async () => null,
  admit: async () => true,
  wrap: async body => body,
  unwrap: async body => body,
  targets: async () => null,
};

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const NOW = 20 * 600000 + 1000;
const PUB = Buffer.alloc(32, 7).toString('base64');
const CONTACT_ID = PUB.slice(0, 12);

function advertisement(rank = 2, measuredAtMs = NOW) {
  const ad = encodeDutyAdvertisement(rank, measuredAtMs);
  expect(ad).not.toBeNull();
  return ad;
}

function sliceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  expect(start, `marker ${startMarker}`).toBeGreaterThan(-1);
  expect(end, `marker ${endMarker}`).toBeGreaterThan(start);
  return html.slice(start, end);
}

// The deployed receive half, compiled from index.html rather than paraphrased.
// `decryptFrom` is the seam at which the ratchet has already authenticated the
// ciphertext; the test varies only the plaintext application payload.
function buildIncoming({ plaintext }) {
  const contact = { id: CONTACT_ID, pubB64: PUB, name: 'Duty peer', unread: 0 };
  const contacts = new Map([[contact.id, contact]]);
  const messages = new Map();
  const puts = [];
  const calls = {
    appendMsg: vi.fn(),
    playNotif: vi.fn(),
    announceToSR: vi.fn(),
    renderContacts: vi.fn(),
    renderContactsThrottled: vi.fn(),
    setConvName: vi.fn(),
    broadcastToTabs: vi.fn(),
    groupProtectionReceive: null,
    dbg: vi.fn(),
  };
  // Use the deployed group-protection receive parser at this seam. A duty
  // payload must fall through it as false exactly like every non-roster
  // control payload; only the call itself is spy instrumentation.
  const realGroupProtection = createGroupProtection({});
  calls.groupProtectionReceive = vi.fn(body => realGroupProtection.receive(body));
  const dbGet = vi.fn(async (store, key) => {
    if (store === 'contacts') return contacts.get(key) || null;
    if (store === 'messages') return messages.get(key) || null;
    return null;
  });
  const dbPut = vi.fn(async (store, value, key) => {
    puts.push({ store, value });
    if (store === 'contacts') contacts.set(value.id, value);
    if (store === 'messages') messages.set(value.msgId, value);
    return true;
  });
  const decryptFrom = vi.fn(async () => plaintext);
  const source = sliceBetween('async function handleIncoming(msg, ackOut) {', '// ===== P2P connection per contact =====');
  const factory = new Function(
    'dbGet', 'dbPut', 'dbGetAll', '_replayCache', 'decryptFrom', 'decryptGroupMsg',
    'addContact', 'verifySignature', 'showKeyChangeWarning', 'safeMsgId',
    'activeContact', '_shouldAlert', 'playNotif', 'Notification', 'announceToSR',
    'appendMsg', 'showSmartReplies', '_renderContactsThrottled', 'broadcastToTabs',
    't', '_dbg', '_myOtherDevices', '_focusActive', '_attribDevCache', 'MS', '_myAcctRoot', '_expiryModule',
    '_groupProtection', 'renderContacts', '_setConvName', '_deviceAttributionOk', 'sanitizeHomeList', 'sliceNoSplit',
    'myId', '_settings', 'handleCallOffer', 'pollCallSignals', '_notificationPrivacy',
    '_historyReceiver', '_contactCards', '_locUI', '_safetyUI', '_files', '_groupAuthor', '_gcall',
    `const correctedNow = Date.now;
     const _requests = { admit: async () => true };
     const contactDisplayName = c => c?.name || '';
     const _expiry = _expiryModule.createDisappearing({ dom: () => null, now: Date.now, decrypt: decryptFrom });
     ${source}
     return handleIncoming;`
  );
  const handleIncoming = factory(
    dbGet, dbPut, async () => [...contacts.values()], new Set(), decryptFrom, async () => null,
    async () => {}, async () => null, async () => {}, s => s,
    null, () => false, calls.playNotif, undefined, calls.announceToSR,
    calls.appendMsg, vi.fn(), calls.renderContactsThrottled, calls.broadcastToTabs,
    k => k, calls.dbg, async () => [], () => false, new Map(),
    { SEC: 1000, MIN: 60000, DAY: 86400000 }, null, expiry,
    { receive: calls.groupProtectionReceive }, calls.renderContacts, calls.setConvName, async () => false, list => list || [], (s, n) => s.slice(0, n),
    'me000000000', {}, vi.fn(), vi.fn(), { show: vi.fn() },
    null, null, null, null, null, null, null
  );
  return { handleIncoming, contact, contacts, messages, puts, calls, dbGet, dbPut, decryptFrom };
}

function envelope(plaintext, extra = {}) {
  return {
    from: CONTACT_ID,
    fromPub: PUB,
    fromName: 'Duty peer',
    payload: 'ratchet-ciphertext',
    ts: NOW,
    ...extra,
  };
}

describe('duty mailbox payload codec', () => {
  it('round-trips the exact duty-wire value in a canonical versioned payload', () => {
    const duty = advertisement(2);
    const wire = encodeDutyMailboxPayload(duty);
    expect(wire).toBe(JSON.stringify({
      type: 'duty_advertisement',
      v: 1,
      duty: { r: 2, w: 20, t: NOW },
    }));
    expect(JSON.parse(wire)).toEqual({
      type: DUTY_MAILBOX_TYPE,
      v: DUTY_MAILBOX_VERSION,
      duty,
    });
    expect(decodeDutyMailboxPayload(wire)).toEqual(duty);
  });

  it('round-trips every representable rank, including honestly unknown null', () => {
    for (const rank of [0, 1, 2, 3, null]) {
      const duty = advertisement(rank);
      expect(decodeDutyMailboxPayload(encodeDutyMailboxPayload(duty))).toEqual(duty);
    }
  });

  it('returns a defensive advertisement copy rather than aliasing nested input', () => {
    const nested = { r: 1, w: 20, t: NOW };
    const wire = encodeDutyMailboxPayload({ ...nested });
    const decoded = decodeDutyMailboxPayload(wire);
    expect(decoded).toEqual(nested);
    expect(decoded).not.toBe(nested);
  });

  it('rejects malformed advertisements at encode time instead of serializing them', () => {
    for (const bad of [
      null,
      { r: 2, w: 20 },
      { r: '2', w: 20, t: NOW },
      { r: 2, w: 20, t: NOW, percent: 73 },
    ]) {
      expect(encodeDutyMailboxPayload(bad)).toBeNull();
    }
  });

  it('rejects wrong shapes, extra fields, string ranks, wrong versions and other payload types as null', () => {
    const duty = advertisement(3);
    const good = JSON.parse(encodeDutyMailboxPayload(duty));
    const cases = [
      ['non-string', null],
      ['empty string', ''],
      ['not JSON', 'not json'],
      ['JSON primitive', '42'],
      ['array', JSON.stringify([DUTY_MAILBOX_TYPE, 1, duty])],
      ['missing type', JSON.stringify({ v: 1, duty })],
      ['missing version', JSON.stringify({ type: DUTY_MAILBOX_TYPE, duty })],
      ['missing duty', JSON.stringify({ type: DUTY_MAILBOX_TYPE, v: 1 })],
      ['extra outer field', JSON.stringify({ ...good, x: true })],
      ['wrong type', JSON.stringify({ ...good, type: 'profile' })],
      ['another known type', JSON.stringify({ ...good, type: 'device_checkpoint' })],
      ['wrong version', JSON.stringify({ ...good, v: 2 })],
      ['string version', JSON.stringify({ ...good, v: '1' })],
      ['string rank', JSON.stringify({ ...good, duty: { ...duty, r: String(duty.r) } })],
      ['extra duty field', JSON.stringify({ ...good, duty: { ...duty, percent: 73 } })],
    ];
    for (const [name, input] of cases) {
      expect(decodeDutyMailboxPayload(input), name).toBeNull();
    }
  });

  it('does not throw for hostile accessors in an advertisement presented for encoding', () => {
    for (const field of ['r', 'w', 't']) {
      const duty = { r: 1, w: 20, t: NOW };
      Object.defineProperty(duty, field, {
        enumerable: true,
        get() { throw new Error('getter'); },
      });
      expect(encodeDutyMailboxPayload(duty), field).toBeNull();
    }
    // Decode takes a wire string, so accessors cannot survive into it;
    // a non-string object is rejected as a wrong shape rather than read.
    expect(decodeDutyMailboxPayload({ type: DUTY_MAILBOX_TYPE, v: 1, duty: advertisement(1) })).toBeNull();
  });

  it('keeps the type outside every deployed payload type name observed in the receive paths', () => {
    const existing = [
      'profile', 'group_protection', 'device_checkpoint',
      'sender_key', 'group_kick', 'group_invite',
      'file', 'voice', 'poll', 'sticker', 'location', 'safety',
      'edit', 'delete', 'reaction', 'poll_vote',
    ];
    expect(existing).not.toContain(DUTY_MAILBOX_TYPE);
    expect(DUTY_MAILBOX_TYPE).toBe('duty_advertisement');
  });

  it('has no network, storage, timer, DOM, or battery dependency', () => {
    const source = readFileSync(new URL('../src/app/duty-mailbox.js', import.meta.url), 'utf8');
    for (const forbidden of ['fetch(', 'XMLHttpRequest', 'indexedDB', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval', 'document.', 'navigator.getBattery']) {
      expect(source, forbidden).not.toContain(forbidden);
    }
  });
});

describe('measured current-client receive boundary for an unknown control type', () => {
  const savedProfile = Object.getOwnPropertyDescriptor(globalThis, '__breezeProfile');
  beforeAll(() => {
    globalThis.__breezeProfile = { parseProfilePayload, profileNewer };
  });
  afterAll(() => {
    if (savedProfile) Object.defineProperty(globalThis, '__breezeProfile', savedProfile);
    else delete globalThis.__breezeProfile;
  });

  it('silently ignores the exact encoded duty payload on the isProfile control-payload branch', async () => {
    const plaintext = encodeDutyMailboxPayload(advertisement(2));
    const h = buildIncoming({ plaintext });
    const ack = {};
    await expect(h.handleIncoming(envelope(plaintext, { isProfile: true }), ack)).resolves.toBeUndefined();
    expect(ack).toEqual({});
    expect(h.decryptFrom).toHaveBeenCalledOnce();
    expect(h.calls.groupProtectionReceive).toHaveBeenCalledWith(plaintext);
    expect(h.messages.size).toBe(0);
    expect(h.puts).toEqual([]);
    expect(h.calls.appendMsg).not.toHaveBeenCalled();
    expect(h.calls.playNotif).not.toHaveBeenCalled();
    expect(h.calls.announceToSR).not.toHaveBeenCalled();
    expect(h.calls.renderContactsThrottled).not.toHaveBeenCalled();
    expect(h.calls.broadcastToTabs).not.toHaveBeenCalled();
    expect(h.contacts.get(CONTACT_ID)).toEqual({ id: CONTACT_ID, pubB64: PUB, name: 'Duty peer', unread: 0 });
  });

  it('the control branch is not inert: a valid profile payload still applies through the same path', async () => {
    const plaintext = buildProfilePayload({ name: 'Renamed peer', emoji: '', img: '' }, 7);
    const h = buildIncoming({ plaintext });
    await h.handleIncoming(envelope(plaintext, { isProfile: true }));
    const written = h.puts.find(p => p.store === 'contacts');
    expect(written?.value).toMatchObject({ profilePv: 7, profileName: 'Renamed peer', name: 'Renamed peer' });
    expect(h.messages.size).toBe(0);
    expect(h.calls.appendMsg).not.toHaveBeenCalled();
  });

  it('measures the boundary honestly: without the control flag the same JSON would become a visible chat message', async () => {
    const plaintext = encodeDutyMailboxPayload(advertisement(2));
    const h = buildIncoming({ plaintext });
    await h.handleIncoming(envelope(plaintext));
    const stored = h.messages.get(`${CONTACT_ID}:${NOW}`);
    expect(stored).toMatchObject({ contactId: CONTACT_ID, text: plaintext, mine: false });
    expect(h.calls.appendMsg).not.toHaveBeenCalled(); // no open conversation in this harness; the stored row/list preview is still user-visible
    expect(h.puts.some(p => p.store === 'contacts' && p.value.lastMsg === plaintext.slice(0, 40))).toBe(true);
  });

  it('pins why the control flag survives the mailbox: the worker ferries isProfile opaquely', async () => {
    const env = makeEnv();
    const ts = Date.now();
    const res = await handleMsgSend({
      to: 'bob00001', from: 'alice001', payload: 'ratchet-ciphertext', ts, isProfile: true,
      type: DUTY_MAILBOX_TYPE,
    }, '10.0.0.1', env, apiRequest('/api/msg/send', {}));
    expect(res.status).toBe(200);
    const queue = JSON.parse(await env.KV.get('inbox:bob00001'));
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ payload: 'ratchet-ciphertext', isProfile: true });
    expect(queue[0].type, 'the fallback relay does not ferry an outer application type; the control flag is the compatibility channel').toBeUndefined();
  });

  it('pins the sealed route shape: every other envelope metadata field is inside the encrypted sealed block and restored verbatim', () => {
    expect(html).toContain('const { to: _t, ts: _ts, payload: _p, ...meta } = payload;');
    expect(html).toContain('const se = await sealMeta(sealPub, meta, to, msgTs);');
    expect(html).toContain('env = { to: env.to, ts: env.ts, payload: pl, ...meta };');
    expect(html).toContain('if (msg.isProfile) {');
  });
});
