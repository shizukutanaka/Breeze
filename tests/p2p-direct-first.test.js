import * as expiry from '../src/app/disappearing.js';
import * as outbox from '../src/app/outbox.js';
// P2P_PLAN Step 2 — direct-first delivery: the mailbox deposit is
// skipped ONLY when the peer's post-persistence app-layer ack arrives.
//
// Three layers, mirroring the repo's test culture:
//  (1) the ack waiter factory (src/app/direct-ack.js) against fake
//      timers — resolve/timeout/cancel/per-peer isolation;
//  (2) the REAL sendMessage, sliced verbatim from index.html, driven
//      with spy deps — the plan's Done-when cases fixed as behaviour:
//      ack → 0 deposits, no ack → 1 deposit, offline → deposit +
//      outbox as before, module absent → legacy dual-path;
//  (3) the REAL handleIncoming, sliced the same way, proving the
//      receiver-side ack flag (ackOut.stored) is set exactly when the
//      message is persisted — and NOT when it is dropped inside.
// Plus wiring pins so the production call sites cannot silently
// unwire (deposit guards, ack resolution, fan-out independence).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectAckWaiter } from '../src/app/direct-ack.js';
import { poolMap } from '../src/app/group-call.js';

globalThis._deviceRevocation = { allowed: async () => null, admit: async () => true, wrap: async body => body, unwrap: async body => body, targets: async () => null };
const HERE = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(HERE, '..', 'index.html'), 'utf8');
const sw = readFileSync(join(HERE, '..', 'sw.js'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker);
  expect(start, `marker ${startMarker}`).toBeGreaterThan(-1);
  expect(end, `marker ${endMarker}`).toBeGreaterThan(start);
  return html.slice(start, end);
}

// ── (1) The waiter ──────────────────────────────────────────────────
function fakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    fireAll: () => { const fns = [...timers.values()].map(t => t.fn); timers.clear(); for (const fn of fns) fn(); },
    get pending() { return timers.size; },
  };
}

describe('direct-ack waiter (src/app/direct-ack.js)', () => {
  it('resolves true when the ack arrives before the timeout', async () => {
    const ft = fakeTimers();
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...ft });
    const p = w.expect('PUB_A', 111);
    expect(w.size).toBe(1);
    expect(w.resolve('PUB_A', 111)).toBe(true);
    await expect(p).resolves.toBe(true);
    expect(w.size).toBe(0);
    expect(ft.pending).toBe(0); // timer cleared, nothing leaks
  });

  it('resolves false on timeout — the deposit side of the contract', async () => {
    const ft = fakeTimers();
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...ft });
    const p = w.expect('PUB_A', 222);
    ft.fireAll();
    await expect(p).resolves.toBe(false);
    expect(w.size).toBe(0);
  });

  it('keys per peer: a group send sharing one ts tracks members apart', async () => {
    const ft = fakeTimers();
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...ft });
    const pa = w.expect('PUB_A', 333);
    const pb = w.expect('PUB_B', 333);
    expect(w.resolve('PUB_A', '333')).toBe(true); // wire ack carries ts as a string
    await expect(pa).resolves.toBe(true);
    ft.fireAll();
    await expect(pb).resolves.toBe(false);
  });

  it('cancel settles false immediately (send threw → deposit, no hang)', async () => {
    const ft = fakeTimers();
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...ft });
    const p = w.expect('PUB_A', 444);
    expect(w.cancel('PUB_A', 444)).toBe(true);
    await expect(p).resolves.toBe(false);
    expect(ft.pending).toBe(0);
  });

  it('ack for an unknown key is a no-op (late ack after timeout)', () => {
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...fakeTimers() });
    expect(w.resolve('PUB_Z', 999)).toBe(false);
    expect(w.cancel('PUB_Z', 999)).toBe(false);
  });

  it('re-expecting the same key settles the earlier wait false', async () => {
    const ft = fakeTimers();
    const w = createDirectAckWaiter({ timeoutMs: 5000, ...ft });
    const first = w.expect('PUB_A', 555);
    const second = w.expect('PUB_A', 555);
    await expect(first).resolves.toBe(false);
    expect(w.resolve('PUB_A', 555)).toBe(true);
    await expect(second).resolves.toBe(true);
  });
});

// ── (2) The real sendMessage, sliced ────────────────────────────────
const TS = 1700000000000;
const PUB1 = 'PUB1PUB1PUB1';
const PUB2 = 'PUB2PUB2PUB2';

