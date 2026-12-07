import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { outboxWorld, PEER, NOW } from './helpers/outbox-world.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const statusSource = slice('function updateMsgStatus', 'function renderReactions');
const ackSource = slice('function updateDeliveryState', 'function handleBinaryChunk');
const readSource = slice('async function showReadReceipt', '// TURN credentials');
const message = (ts, contactId = 'alice', extra = {}) => ({ msgId: 'self:' + ts, contactId, ts, mine: true, ...extra });

function world(initial, initialContact = 'alice') {
  const records = structuredClone(initial), bubbles = new Map();
  let active = initialContact;
  function render() {
    bubbles.clear();
    for (const m of records.filter(m => m.contactId === active)) {
      const classes = new Set([m.readAt ? 'read' : m.ack ? 'delivered' : m.failed ? 'failed' : m.dep ? 'deposited' : 'sent']);
      const status = { classes, textContent: m.readAt || m.ack ? '✓✓' : '✓',
        classList: { add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)) },
        setAttribute: vi.fn(), removeAttribute: vi.fn() };
      bubbles.set(m.msgId || m.ts + '-1', { dataset: { msgid: m.msgId || m.ts + '-1', ts: String(m.ts) }, querySelector: () => status, status });
    }
  }
  const D = {
    getContact: () => active ? { id: active } : null,
    _DOM: { get: () => ({ querySelectorAll: () => [...bubbles.values()] }) },
    dbGetByIndex: vi.fn(async (_store, _index, id) => structuredClone(records.filter(m => m.contactId === id))),
    dbPut: vi.fn(async (_store, record) => {
      if (_store === 'messages') {
        const i = records.findIndex(m => m.contactId === record.contactId && (record.msgId ? m.msgId === record.msgId : !m.msgId && m.ts === record.ts));
        records[i] = structuredClone(record);
      }
      return true;
    }), _dbg: vi.fn(), t: key => key,
  };
  function load() {
    render();
    return new Function('D', `
      const { _DOM, dbGetByIndex, dbPut, _dbg, t } = D;
      const myId = 'self', MS = { SEC: 1000 }, _lastReadTs = {};
      const setTimeout = () => 1, clearTimeout = () => {};
      const activeContact = { get id() { return D.getContact()?.id; } };
      ${statusSource}\n${ackSource}\n${readSource}
      return { update: updateMsgStatus, ack: updateDeliveryState, read: showReadReceipt };
    `)(D);
  }
  return { D, records, bubbles, ...load(), switchTo(id) { active = id; render(); }, reload: load };
}

