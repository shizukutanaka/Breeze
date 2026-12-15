// D4 honesty fix (P2P weakness audit 2026-11-14, wave 1): the delivery
// states and the loss paths must say what actually happened.
//
//  (1) 'delivered' (✓✓) means the RECIPIENT'S DEVICE confirmed it
//      persisted the message. A relay ack proves only that the relay
//      accepted a deposit, so relaySend / scheduleRetry now mark the
//      separate 'deposited' state (persisted as dep, never ack), and
//      updateMsgStatus keeps the two apart in DOM and IDB.
//  (2) The plain inbox was the one queue whose cap drops were NOT
//      counted: handleMsgSend now counts them (both trims) and
//      handleMsgPoll surfaces the count once, mirroring the sealed
//      queue's long-standing behaviour.
//  (3) flushOutbox discarded >7-day entries with a bare `continue`:
//      the discard now toasts, audit-logs, and marks each message
//      failed (✗, tap to retry) in its conversation.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEnv, apiRequest } from './helpers/mockKV.js';
import { handleMsgSend, handleMsgPoll, mailboxStore } from '../_worker.js';
import { outboxWorld, NOW, PEER } from './helpers/outbox-world.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(HERE, '..', 'index.html'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker);
  expect(start, `marker ${startMarker}`).toBeGreaterThan(-1);
  expect(end, `marker ${endMarker}`).toBeGreaterThan(start);
  return html.slice(start, end);
}

const req = (b) => apiRequest('/api/msg/x', b);
const MS = { SEC: 1000, MIN: 60000, HOUR: 3600000, DAY: 86400000, WEEK: 604800000 };

// ── (2) Worker: plain-inbox drop accounting ───────────────────────
describe('worker — plain inbox dropped counter (D4)', () => {
  beforeEach(() => { globalThis._msgDedup = new Map(); });

  it('counts cap drops and surfaces them exactly once on the next poll', async () => {
    const env = makeEnv();
    const now = Date.now();
    // 105 distinct deposits into a 100-deep queue: the 5 oldest are
    // pushed out by the cap while the recipient is away.
    for (let i = 0; i < 105; i++) {
      const res = await handleMsgSend(
        { to: 'bob00001', from: 'alice001', payload: `CT-${i}-` + 'x'.repeat(48), ts: now },
        '203.0.113.7', env, req({}));
      expect(res.status).toBe(200);
    }
    expect(await mailboxStore(env, 'inbox', 'bob00001').readDropped()).toBe('5');

    const poll1 = await handleMsgPoll({ id: 'bob00001', lastTs: 0 }, env, req({}));
    const body1 = await poll1.json();
    expect(body1.messages).toHaveLength(100);
    expect(body1.dropped).toBe(5);
    // Surfaced once: the counter is reset by the poll that reported it.
    expect(await mailboxStore(env, 'inbox', 'bob00001').readDropped()).toBeNull();

    const poll2 = await handleMsgPoll({ id: 'bob00001', lastTs: 0 }, env, req({}));
    const body2 = await poll2.json();
    expect(body2.dropped).toBeUndefined();
  });

  it('no drops → no dropped field, byte-shape unchanged', async () => {
    const env = makeEnv();
    const res = await handleMsgSend(
      { to: 'bob00001', from: 'alice001', payload: 'CT-single', ts: Date.now() },
      '203.0.113.7', env, req({}));
    expect(res.status).toBe(200);
    const poll = await handleMsgPoll({ id: 'bob00001', lastTs: 0 }, env, req({}));
    const body = await poll.json();
    expect(body.messages).toHaveLength(1);
    expect('dropped' in body).toBe(false);
  });
});