function buildSendMessage({ peers = {}, waiter = null, activeContact, auxiliaryPending = false, saveMessage = () => true,
  storedContact = activeContact, permit = true, relayAck = false, keyAck = true, offline = false, encryptGroup = async () => 'GROUP-CT' }) {
  const keyDeposits = new Set();
  const calls = { deposits: [], fanOut: 0, outbox: [], stats: [], status: [], dcSent: [], skDist: [], saved: [], copies: [] };
  const input = { value: 'hello world' };
  const ac = new AbortController(), drafts = {};
  const sendBtn = { disabled: false, classList: { add() {}, remove() {} } };
  const fn = new Function(
    'activeContact', '_isSending', '_DOM', 'document', 'window', 'localStorage', '_ac', '_vault',
    't', 'showToast', '_dbg', '_replyTo', '_disappearTimer', '_noReplyNeeded', '_updateNrnButton',
    '_drafts', '_persistDrafts', '_replyDrafts', '_persistReplyDrafts', 'appendMsg', 'playSendSound', 'haptic',
    'correctedNow', '_lastSendTs', 'myId', 'myName', 'myPubB64',
    'dbPut', 'dbGet', 'isGroupAdmin', '_isSecondaryDevice',
    '_skDist', '_isOffline', 'distributeSenderKey', 'encryptGroupMsg', 'encryptFor', 'API', 'postAPIRaw',
    '_signingKey', 'signMessage', '_signingPubB64', '_rateLimiter', 'timingDelay',
    'peers', 'waitForBuffer', 'queueOutbox', 'relaySend', '_fanOut', 'renderContacts', '_outbox', 'flushOutbox',
    'CONFIG', '_directAck', '_p2pDirectStat', 'updateMsgStatus', '_poolMap', '_groupLive', '_groupAuthor', '_expiryModule', '_contactVerify',
    `let _pendingDraft = null;
     const _retryStore = { guard: (id, allowed) => () => !activeBlocks.has(id) && (!allowed || allowed()) };
     const activeBlocks = new Set();
     const clearInput = () => { _DOM.get('msg-input').value = ''; };
     const _profileUI = null, _mock = null, _updateDeliveryHint = () => {};
     const _expiry = _expiryModule.createDisappearing({ dom: () => null, now: correctedNow, myId: () => myId,
       targets: async () => ['recipient'], caps: async () => [_expiryModule.EXPIRY_CAP], ms: { SEC: 1000 } });
     ${sliceBetween('async function _sendGroupTransport(', '// Devices of a CONTACT')}
     ${sliceBetween('async function sendMessage(', '// File send (v3: binary chunks for P2P, sealed relay fallback)')}
     return { sendMessage, retryGroupText: _sendGroupText, block: id => activeBlocks.add(id), switchChat: c => { activeContact = c; },
       discardDraft: () => { _pendingDraft = null; activeContact = null; },
       toggleNrn: () => { _noReplyNeeded = !_noReplyNeeded; }, nrn: () => _noReplyNeeded };`);
  const methods = fn(
    activeContact, false,
    { get: (id) => (id === 'msg-input' ? input : sendBtn) },
    { querySelector: () => null },
    { _breezeReplyTo: null, __breezeOutbox: outbox },
    { getItem: () => null, setItem: () => {} }, ac, { isBlocked: () => false },
    (k) => k, () => {}, () => {},
    null, 0, false, () => {},
    drafts, () => {}, {}, () => {}, () => {}, () => {}, { send() {} },
    () => TS, 0, 'meId00000001', 'Me', 'MEPUBMEPUBME',
    async (store, row, key, signal, insertOnly) => {
      if (store === 'messages') {
        const result = saveMessage(row, insertOnly);
        if (result !== true) return result;
        calls.saved.push(row);
      }
      return true;
    },
    async store => store === 'contacts' ? structuredClone(typeof storedContact === 'function' ? storedContact() : storedContact) : null, () => false, false,
    keyDeposits, offline,
    async (gid, pub, force) => { calls.skDist.push({ pub, force }); if (keyAck) keyDeposits.add(gid + ':' + pub); },
    encryptGroup,
    async (_text, _pub, frank) => { if (auxiliaryPending) { frank.frankId = 'fi'; frank.commitment = 'cm'; } return 'CT-1TO1'; },
    'https://relay.test', () => auxiliaryPending ? new Promise(() => {}) : Promise.resolve({ ok: true }),
    null, async () => null, '', { consume: () => true }, async () => {},
    peers, async () => {},
    (pub, text, meta, env, afterDirect) => { const item = { pub, text, meta, env, afterDirect }; calls.outbox.push(item); return item; },
    async (to, payload, pub, hint, requireAck) => { calls.deposits.push({ to, ts: payload.ts, payload, requireAck }); return relayAck; },
    () => { calls.fanOut++; return auxiliaryPending ? new Promise(() => {}) : undefined; },
    () => {},
    { get: pub => calls.outbox.filter(item => item.pub === pub) },
    async pub => { const item = calls.outbox.find(item => item.pub === pub); calls.deposits.push({ to: activeContact.id, ts: item.env.ts }); },
    { PROTOCOL_VERSION: 4 },
    waiter,
    (field) => { calls.stats.push(field); },
    (ts, status, id, msgId, _, result) => { calls.status.push({ ts, status }); calls.result = result; },
    poolMap,
    { distributeKey: async () => {}, distributeOwnKey: async () => {}, depositCopies: async (_, ct, fields) => calls.copies.push(fields) },
    { sign: async () => ({ authorSigV: 1, authorSig: 'test-signature' }) }, expiry,
    { permit: typeof permit === 'function' ? permit : async () => permit },
  );
  return { ...methods, calls, input, sendBtn, ac, drafts };
}

