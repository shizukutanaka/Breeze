import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createDutyMailboxWire } from '../src/app/duty-mailbox-wire.js';
import { encodeDutyMailboxPayload } from '../src/app/duty-mailbox.js';
import { createDutyPresence } from '../src/app/duty-presence.js';
import { buildDutyRoster, encodeDutyAdvertisement } from '../src/app/duty-wire.js';
import * as expiry from '../src/app/disappearing.js';
import { parseProfilePayload, profileNewer, buildProfilePayload } from '../src/app/profile.js';
import { createGroupProtection } from '../src/app/group-protection.js';

globalThis._deviceRevocation = {
  allowed: async () => null,
  admit: async () => true,
  wrap: async body => body,
  unwrap: async body => body,
  targets: async () => null,
};

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const NOW = 20 * 600000 + 1000;
const SEND_TS = NOW + 5000;
const PUB = Buffer.alloc(32, 7).toString('base64');
const CONTACT_ID = PUB.slice(0, 12);
const MY_PUB = Buffer.alloc(32, 9).toString('base64');
const MY_ID = MY_PUB.slice(0, 12);

function advertisement(rank = 2, measuredAtMs = NOW) {
  const ad = encodeDutyAdvertisement(rank, measuredAtMs);
  expect(ad).not.toBeNull();
  return ad;
}

function presenceAdapter() {
  return createDutyPresence({ battery: () => ({ available: false }), now: () => NOW });
}

function wireHarness(adapter = presenceAdapter()) {
  const deps = {
    encryptFor: vi.fn(async () => 'direct-ratchet-ciphertext'),
    relaySend: vi.fn(async () => true),
    myId: () => MY_ID,
    myPubB64: () => MY_PUB,
    myName: () => 'Duty sender',
    duty: () => adapter,
    now: () => SEND_TS,
    dbg: vi.fn(),
  };
  const wire = createDutyMailboxWire(deps);
  return { wire, deps, adapter };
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
// ciphertext; these tests vary only the plaintext application payload.
function buildIncoming({ plaintext, adapter = presenceAdapter() }) {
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
    dbg: vi.fn(),
  };
  const gpStore = new Map();
  const realGroupProtection = createGroupProtection({
    get: async (store, key) => gpStore.get(store + ':' + key) || null,
    put: async (store, value, key) => { gpStore.set(store + ':' + key, value); return true; },
    lock: (key, work) => work(),
    pub: () => MY_PUB,
    ed: () => null,
  });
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
  return { handleIncoming, contact, contacts, messages, puts, calls, dbGet, dbPut, decryptFrom, adapter };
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

function installGlobalBridges() {
  const saved = {
    dutyWire: Object.getOwnPropertyDescriptor(globalThis, '__breezeDutyMailboxWire'),
    profile: Object.getOwnPropertyDescriptor(globalThis, '__breezeProfile'),
  };
  const restore = () => {
    for (const [key, descriptor] of [['__breezeDutyMailboxWire', saved.dutyWire], ['__breezeProfile', saved.profile]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  globalThis.__breezeProfile = { parseProfilePayload: vi.fn(parseProfilePayload), profileNewer };
  return restore;
}

afterEach(() => {
  delete globalThis.__breezeDutyMailboxWire;
  vi.restoreAllMocks();
});

describe('duty mailbox wire send primitive', () => {
  it('encrypts the exact codec output with the direct ratchet and deposits it on the isProfile control lane', async () => {
    const { wire, deps } = wireHarness();
    const duty = advertisement(2);
    const expectedPlaintext = encodeDutyMailboxPayload(duty);
    const contact = { id: CONTACT_ID, pubB64: PUB, name: 'Duty peer' };
    await expect(wire.send(contact, duty)).resolves.toBe(true);
    expect(deps.encryptFor).toHaveBeenCalledWith(expectedPlaintext, PUB);
    expect(deps.relaySend).toHaveBeenCalledTimes(1);
    const [to, wireMessage, sealPub] = deps.relaySend.mock.calls[0];
    expect(to).toBe(CONTACT_ID);
    expect(sealPub).toBe(PUB);
    expect(wireMessage).toEqual({
      to: CONTACT_ID,
      from: MY_ID,
      fromPub: MY_PUB,
      fromName: 'Duty sender',
      payload: 'direct-ratchet-ciphertext',
      ts: SEND_TS,
      isProfile: true,
    });
    expect(wireMessage.isProfile).toBe(true);
    expect(wireMessage).not.toHaveProperty('disappearAt');
  });

  it('sends nothing when the advertisement or contact is not exactly representable', async () => {
    const { wire, deps } = wireHarness();
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB }, { r: '2', w: 20, t: NOW })).toBe(false);
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB }, { r: 2, w: 20, t: NOW, percent: 73 })).toBe(false);
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB, isGroup: true }, advertisement(2))).toBe(false);
    expect(await wire.send({ id: CONTACT_ID }, advertisement(2))).toBe(false);
    expect(deps.encryptFor).not.toHaveBeenCalled();
    expect(deps.relaySend).not.toHaveBeenCalled();
  });

  it('reports failure without throwing when encryption or deposit fails', async () => {
    const { wire, deps } = wireHarness();
    deps.encryptFor.mockResolvedValueOnce(null);
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB }, advertisement(2))).toBe(false);
    deps.encryptFor.mockRejectedValueOnce(new Error('ratchet failed'));
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB }, advertisement(2))).toBe(false);
    deps.relaySend.mockRejectedValueOnce(new Error('relay failed'));
    expect(await wire.send({ id: CONTACT_ID, pubB64: PUB }, advertisement(2))).toBe(false);
    expect(deps.dbg).toHaveBeenCalled();
  });
});