describe('exact message receipts (deployed source)', () => {
  it.each([1000, 10000])('updates only the second message with %i ms spacing, in DOM and storage', async spacing => {
    const first = message(100000), second = message(100000 + spacing);
    const w = world([first, second]);
    await w.ack(String(second.ts), 0, 'alice');
    expect(w.records[0].ack).toBeUndefined();
    expect(w.records[1].ack).toBe(true);
    expect(w.bubbles.get(first.msgId).status.classes).toEqual(new Set(['sent']));
    expect(w.bubbles.get(second.msgId).status.classes).toEqual(new Set(['delivered']));
    expect(w.D._dbg).not.toHaveBeenCalled();
  });

  it('uses msgId, not timestamp, when the record has an ID', async () => {
    const w = world([message(100000), message(101000)]);
    await w.update(101000, 'read', 'alice', 'self:100000', 200000);
    expect(w.records[0].readAt).toBe(200000);
    expect(w.records[1].readAt).toBeUndefined();
    await w.update(101000, 'delivered', 'alice', 'unknown');
    expect(w.records[1].ack).toBeUndefined();
  });

  it('updates the originating conversation after switching, never the current chat with the same ID/timestamp', async () => {
    const w = world([message(100000), message(100000, 'bob')]);
    w.switchTo('bob');
    await w.ack('100000', 0, 'alice');
    expect(w.records[0].ack).toBe(true);
    expect(w.records[1].ack).toBeUndefined();
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['sent']));
    w.switchTo('alice');
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['delivered']));
  });

  it('rechecks the open conversation when storage finishes', async () => {
    const w = world([message(100000), message(100000, 'bob')]);
    let finish;
    const get = w.D.dbGetByIndex.getMockImplementation();
    w.D.dbGetByIndex.mockImplementationOnce((...args) => new Promise(resolve => { finish = async () => resolve(await get(...args)); }));
    const update = w.ack('100000', 0, 'alice');
    await Promise.resolve();
    w.switchTo('bob');
    await finish(); await update;
    expect(w.records[0].ack).toBe(true);
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['sent']));
  });

  it('persists read state across reload and rejects late delivered/deposited/failed downgrades', async () => {
    const w = world([message(100000)]);
    await w.update(100000, 'read', 'alice', 'self:100000', 200000);
    const reloaded = w.reload();
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['read']));
    await Promise.all(['delivered', 'deposited', 'failed', 'sent'].map(state => reloaded.update(100000, state, 'alice', 'self:100000')));
    expect(w.records[0]).toMatchObject({ ack: true, readAt: 200000, failed: false });
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['read']));
    expect(html).toContain('failed: m.failed, ack: m.ack, dep: m.dep, readAt: m.readAt');
  });

  it('serializes racing receipts so a later deposit cannot overwrite a read', async () => {
    const w = world([message(100000)]);
    await Promise.all([
      w.update(100000, 'read', 'alice', 'self:100000', 200000),
      w.ack('100000', 0, 'alice'),
      w.update(100000, 'deposited', 'alice', 'self:100000'),
    ]);
    expect(w.records[0].readAt).toBe(200000);
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['read']));
  });

  it('routes outbox confirmations through the same serialized status writer', async () => {
    const contactId = PEER.slice(0, 12), m = message(NOW, contactId);
    const w = world([m], contactId);
    const queued = outboxWorld({
      items: [{ text: 'queued', ts: NOW, meta: { msgId: m.msgId } }],
      status: (_pub, item, state) => w.update(item.ts, state, contactId, item.meta.msgId),
    });
    await Promise.all([w.update(NOW, 'read', contactId, m.msgId, NOW + 1000), queued.flush()]);
    expect(w.records[0]).toMatchObject({ ack: true, readAt: NOW + 1000 });
    expect(w.bubbles.get(m.msgId).status.classes).toEqual(new Set(['read']));
    expect(html).toContain('status: (pub, item, state) => updateMsgStatus(item.ts, state, pub.slice(0, 12), item.meta?.msgId');
  });

  it('falls back only to an exact timestamp on an ID-less record in the same conversation', async () => {
    const w = world([message(100000, 'alice', { msgId: undefined }), message(101000, 'alice', { msgId: undefined }), message(101000, 'bob', { msgId: undefined })]);
    await w.update(100500, 'delivered', 'alice', 'old:100500');
    expect(w.D.dbPut).not.toHaveBeenCalled();
    await w.update(101000, 'delivered', 'alice', 'old:101000');
    expect(w.records.map(m => m.ack)).toEqual([undefined, true, undefined]);
    expect(w.bubbles.get('100000-1').status.classes).toEqual(new Set(['sent']));
    expect(w.bubbles.get('101000-1').status.classes).toEqual(new Set(['delivered']));
  });

  it('reads through the exact upTo using the sender clock, even with that chat closed', async () => {
    const w = world([message(100000), message(101000, 'alice', { msgId: 'opaque-anchor' }), message(102000), message(100000, 'bob')]);
    w.switchTo('bob');
    await w.read('alice', 90000, 'opaque-anchor');
    expect(w.records.map(m => m.readAt)).toEqual([90000, 90000, undefined, undefined]);
    const reloaded = w.reload();
    w.switchTo('alice');
    expect(w.bubbles.get('opaque-anchor').status.classes).toEqual(new Set(['read']));
    expect(w.bubbles.get('self:102000').status.classes).toEqual(new Set(['sent']));
    await reloaded.read('alice', 80000, 'self:100000');
    expect(w.records[0].readAt).toBe(90000);
    await reloaded.read('alice', 200000, 'unknown');
    await reloaded.read('alice', 200000, []);
    await reloaded.read('alice', 200000, 'x'.repeat(129));
    await reloaded.read('alice', 200000, '');
    expect(w.records[2].readAt).toBeUndefined();
  });

  it('keeps cumulative legacy reads for modern and ID-less records within that conversation', async () => {
    const w = world([message(99000), message(100000, 'alice', { msgId: undefined }), message(101000), message(100000, 'bob')]);
    await w.read('alice', 100001);
    expect(w.records.map(m => m.readAt)).toEqual([100001, 100001, undefined, undefined]);
    await w.read('alice', 100000);
    expect(w.records.map(m => m.readAt)).toEqual([100001, 100001, undefined, undefined]);
  });

  it('does not use another conversation or an incoming record as the upTo anchor', async () => {
    const w = world([message(100000), message(101000, 'bob'), message(102000, 'alice', { mine: false })]);
    await w.read('alice', 200000, 'self:101000');
    await w.read('alice', 200000, 'self:102000');
    expect(w.D.dbPut).not.toHaveBeenCalled();
  });

  it('ignores absent conversations, unknown IDs, incoming/deleted records and invalid ACKs', async () => {
    const w = world([message(100000, 'alice', { mine: false }), message(101000, 'alice', { deleted: true })]);
    await w.ack('100000', 0, 'alice');
    await w.ack('101000', 0, 'alice');
    await w.ack('not-a-timestamp', 0, 'alice');
    await w.ack('100000', 2, 'alice');
    await w.ack('100000', 0);
    await w.ack('self:999999', 1, 'alice');
    expect(w.D.dbPut).not.toHaveBeenCalled();
  });

  it('logs storage failures without changing the bubble, and recovers for the next receipt', async () => {
    const w = world([message(100000)]);
    w.D.dbPut.mockRejectedValueOnce(new Error('disk unavailable'));
    await w.ack('100000', 0, 'alice');
    expect(w.D._dbg).toHaveBeenCalled();
    expect(w.bubbles.get('self:100000').status.classes).toEqual(new Set(['sent']));
    await w.ack('100000', 0, 'alice');
    expect(w.records[0].ack).toBe(true);
  });
});