function fakePeer(onSend) {
  return { connected: true, dc: { readyState: 'open', send(str) { onSend?.(str); } } };
}

describe('concurrent text send identities', () => {
  const first = { id: 'first', pubB64: PUB1 }, second = { id: 'second', pubB64: PUB2 };
  it('keeps 50 simultaneous sends distinct across contacts, including the authenticated expiry and envelope', async () => {
    const stored = new Map();
    const saveMessage = (record, insertOnly) => {
      if (insertOnly && stored.has(record.msgId)) return 'collision';
      stored.set(record.msgId, record);
      return true;
    };
    const tabs = Array.from({ length: 50 }, (_, i) => buildSendMessage({
      activeContact: { ...(i % 2 ? first : second), disappearSeconds: 30 }, saveMessage,
    }));
    await Promise.all(tabs.map((tab, i) => tab.sendMessage({ text: 'message ' + i })));
    expect(stored.size).toBe(50);
    for (const [i, tab] of tabs.entries()) {
      const [{ meta, env, text, pub }] = tab.calls.outbox;
      const record = stored.get(meta.msgId);
      const contact = i % 2 ? first : second;
      expect(pub).toBe(contact.pubB64);
      expect(record).toMatchObject({ text: 'message ' + i, contactId: contact.id, ts: env.ts, disappearAt: env.ts + 30000 });
      expect(expiry.decodeExpiry(text, env, TS)).toMatchObject({ authenticated: true, body: record.text,
        msgId: record.msgId, ts: record.ts, disappearAt: record.disappearAt });
    }
  });
  it('does not start another insert if the tab switches accounts during a collision', async () => {
    let writes = 0;
    const h = buildSendMessage({ activeContact: first, saveMessage: () => {
      writes++; h.ac.abort(); return 'collision';
    } });
    await h.sendMessage();
    expect(writes).toBe(1);
    expect(h.calls.outbox).toEqual([]);
    expect(h.calls.saved).toEqual([]);
  });
  it('uses the committed ID for a direct ACK and the later franking update', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 50 });
    const peers = { [PUB1]: fakePeer(str => waiter.resolve(PUB1, JSON.parse(str).ts)) };
    const h = buildSendMessage({ activeContact: first, peers, waiter, auxiliaryPending: true,
      saveMessage: (row, insertOnly) => insertOnly && row.ts === TS ? 'collision' : true });
    await h.sendMessage();
    const msgId = 'meId00000001:' + (TS + 1);
    expect(h.calls.saved).toMatchObject([{ msgId }, { msgId, frankId: 'fi' }]);
    expect(h.calls.status).toEqual([{ ts: TS + 1, status: 'delivered' }]);
    expect(h.calls.outbox).toEqual([]);
  });
  it('restores the draft without sending when every candidate is taken', async () => {
    const h = buildSendMessage({ activeContact: first, saveMessage: () => 'collision' });
    await h.sendMessage();
    expect(h.input.value).toBe('hello world');
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.outbox).toEqual([]);
    expect(h.calls.status).toEqual([]);
  });
});

