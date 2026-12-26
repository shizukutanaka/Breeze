import { vi } from 'vitest';
import { createAppOutbox } from '../../src/app/outbox.js';
import { createDirectAckWaiter } from '../../src/app/direct-ack.js';
import { expired } from '../../src/app/disappearing.js';

export const NOW = 1700000000000;
export const PEER = 'peer00000001-public-key';
export const ME = 'sender000001';
export const DAY = 86400000;

export function outboxWorld({ items = [{ text: 'hello', ts: NOW, attempts: 0, meta: { msgId: ME + ':' + NOW } }], ...overrides } = {}) {
  let now = NOW;
  const queue = new Map([[PEER, structuredClone(items)]]);
  const records = new Map(items.map(item => [item.meta?.msgId || ME + ':' + item.ts,
    { msgId: item.meta?.msgId || ME + ':' + item.ts, contactId: PEER.slice(0, 12), text: item.text, ts: item.ts, mine: true, disappearAt: item.meta?.disappearAt }]));
  const snapshots = [];
  const ack = createDirectAckWaiter({ timeoutMs: 10 });
  const peer = { connected: true, dc: { readyState: 'open', send: vi.fn(str => ack.resolve(PEER, JSON.parse(str).ts)) } };
  const stale = vi.fn();
  const db = {
    get: vi.fn(async (store, id) => store === 'contacts' ? { id, pubB64: PEER } : structuredClone(records.get(id))),
    put: vi.fn(async (_store, record) => { records.set(record.msgId, structuredClone(record)); return true; }),
  };
  const D = {
    queue, persist: vi.fn(async () => { snapshots.push(structuredClone([...queue])); return true; }), now: () => now,
    retryMs: 5000, maxAge: 7 * DAY, expired,
    identity: () => ({ id: ME, pub: 'sender-key', name: 'Sender' }), db,
    encrypt: vi.fn(async () => 'ciphertext'), version: 5, permit: vi.fn(async () => true),
    peer: () => peer, ack: () => ack, buffer: vi.fn(async () => {}), stat: vi.fn(), canRelay: () => false,
    homeMetadata: () => ({}), buildWire: vi.fn(async (_to, payload) => ({ ...payload, sv: 2, se: { ct: 'sealed' } })),
    homes: vi.fn(async () => ({ homes: [{ url: 'https://relay.test' }] })),
    origin: () => true, verdict: vi.fn(async () => 'ok'), post: vi.fn(async () => Response.json({ ok: true, ack: now })),
    wallNow: () => now, noteQuota: vi.fn(), throttle: vi.fn(async () => ({ notBefore: now + 60000 })),
    contact: () => null, dom: () => null, t: key => key, log: vi.fn(), stale,
    ...overrides,
  };
  const delivery = createAppOutbox(D);
  return { D, queue, records, snapshots, ack, peer, stale, delivery, item: queue.get(PEER)[0],
    flush: () => delivery.flush(PEER), advance: ms => { now += ms; }, now: () => now };
}