// ── (1a) updateMsgStatus: deposited ≠ delivered ───────────────────
function buildStatusWorld(record) {
  record.contactId = 'bob00001xxxx';
  const src = sliceBetween('function updateMsgStatus', 'function renderReactions');
  const puts = [];
  const classSet = new Set(['sent']);
  const statusEl = {
    textContent: '✓', title: 'Sent',
    classList: {
      contains: (c) => classSet.has(c),
      add: (c) => classSet.add(c),
      remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
    },
    setAttribute(k, v) { this['attr_' + k] = v; },
    removeAttribute(k) { delete this['attr_' + k]; },
  };
  const msgEl = { dataset: { msgid: record.ts + '-1', ts: String(record.ts) }, querySelector: (sel) => (sel === '.msg-status' ? statusEl : { getAttribute: () => '' }) };
  const _DOM = { get: () => ({ querySelectorAll: () => [msgEl] }) };
  const dbGetByIndex = async () => [record];
  const dbPut = async (store, rec) => { puts.push(rec); return true; };
  const t = (key, ...args) => key + (args.length ? ':' + args.join(',') : '');
  const factory = new Function('_DOM', 'activeContact', 'dbGetByIndex', 'dbPut', 'MS', 't', '_dbg',
    src + '\nreturn updateMsgStatus;');
  const updateMsgStatus = factory(_DOM, { id: 'bob00001xxxx' }, dbGetByIndex, dbPut, MS, t, () => {});
  return { updateMsgStatus, puts, classSet, statusEl };
}
const flushAsync = () => new Promise((r) => setTimeout(r, 10));

describe('client — updateMsgStatus semantics (D4)', () => {
  it('keeps partial sends retryable until the last missing root confirms, including queued retries', async () => {
    const record = { mine: true, ts: 5000, failed: true, groupPending: ['bob', 'cara', 'dan'] };
    const w = buildStatusWorld(record);
    const mark = (status, result) => w.updateMsgStatus(5000, status, record.contactId, undefined, undefined, result);
    await mark('failed', { pending: ['cara', 'dan'] });
    await mark('deposited');
    await mark('delivered');
    await mark('read');
    await mark('deposited', { member: 'linked-device' });
    expect(record).toMatchObject({ failed: true, groupPending: ['cara', 'dan'], ack: false, dep: false });
    expect(w.statusEl['attr_data-action']).toBe('retry-msg');
    await mark('deposited', { member: 'cara' });
    await mark('failed', { pending: ['cara', 'dan'] });
    expect(record.groupPending).toEqual(['dan']);
    expect(w.statusEl.textContent).toBe('✗ infoMembers: 1');
    await mark('deposited', { member: 'dan' });
    expect(record).toMatchObject({ failed: false, dep: true, ack: false });
    expect(record.groupPending).toBeUndefined();
    expect(w.statusEl['attr_data-action']).toBeUndefined();
    await mark('failed', { pending: ['dan'] });
    expect(record.failed).toBe(false);
  });

  it("'deposited' persists dep (never ack) and renders the deposited class", async () => {
    const record = { mine: true, ts: 5000 };
    const w = buildStatusWorld(record);
    w.updateMsgStatus(5000, 'deposited', 'bob00001xxxx');
    await flushAsync();
    expect(record.dep).toBe(true);
    expect(record.ack).toBeFalsy();
    expect(w.puts).toHaveLength(1);
    expect(w.classSet.has('deposited')).toBe(true);
    expect(w.classSet.has('delivered')).toBe(false);
    expect(w.statusEl.textContent).toBe('✓'); // NOT ✓✓ — that is reserved for receipt
    expect(w.statusEl.title).toBe('deposited');
  });

  it("'delivered' upgrades a deposited message: ack set, ✓✓ rendered", async () => {
    const record = { mine: true, ts: 5000, dep: true };
    const w = buildStatusWorld(record);
    w.classSet.delete('sent'); w.classSet.add('deposited');
    w.updateMsgStatus(5000, 'delivered', 'bob00001xxxx');
    await flushAsync();
    expect(record.ack).toBe(true);
    expect(w.classSet.has('delivered')).toBe(true);
    expect(w.classSet.has('deposited')).toBe(false);
    expect(w.statusEl.textContent).toBe('✓✓');
  });

  it("'deposited' never downgrades an already-acked record", async () => {
    const record = { mine: true, ts: 5000, ack: true };
    const w = buildStatusWorld(record);
    w.updateMsgStatus(5000, 'deposited', 'bob00001xxxx');
    await flushAsync();
    expect(record.dep).toBeFalsy();
    expect(w.puts).toHaveLength(0);
  });
});