describe('composer ownership while contact verification is pending', () => {
  const first = { id: 'first', pubB64: PUB1 }, second = { id: 'second', pubB64: PUB2 };
  it('cancels a location link if sharing stops during contact verification', async () => {
    const h = buildSendMessage({ activeContact: first });
    const controller = new AbortController();
    const sent = h.sendMessage({ text: '📍 map link', canSend: () => !controller.signal.aborted, signal: controller.signal });
    controller.abort(); await sent;
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.outbox).toEqual([]);
    expect(h.input.value).toBe('hello world');
  });
  it.each(['sent', 'denied', 'storage failure'])('one-tap reply leaves the composer alone: %s', async outcome => {
    const h = buildSendMessage({ activeContact: first, permit: outcome !== 'denied', saveMessage: () => outcome !== 'storage failure' });
    h.toggleNrn();
    h.drafts.first = h.input.value;
    const sent = h.sendMessage({ text: 'Tomorrow works' });
    expect(h.input.value).toBe('hello world');
    await h.sendMessage({ text: 'duplicate' });
    await sent;
    expect(h.nrn()).toBe(true);
    expect(h.input.value).toBe('hello world');
    expect(h.drafts.first).toBe('hello world');
    expect(h.calls.outbox.map(item => item.text)).toEqual(outcome === 'sent' ? ['Tomorrow works'] : []);
    expect(h.calls.saved[0]?.nrn).toBeUndefined();
  });
  it.each([true, false])('deleting a draft during verification neither sends nor restores it (permit=%s)', async permit => {
    const h = buildSendMessage({ activeContact: first, permit });
    const sent = h.sendMessage();
    h.discardDraft();
    await sent;
    expect(h.calls.saved).toEqual([]);
    expect(h.drafts).toEqual({});
    expect(h.input.value).toBe('');
    expect(h.sendBtn.disabled).toBe(false);
  });

  it('takes the lock and text synchronously and keeps the next draft through a chat switch', async () => {
    const h = buildSendMessage({ activeContact: first });
    const sent = h.sendMessage();
    expect(h.sendBtn.disabled).toBe(true);
    expect(h.input.value).toBe('');
    h.input.value = 'next draft';
    const duplicate = h.sendMessage();
    h.drafts.first = h.input.value;
    h.switchChat(second);
    h.input.value = 'private to second';
    await Promise.all([sent, duplicate]);
    expect(h.calls.saved).toMatchObject([{ contactId: first.id, text: 'hello world' }]);
    expect(h.calls.outbox).toMatchObject([{ pub: PUB1, text: 'hello world' }]);
    expect(h.drafts.first).toBe('next draft');
    expect(h.input.value).toBe('private to second');
    expect(h.sendBtn.disabled).toBe(false);
  });
  it.each(['denied', 'error'])('restores only an empty original composer on verification %s', async reason => {
    const permit = async () => { if (reason === 'error') throw Error('unavailable'); return false; };
    const h = buildSendMessage({ activeContact: first, permit });
    h.input.value = '  unsent  ';
    await h.sendMessage();
    expect(h.input.value).toBe('  unsent  ');
    const again = h.sendMessage();
    h.input.value = 'newer';
    await again;
    expect(h.input.value).toBe('newer');
    const changed = h.sendMessage();
    h.switchChat(second);
    await changed;
    expect(h.input.value).toBe('');
    expect(h.drafts.first).toBe('newer');
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.deposits).toEqual([]);
    expect(h.sendBtn.disabled).toBe(false);
  });
  it('neither sends nor restores into another account after cleanup', async () => {
    const h = buildSendMessage({ activeContact: first });
    const sent = h.sendMessage();
    h.ac.abort();
    await sent;
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.deposits).toEqual([]);
    expect(h.input.value).toBe('');
    expect(h.drafts).toEqual({});
  });
  it('consumes the submitted no-reply flag without resetting the next one', async () => {
    const h = buildSendMessage({ activeContact: first });
    h.toggleNrn();
    const sent = h.sendMessage();
    expect(h.nrn()).toBe(false);
    h.toggleNrn();
    await sent;
    expect(h.calls.saved).toMatchObject([{ nrn: true }]);
    expect(h.nrn()).toBe(true);
  });
  it('restores the unsaved draft and flag when the quota retry also fails', async () => {
    let attempts = 0;
    const h = buildSendMessage({ activeContact: first, saveMessage: () => { attempts++; return false; } });
    h.toggleNrn();
    await h.sendMessage();
    expect(attempts).toBe(2);
    expect(h.input.value).toBe('hello world');
    expect(h.nrn()).toBe(true);
    expect(h.calls.outbox).toEqual([]);
    expect(h.calls.deposits).toEqual([]);
    expect(h.sendBtn.disabled).toBe(false);
  });
});