describe('duty presence mailbox intake', () => {
  it('stores a valid mailbox advertisement without changing the query-intake meaning', () => {
    const adapter = presenceAdapter();
    const duty = advertisement(3);
    expect(adapter.captureMailbox(CONTACT_ID, duty)).toBe(true);
    expect(adapter.advertisements()).toEqual([{ id: CONTACT_ID, advertisement: duty }]);
    expect(adapter.captureCheck(CONTACT_ID, {})).toBe(false);
    expect(adapter.advertisements()).toEqual([]);
  });

  it('does not retain malformed mailbox advertisements and does not destroy a prior valid value', () => {
    const adapter = presenceAdapter();
    const duty = advertisement(1);
    expect(adapter.captureMailbox(CONTACT_ID, duty)).toBe(true);
    for (const bad of [null, { r: '1', w: 20, t: NOW }, { r: 1, w: 20 }, { r: 1, w: 20, t: NOW, x: 1 }]) {
      expect(adapter.captureMailbox(CONTACT_ID, bad)).toBe(false);
    }
    expect(adapter.captureMailbox('', duty)).toBe(false);
    expect(adapter.advertisements()).toEqual([{ id: CONTACT_ID, advertisement: duty }]);
  });
});

describe('deployed control-lane receive hook', () => {
  it('passes a real codec payload through the hook, stores the sender advertisement, and feeds buildDutyRoster', async () => {
    const restore = installGlobalBridges();
    try {
      const adapter = presenceAdapter();
      const receiveWire = wireHarness(adapter).wire;
      globalThis.__breezeDutyMailboxWire = receiveWire;
      const duty = advertisement(2);
      const plaintext = encodeDutyMailboxPayload(duty);
      const h = buildIncoming({ plaintext, adapter });
      await expect(h.handleIncoming(envelope(plaintext, { isProfile: true }), {})).resolves.toBeUndefined();
      expect(h.decryptFrom).toHaveBeenCalledOnce();
      expect(h.calls.groupProtectionReceive).toHaveBeenCalledWith(plaintext);
      expect(adapter.advertisements()).toEqual([{ id: CONTACT_ID, advertisement: duty }]);
      const roster = buildDutyRoster('self00000000', 3, adapter.advertisements(), 20, NOW + 1000);
      expect(roster).toEqual([
        { id: 'self00000000', rank: 3 },
        { id: CONTACT_ID, rank: 2 },
      ]);
      expect(h.messages.size).toBe(0);
      expect(h.puts).toEqual([]);
      expect(h.calls.appendMsg).not.toHaveBeenCalled();
      expect(h.calls.playNotif).not.toHaveBeenCalled();
      expect(h.calls.renderContactsThrottled).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it('does not retain differently shaped payloads on the control lane', async () => {
    const restore = installGlobalBridges();
    try {
      const adapter = presenceAdapter();
      globalThis.__breezeDutyMailboxWire = wireHarness(adapter).wire;
      const duty = advertisement(2);
      const malformed = JSON.stringify({ type: 'duty_advertisement', v: 1, duty: { ...duty, percent: 73 } });
      const h = buildIncoming({ plaintext: malformed, adapter });
      await h.handleIncoming(envelope(malformed, { isProfile: true }));
      expect(adapter.advertisements()).toEqual([]);
      expect(h.messages.size).toBe(0);
      expect(h.puts).toEqual([]);
    } finally { restore(); }
  });

  it('keeps the existing profile control type applying through the same branch', async () => {
    const restore = installGlobalBridges();
    try {
      const adapter = presenceAdapter();
      globalThis.__breezeDutyMailboxWire = wireHarness(adapter).wire;
      const plaintext = buildProfilePayload({ name: 'Renamed peer', emoji: '', img: '' }, 7);
      const h = buildIncoming({ plaintext, adapter });
      await h.handleIncoming(envelope(plaintext, { isProfile: true }));
      const written = h.puts.find(p => p.store === 'contacts');
      expect(written?.value).toMatchObject({ profilePv: 7, profileName: 'Renamed peer', name: 'Renamed peer' });
      expect(adapter.advertisements()).toEqual([]);
      expect(h.messages.size).toBe(0);
    } finally { restore(); }
  });

  it('keeps group_protection first in the branch and does not reinterpret it as duty', async () => {
    const restore = installGlobalBridges();
    try {
      const adapter = presenceAdapter();
      globalThis.__breezeDutyMailboxWire = wireHarness(adapter).wire;
      const plaintext = JSON.stringify({ type: 'group_protection', groupId: 'g_dutywire' });
      const h = buildIncoming({ plaintext, adapter });
      await h.handleIncoming(envelope(plaintext, { isProfile: true }));
      expect(h.calls.groupProtectionReceive).toHaveBeenCalledWith(plaintext);
      expect(adapter.advertisements()).toEqual([]);
      expect(h.messages.size).toBe(0);
      expect(h.puts).toEqual([]);
    } finally { restore(); }
  });

  it('leaves ordinary-body receive behavior unchanged for the same JSON without the control flag', async () => {
    const restore = installGlobalBridges();
    try {
      const adapter = presenceAdapter();
      globalThis.__breezeDutyMailboxWire = wireHarness(adapter).wire;
      const plaintext = encodeDutyMailboxPayload(advertisement(2));
      const h = buildIncoming({ plaintext, adapter });
      await h.handleIncoming(envelope(plaintext));
      const stored = h.messages.get(`${CONTACT_ID}:${NOW}`);
      expect(stored).toMatchObject({ contactId: CONTACT_ID, text: plaintext, mine: false });
      expect(h.puts.some(p => p.store === 'contacts' && p.value.lastMsg === plaintext.slice(0, 40))).toBe(true);
      expect(adapter.advertisements()).toEqual([]);
    } finally { restore(); }
  });
});

describe('deployed wiring shape and stage boundary', () => {
  it('loads the primitive dynamically beside duty-presence rather than creating a static precache requirement', () => {
    expect(html).toContain("import('./src/app/duty-mailbox-wire.js')");
    expect(html).not.toContain("from './src/app/duty-mailbox-wire.js'");
    expect(html).toContain('window.__breezeDutyMailboxWire = _dutyMailboxWire');
  });

  it('puts the duty decode inside the isProfile control branch after the existing parsers', () => {
    const branch = sliceBetween('if (msg.isProfile) {', '// === Group kick notice');
    expect(branch.indexOf('_groupProtection.receive(decrypted)')).toBeGreaterThan(-1);
    expect(branch.indexOf('parseProfilePayload(decrypted)')).toBeGreaterThan(branch.indexOf('_groupProtection.receive(decrypted)'));
    expect(branch.indexOf('__breezeDutyMailboxWire?.receive(decrypted, c)')).toBeGreaterThan(branch.indexOf('parseProfilePayload(decrypted)'));
    expect(branch).toContain('return;');
  });

  it('contains no scheduler, timer, change detector, or automatic send loop', () => {
    const source = readFileSync(new URL('../src/app/duty-mailbox-wire.js', import.meta.url), 'utf8');
    for (const forbidden of [/\bsetTimeout\s*\(/, /\bsetInterval\s*\(/, /\brequestAnimationFrame\s*\(/, /\bsetImmediate\s*\(/]) {
      expect(source, String(forbidden)).not.toMatch(forbidden);
    }
    expect(source).not.toContain('planDutyWindow');
    const initSlice = sliceBetween("import('./src/app/duty-mailbox-wire.js')", 'window.__breezeDutyMailboxWire = _dutyMailboxWire');
    expect(initSlice).not.toContain('.send(');
  });
});