// ── (1b) Wiring pins: which call sites may say 'delivered' ───────
describe('client — status call-site wiring (D4)', () => {
  it("relaySend marks relay acks 'deposited' at all seven ack sites, including cancellable live deposits", () => {
    // Three sites until H4 (2026-11-16); the fourth is the legacy
    // path's failover deposit — a stand-in relay's ack, so the SAME
    // rule applies: 'deposited', never 'delivered' (asserted above).
    const src = sliceBetween('async function relaySend', 'function scheduleRetry');
    expect(src).not.toContain("updateMsgStatus(msgTs, 'delivered')");
    expect(src).toContain("if (!(requireAck && payload.isGroupSK)) updateMsgStatus(msgTs, 'deposited'");
    expect(src.match(/&& msgTs\) deposited\(\)/g)).toHaveLength(7);
  });

  it("scheduleRetry's fan-out retry also marks 'deposited'", () => {
    const src = sliceBetween('function scheduleRetry', '// v3.6: Outbox badge');
    expect(src).toContain("updateMsgStatus(item.payload.ts, 'deposited', item.payload.groupId || item.to, item.payload.msgId || item.payload.from + ':' + item.payload.ts, undefined, { member: item.to })");
    expect(src).not.toContain("updateMsgStatus(item.payload.ts, 'delivered')");
  });

  it("the direct P2P ack keeps 'delivered' (1:1 and group)", () => {
    expect(html).toContain("if (directAcked) updateMsgStatus(ts, 'delivered', contact.id, msgId)");
    expect(html).toContain("pending.size ? 'failed' : owed.length || redistribute ? 'deposited' : 'delivered'");
  });

  it('render mapping: dep renders deposited, ack alone renders delivered', () => {
    expect(html).toContain("meta.ack ? 'delivered' : meta.dep ? 'deposited' : 'sent'");
    expect(html).toContain("else if (isMine && meta.dep) statusTitle = t('deposited');");
  });

  it('plain poll surfaces dropped with the same toast as the sealed poll', () => {
    const src = sliceBetween('async function _pollRelayOnce', 'function schedulePoll');
    expect(src.match(/showToast\(t\('toastMsgsDropped', (data|sData)\.dropped\), 'error'\)/g)).toHaveLength(2);
  });
});

// ── (3) flushOutbox: expiry is reported, never silent ────────────
describe('client — flushOutbox expiry notification (D4)', () => {
  it('retains a >7-day entry with an expiry notice and a failed mark; the fresh entry still sends', async () => {
    const w = outboxWorld({ items: [
      { text: 'fresh one', ts: NOW, attempts: 0, meta: { msgId: 'm-fresh' } },
      { text: 'stale one', ts: NOW - 8 * MS.DAY, attempts: 0, meta: { msgId: 'm-stale' } },
    ] });
    await w.flush();
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.stale).toHaveBeenCalledTimes(1);
    expect(w.stale).toHaveBeenCalledWith(PEER);
    expect(w.records.get('m-stale').failed).toBe(true);
    expect(w.records.get('m-fresh').failed).toBe(false);
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.queue.get(PEER)[0].meta.msgId).toBe('m-stale');
    const src = sliceBetween('async function flushOutbox', '// ═══ DRY: Signal helper');
    expect(src).toContain("showToast(t('toastOutboxExpired', 1), 'error')");
    expect(src).toContain('expired undelivered (>7 days)');
  });

  it('an unexpired queue flushes with no expiry toast', async () => {
    const w = outboxWorld();
    await w.flush();
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.stale).not.toHaveBeenCalled();
  });
});