describe('sendMessage direct-first (sliced from index.html)', () => {
  it('does not send from a stale open chat when its contact is gone', async () => {
    const contact = { id: 'peer', pubB64: PUB1 };
    let sent = false;
    const peers = { [PUB1]: fakePeer(() => { sent = true; }) };
    const h = buildSendMessage({ peers, activeContact: contact, storedContact: () => undefined });
    await h.sendMessage();
    expect(sent).toBe(false);
    expect(h.input.value).toBe('');
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.deposits).toEqual([]);
    expect(h.calls.outbox).toEqual([]);
    expect(h.calls.fanOut).toBe(0);
  });
  it('preserves the unsaved draft when the contact read fails rather than confirming deletion', async () => {
    const h = buildSendMessage({ activeContact: { id: 'peer', pubB64: PUB1 }, storedContact: null });
    await h.sendMessage();
    expect(h.input.value).toBe('hello world');
    expect(h.calls.saved).toEqual([]);
    expect(h.calls.deposits).toEqual([]);
  });
  it('cancels the group fallback and linked copies if the group is deleted while waiting for ACK', async () => {
    const group = { id: 'trip', isGroup: true, members: [{ id: 'bob', pubB64: PUB1 }] };
    const peers = { [PUB1]: fakePeer(() => h.block(group.id)) };
    const h = buildSendMessage({ peers, waiter: createDirectAckWaiter({ timeoutMs: 30 }), activeContact: group });
    await h.sendMessage();
    expect(h.calls.stats).toEqual(['directNoAck']);
    expect(h.calls.deposits).toEqual([]);
    expect(h.calls.copies).toEqual([]);
  });
  it('does not recreate the outbox or fan out after a block during the direct ACK wait', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 30 });
    const contact = { id: 'peer', pubB64: PUB1 };
    const peers = { [PUB1]: fakePeer(() => h.block(contact.id)) };
    const h = buildSendMessage({ peers, waiter, activeContact: contact });
    await h.sendMessage();
    expect(h.calls.stats).toEqual(['directNoAck']);
    expect(h.calls.deposits).toEqual([]);
    expect(h.calls.fanOut).toBe(0);
    expect(h.calls.outbox).toEqual([]);
  });
  it('DC delivery and direct ACK do not await hanging franking registration or fan-out', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 50 });
    const peers = { [PUB1]: fakePeer(() => waiter.resolve(PUB1, TS)) };
    const { sendMessage, calls } = buildSendMessage({ peers, waiter, activeContact: { id: 'peer', pubB64: PUB1 }, auxiliaryPending: true });
    await sendMessage();
    expect(calls.stats).toEqual(['directAck']); expect(calls.deposits).toHaveLength(0); expect(calls.fanOut).toBe(1);
  });
  it('1:1 ack → deposit skipped (0 deposits), fan-out still runs, delivered marked', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 50 });
    const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1, name: 'Alice' };
    const peers = { [PUB1]: fakePeer(() => waiter.resolve(PUB1, TS)) };
    const { sendMessage, calls } = buildSendMessage({ peers, waiter, activeContact: contact });
    await sendMessage();
    expect(calls.deposits).toHaveLength(0);
    expect(calls.fanOut).toBe(1); // multi-device self-sync is a separate path — never skipped
    expect(calls.status).toEqual([{ ts: TS, status: 'delivered' }]);
    expect(calls.stats).toEqual(['directAck']);
    expect(calls.outbox).toHaveLength(0);
  });

  it('1:1 no ack → exactly one deposit (the offline guarantee is intact)', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 30 });
    const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1, name: 'Alice' };
    const peers = { [PUB1]: fakePeer(null) }; // channel open, peer app silent
    const { sendMessage, calls } = buildSendMessage({ peers, waiter, activeContact: contact });
    await sendMessage();
    expect(calls.deposits).toHaveLength(1);
    expect(calls.deposits[0].to).toBe(contact.id);
    expect(calls.fanOut).toBe(1);
    expect(calls.stats).toEqual(['directNoAck']);
    expect(calls.outbox).toMatchObject([{ pub: PUB1, afterDirect: true, env: { ts: TS, payload: 'CT-1TO1' } }]);
  });

  it('1:1 socket closes mid-write → cancels the waiter and queues the same envelope for relay', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 5000 });
    const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1 };
    let frame;
    const peers = { [PUB1]: fakePeer(data => { frame = JSON.parse(data); throw new Error('closed'); }) };
    const { sendMessage, calls } = buildSendMessage({ peers, waiter, activeContact: contact });
    await sendMessage();
    expect(waiter.size).toBe(0);
    expect(calls.outbox).toMatchObject([{ afterDirect: true, env: frame }]);
    expect(calls.deposits).toHaveLength(1);
    expect(calls.fanOut).toBe(1);
  });

  it('1:1 peer offline → outbox queue + deposit, exactly as before Step 2', async () => {
    const waiter = createDirectAckWaiter({ timeoutMs: 30 });
    const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1, name: 'Alice' };
    const { sendMessage, calls } = buildSendMessage({ peers: {}, waiter, activeContact: contact });
    await sendMessage();
    expect(calls.outbox).toHaveLength(1);
    expect(calls.deposits).toHaveLength(1);
    expect(calls.stats).toEqual([]); // no direct attempt, nothing counted
  });

  it('1:1 module absent → legacy dual-path (direct send AND deposit)', async () => {
    const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1, name: 'Alice' };
    let dcSent = 0;
    const peers = { [PUB1]: fakePeer(() => { dcSent++; }) };
    const { sendMessage, calls } = buildSendMessage({ peers, waiter: null, activeContact: contact });
    await sendMessage();
    expect(dcSent).toBe(1);
    expect(calls.deposits).toHaveLength(1);
    expect(calls.stats).toEqual([]);
  });

  it.each([[false, 'failed'], [true, 'deposited']])('group: one direct ACK and one relay ACK=%s → %s', async (relayAck, status) => {
    const waiter = createDirectAckWaiter({ timeoutMs: 30 });
    const group = { id: 'grpgrpgrp1', isGroup: true, name: 'G', members: [
      { id: 'm1m1m1m1m1m1', pubB64: PUB1 }, { id: 'm2m2m2m2m2m2', pubB64: PUB2 },
    ] };
    const peers = {
      [PUB1]: fakePeer(() => waiter.resolve(PUB1, TS)),
      [PUB2]: fakePeer(null),
    };
    const { sendMessage, calls } = buildSendMessage({ peers, waiter, activeContact: group, relayAck });
    await sendMessage();
    expect(calls.skDist).toHaveLength(2); // sender keys still distributed to both
    expect(calls.deposits.map(d => d.to)).toEqual(['m2m2m2m2m2m2']);
    expect(calls.stats.sort()).toEqual(['directAck', 'directNoAck']);
    expect(calls.status).toEqual([{ ts: TS, status }]);
    expect(calls.result.pending).toEqual(relayAck ? [] : ['m2m2m2m2m2m2']);
    expect(calls.result.confirmed).toEqual(relayAck ? ['m1m1m1m1m1m1', 'm2m2m2m2m2m2'] : ['m1m1m1m1m1m1']);
  });
});

describe('group text confirmation and retry', () => {
  const group = { id: 'group', isGroup: true, members: [{ id: 'one', pubB64: PUB1 }] };
  const record = { msgId: 'meId00000001:' + TS, contactId: group.id, text: 'hello', mine: true, failed: true, ts: TS };

  it('tracks the new group ID on every copy after another tab claims the first ID', async () => {
    const { sendMessage, calls } = buildSendMessage({ activeContact: group, relayAck: true,
      saveMessage: row => row.ts === TS ? 'collision' : true });
    await sendMessage();
    const ts = TS + 1;
    expect(calls.saved).toMatchObject([{ ts, msgId: 'meId00000001:' + ts, groupPending: ['one'] }]);
    expect(calls.copies).toMatchObject([{ ts }]);
    expect(calls.deposits).toMatchObject([{ ts }]);
    expect(calls.status).toEqual([{ ts, status: 'deposited' }]);
  });

  it.each([
    ['missing relay ACK', {}],
    ['missing sender-key ACK even if the ciphertext would be accepted', { keyAck: false, relayAck: true }],
    ['no other members', { storedContact: { ...group, members: [] } }],
    ['encryption failure', { encryptGroup: async () => { throw Error('unavailable'); } }],
  ])('retains one retryable message on %s', async (_, opts) => {
    const { sendMessage, calls } = buildSendMessage({ activeContact: group, ...opts });
    await sendMessage();
    expect(calls.saved).toMatchObject([{ ...record, text: 'hello world' }]);
    expect(calls.status).toEqual([{ ts: TS, status: 'failed' }]);
  });

  it('still queues offline group text behind its key without declaring success', async () => {
    const { sendMessage, calls } = buildSendMessage({ activeContact: group, keyAck: false, offline: true });
    await sendMessage();
    expect(calls.deposits).toMatchObject([{ to: 'one', requireAck: true }]);
    expect(calls.status).toEqual([{ ts: TS, status: 'failed' }]);
  });

  it('re-encrypts once on repeated clicks with the original deadline, quote and current members', async () => {
    const replyTo = { msgId: 'a:1', text: 'hello?' };
    const timed = { ...record, authenticated: true, disappearAt: TS + 30000, replyTo };
    const wires = [], direct = [];
    const { retryGroupText, calls } = buildSendMessage({ activeContact: group, relayAck: true,
      storedContact: { ...group, members: [{ id: 'two', pubB64: PUB2 }] },
      peers: { [PUB2]: fakePeer(str => direct.push(JSON.parse(str))) },
      encryptGroup: async (id, wire) => { wires.push(wire); return 'fresh'; } });
    await Promise.all([retryGroupText(timed), retryGroupText(timed)]);
    expect(wires).toEqual([expiry.encodeExpiry(timed.text, timed, 'text')]);
    expect(calls.skDist).toEqual([{ pub: PUB2, force: true }]);
    const fields = { replyTo: { msgId: replyTo.msgId, text: 'reply' }, ts: TS, disappearAt: timed.disappearAt };
    expect(direct).toMatchObject([{ ...fields, msgId: record.msgId, payload: 'fresh' }]);
    expect(calls.deposits).toMatchObject([{ to: 'two', requireAck: true, payload: { ...fields, payload: 'fresh' } }]);
    expect(calls.copies).toMatchObject([fields]);
    expect(calls.status).toEqual([{ ts: TS, status: 'deposited' }]);
    expect(calls.saved).toEqual([]);
  });

  it('drops expired quotes and refuses stale messages or revoked permission before key distribution', async () => {
    const h = buildSendMessage({ activeContact: group });
    for (const patch of [{ deleted: true }, { failed: false }, { mine: false }, { disappearAt: TS }, { msgId: 'foreign:' + TS }]) {
      await h.retryGroupText({ ...record, ...patch });
    }
    expect(h.calls.skDist).toEqual([]);
    for (const storedContact of [null, { ...group, blocked: true }, { ...group, kicked: true }, { ...group, announceOnly: true }, group]) {
      const current = buildSendMessage({ activeContact: group, storedContact, permit: storedContact !== group });
      await current.retryGroupText(record);
      expect(current.calls.skDist).toEqual([]);
    }
    await h.retryGroupText({ ...record, replyTo: { disappearAt: TS, text: 'expired' } });
    expect(h.calls.deposits[0].payload.replyTo).toBeUndefined();
  });
});

// ── (3) The real handleIncoming, sliced — the ack flag ──────────────
function buildHandleIncoming({ stored = null, decrypt = 'hello text', replay = false } = {}) {
  const puts = [];
  const contact = { id: 'c1c1c1c1c1c1', pubB64: PUB1, name: 'Alice', unread: 0 };
  const fn = new Function(
    'dbGet', 'dbPut', 'dbGetAll', '_replayCache', 'decryptFrom', 'decryptGroupMsg',
    'addContact', 'verifySignature', 'showKeyChangeWarning', 'safeMsgId',
    'activeContact', '_shouldAlert', 'playNotif', 'Notification', 'announceToSR',
    'appendMsg', 'showSmartReplies', '_renderContactsThrottled', 'broadcastToTabs',
    't', '_dbg', '_myOtherDevices', '_focusActive', '_attribDevCache', 'MS', '_myAcctRoot', '_expiryModule',
    `const correctedNow = Date.now; const _expiry = _expiryModule.createDisappearing({ dom: () => null, now: Date.now, decrypt: decryptFrom });
     const _requests = { admit: async () => true }; const contactDisplayName = c => c?.name || '';
     ${sliceBetween('async function handleIncoming(msg, ackOut) {', '// ===== P2P connection per contact =====')}
     return handleIncoming;`);
  const handleIncoming = fn(
    async (store, key) => {
      if (store === 'contacts') return key === contact.id ? contact : null;
      if (store === 'messages') return stored;
      return null;
    },
    async (store, value) => { puts.push({ store, value }); return true; },
    async () => [contact],
    { has: () => replay, add: () => {} },
    async () => decrypt,
    async () => null,
    async () => {}, async () => null, async () => {}, (s) => s,
    null, () => false, () => {}, undefined, () => {},
    () => {}, () => {}, () => {}, () => {},
    (k) => k, () => {}, async () => [], () => false, new Map(),
    { SEC: 1000, MIN: 60000 },
    null, expiry,
  );
  return { handleIncoming, puts };
}

describe('handleIncoming ackOut (sliced from index.html)', () => {
  const msg = { from: 'c1c1c1c1c1c1', fromPub: PUB1, fromName: 'Alice', payload: 'CT', ts: TS };

  it('sets stored=true after the message is persisted', async () => {
    const { handleIncoming, puts } = buildHandleIncoming();
    const ackOut = {};
    await handleIncoming({ ...msg }, ackOut);
    expect(ackOut.stored).toBe(true);
    expect(puts.some(p => p.store === 'messages' && p.value.text === 'hello text')).toBe(true);
  });

  it('sets stored=true when the message was already persisted (dedup hit)', async () => {
    const existing = { msgId: msg.from + ':' + TS, contactId: msg.from, text: 'hello text', mine: false, ts: TS };
    const { handleIncoming } = buildHandleIncoming({ stored: existing });
    const ackOut = {};
    await handleIncoming({ ...msg }, ackOut);
    expect(ackOut.stored).toBe(true);
  });

  it('does NOT set stored when decryption fails — the copy is dropped, no ack may ride on it', async () => {
    const { handleIncoming, puts } = buildHandleIncoming({ decrypt: null });
    const ackOut = {};
    await handleIncoming({ ...msg }, ackOut);
    expect(ackOut.stored).toBeUndefined();
    expect(puts.some(p => p.store === 'messages')).toBe(false);
  });

  it('acknowledges a persisted in-memory duplicate without writing it again', async () => {
    const existing = { msgId: msg.from + ':' + TS, text: 'already stored', mine: false, ts: TS };
    const { handleIncoming, puts } = buildHandleIncoming({ stored: existing, replay: true });
    const ackOut = {};
    await handleIncoming({ ...msg }, ackOut);
    expect(ackOut.stored).toBe(true);
    expect(puts.filter(p => p.store === 'messages')).toHaveLength(0);
  });

  it('does not acknowledge a concurrent duplicate before its first copy is persisted', async () => {
    const { handleIncoming, puts } = buildHandleIncoming({ replay: true });
    const ackOut = {};
    await handleIncoming({ ...msg }, ackOut);
    expect(ackOut.stored).toBeUndefined();
    expect(puts.filter(p => p.store === 'messages')).toHaveLength(0);
  });

  it('without ackOut (relay path) behaviour is unchanged', async () => {
    const { handleIncoming, puts } = buildHandleIncoming();
    await handleIncoming({ ...msg });
    expect(puts.some(p => p.store === 'messages')).toBe(true);
  });

  it('preserves an outer deadline when offline pairing has no expiry-v1 capability', async () => {
    const { handleIncoming, puts } = buildHandleIncoming();
    const disappearAt = Date.now() + 30000;
    await handleIncoming({ ...msg, disappearAt }, {});
    expect(puts.find(p => p.store === 'messages').value.disappearAt).toBe(disappearAt);
    const dispatch = sliceBetween("if (msg.type === 'msg') {", "if (msg.type === 'file') {");
    expect(dispatch).toContain('disappearAt: msg.disappearAt');
  });
});

// ── Wiring pins ─────────────────────────────────────────────────────
describe('direct-first wiring (index.html / sw.js)', () => {
  it('module is imported and bridged', () => {
    expect(html).toContain("import { createDirectAckWaiter } from './src/app/direct-ack.js';");
    expect(html).toContain('window.__breezeDirectAck = { createDirectAckWaiter };');
    expect(sw).toContain("'/src/app/direct-ack.js'");
  });

  it('sender instantiates the waiter and resolves it from the DC ack branch', () => {
    expect(html).toContain('globalThis.__breezeDirectAck?.createDirectAckWaiter(');
    expect(html).toContain('_directAck?.resolve(contact.pubB64, msg.i)');
  });

  it('both send paths register the expectation BEFORE the direct send', () => {
    const oneToOne = sliceBetween('// P2P direct (preferred)', 'if (!directAcked) {');
    expect(oneToOne).toContain('_directAck?.expect(contact.pubB64, ts)');
    expect(oneToOne.indexOf('_directAck?.expect(contact.pubB64, ts)'))
      .toBeLessThan(oneToOne.indexOf('peer.dc.send(JSON.stringify(envelope))'));
    expect(html).toContain('_directAck?.expect(m.pubB64, ts)');
  });

  it('the 1:1 deposit is guarded by the ack, and _fanOut sits OUTSIDE the guard', () => {
    const guard = sliceBetween('if (!directAcked) {', '_fanOut(contact, wireText, ts,');
    expect(guard).toContain('await flushOutbox(contact.pubB64, { added: queued })');
    expect(guard).not.toContain('await relaySend(contact.id,');
    expect(guard).not.toContain('_fanOut(');
  });

  it('receiver acks are gated on confirmed persistence', () => {
    expect(html.match(/if \(ackOut\.stored\) \{ try \{ ch\.send/g)).toHaveLength(3); // msg, file, group_msg
    expect(html).toContain('if (ackOut) ackOut.stored = true;');
  });
});
