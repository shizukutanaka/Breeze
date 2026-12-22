import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createScheduledSend } from '../src/app/scheduled-send.js';

const bob = { id: 'bob', pubB64: 'bob-key', name: 'Bob' };
const job = () => ({ id: 'sched:1', contactId: 'bob', recipient: 'bob-key', sender: 'alice-key', text: 'scheduled text', sendAt: 1000 });
const clone = value => value === undefined ? value : structuredClone(value);
function host(extra = {}, stores = { identity: new Map([['sched:1', job()]]), contacts: new Map([['bob', clone(bob)]]), messages: new Map() }) {
  let busy = false, ts = 1000, lock = Promise.resolve();
  const controller = new AbortController();
  const D = {
    identity: () => ({ id: 'alice', pub: 'alice-key', name: 'Alice', sigPub: 'alice-signing' }),
    signal: controller.signal, MS: { SEC: 1000, MIN: 60000 }, version: 3, now: () => 1000,
    timestamp: vi.fn(() => ++ts),
    get: vi.fn(async (store, id) => clone(stores[store].get(id))),
    db: { transaction: name => {
      const jobs = { result: clone([...stores[name].values()]) };
      const tx = { objectStore: () => ({ getAll: () => jobs, delete: key => stores[name].delete(key) }) };
      queueMicrotask(() => { jobs.onsuccess(); tx.oncomplete(); });
      return tx;
    } },
    put: vi.fn(async (store, row, key) => {
      if (store === 'identity' && key === undefined) throw new DOMException('Out-of-line key required', 'DataError');
      stores[store].set(key ?? row.id ?? row.msgId, clone(row)); return true;
    }),
    del: vi.fn(async (store, id) => stores[store].delete(id)),
    lock: fn => { const p = lock.then(fn); lock = p.catch(() => {}); return p; },
    claim: () => { if (busy) return false; busy = true; return true; }, release: vi.fn(() => { busy = false; }),
    permit: vi.fn(async () => true), prepare: vi.fn(async (_c, text) => ({ wire: text, meta: { disappearAt: 90000 } })),
    expired: () => false, encrypt: vi.fn(async text => 'encrypted:' + text), encryptGroup: vi.fn(async () => 'group-encrypted'),
    sign: vi.fn(async () => 'signature'), author: vi.fn(async () => ({ groupAuthor: 'author-signature' })),
    distribute: vi.fn(async () => {}), distributeOwn: vi.fn(async () => {}),
    peer: () => null, ack: () => null, buffer: vi.fn(async () => {}), relay: vi.fn(async () => true),
    consume: () => true, delay: vi.fn(async () => {}), frank: vi.fn(), status: vi.fn(), append: vi.fn(), render: vi.fn(),
    copies: vi.fn(async () => {}), failure: vi.fn(), log: vi.fn(), ...extra,
  };
  const scheduler = createScheduledSend(D);
  return { scheduler, D, stores, controller, setBusy: value => { busy = value; } };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('scheduled messages', () => {
  it('clears only the cancelled recipient’s schedules, including retries and jobs created in another tab', async () => {
    const h = host({ relay: vi.fn(async () => false) });
    const other = { ...job(), id: 'sched:2', contactId: 'cara', recipient: 'cara-key' };
    h.stores.contacts.set('cara', { id: 'cara', pubB64: 'cara-key' });
    h.stores.identity.set(other.id, other);
    h.stores.identity.set('sched:3', { ...job(), id: 'sched:3', sendAt: 9000 });
    h.stores.identity.set('prefs', { id: 'prefs', contactId: 'bob' });
    await h.scheduler.run('sched:1');
    h.scheduler.arm(other, 1000);
    await h.scheduler.cancelRecipient('bob', true);
    expect([...h.stores.identity.keys()]).toEqual(['sched:2', 'prefs']);
    h.D.relay.mockClear().mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.D.relay.mock.calls.map(([id]) => id)).toEqual(['cara']);
    expect(h.stores.identity.has('prefs')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['buffer', 'ack', 'relay'])('cancels during %s without sending a later copy or recreating the schedule', async stage => {
    let release;
    const wait = vi.fn(() => new Promise(resolve => { release = resolve; }));
    const send = vi.fn();
    const h = host(stage === 'relay' ? { relay: wait } : {
      peer: () => ({ connected: true, dc: { readyState: 'open', send } }),
      ack: () => ({ expect: wait }), ...(stage === 'buffer' ? { buffer: wait } : {}),
    });
    const other = host({ lock: h.D.lock }, h.stores);
    const flight = h.scheduler.run('sched:1');
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    const cleanup = other.scheduler.cancelRecipient('bob', true);
    h.scheduler.cancelRecipient('bob', false);
    release(false);
    await Promise.all([flight, cleanup]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(h.D.relay).toHaveBeenCalledTimes(stage === 'relay' ? 1 : 0);
    expect(send).toHaveBeenCalledTimes(stage === 'ack' ? 1 : 0);
    expect(h.D.copies).not.toHaveBeenCalled();
    expect(h.D.failure).not.toHaveBeenCalled();
    expect(h.D.release).toHaveBeenCalledOnce();
    expect(h.stores.identity.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains a due schedule while busy, then sends it once to the original contact', async () => {
    const h = host(); h.setBusy(true);
    await h.scheduler.run('sched:1');
    expect(h.stores.identity.has('sched:1')).toBe(true);
    expect(h.D.relay).not.toHaveBeenCalled();
    h.setBusy(false); await vi.advanceTimersByTimeAsync(1000);
    expect(h.D.relay).toHaveBeenCalledTimes(1);
    expect(h.D.relay.mock.calls[0][0]).toBe('bob');
    expect(h.D.relay.mock.calls[0][1]).toMatchObject({ from: 'alice', fromPub: 'alice-key', msgId: 'alice:1001', ts: 1001 });
    expect(h.stores.identity.has('sched:1')).toBe(false);
    expect(h.stores.messages.size).toBe(1);
  });

  it('coalesces concurrent callbacks and rereads storage under the cross-tab lock', async () => {
    const h = host(), second = host({ lock: h.D.lock }, h.stores);
    await Promise.all([h.scheduler.run('sched:1'), h.scheduler.run('sched:1'), second.scheduler.run('sched:1')]);
    expect(h.D.relay.mock.calls.length + second.D.relay.mock.calls.length).toBe(1);
    expect(h.stores.messages.size).toBe(1);
  });

  it.each(['false', 'throw'])('retains its cached payload after handoff %s and retries unchanged after reload', async failure => {
    const h = host({ relay: vi.fn(async () => { if (failure === 'throw') throw new Error('network'); return false; }) });
    await h.scheduler.run('sched:1');
    const queued = clone(h.stores.identity.get('sched:1'));
    expect(queued.prepared.payload).toBe('encrypted:scheduled text');
    expect(queued.prepared.meta.disappearAt).toBe(90000);
    h.scheduler.stop();
    const reloaded = host({}, h.stores); await reloaded.scheduler.run('sched:1');
    expect(reloaded.D.encrypt).not.toHaveBeenCalled();
    expect(reloaded.D.timestamp).not.toHaveBeenCalled();
    expect(reloaded.D.relay.mock.calls[0][1]).toEqual(h.D.relay.mock.calls[0][1]);
    expect(h.stores.messages.size).toBe(1);
    expect(h.stores.identity.has('sched:1')).toBe(false);
  });

  it('does not retransmit after a confirmed handoff if deleting the schedule failed', async () => {
    const h = host({ del: vi.fn(async () => { throw new Error('storage unavailable'); }) });
    await h.scheduler.run('sched:1'); h.scheduler.stop();
    expect(h.stores.identity.get('sched:1').prepared.done).toEqual(['bob-key']);
    const reloaded = host({}, h.stores); await reloaded.scheduler.run('sched:1');
    expect(reloaded.D.relay).not.toHaveBeenCalled();
    expect(h.stores.identity.has('sched:1')).toBe(false);
  });

  it('reuses the cached ciphertext if persisting confirmation failed after transmission', async () => {
    const h = host();
    const put = h.D.put;
    h.D.put = vi.fn(async (store, row, key) => {
      if (store === 'identity' && row.prepared?.done.length) return false;
      return put(store, row, key);
    });
    await h.scheduler.run('sched:1'); h.scheduler.stop();
    const reloaded = host({}, h.stores); await reloaded.scheduler.run('sched:1');
    expect(reloaded.D.relay.mock.calls[0][1]).toEqual(h.D.relay.mock.calls[0][1]);
    expect(reloaded.D.encrypt).not.toHaveBeenCalled();
    expect(h.stores.messages.size).toBe(1);
  });

  it.each(['encryption', 'schedule-storage', 'message-storage'])('keeps the schedule and sends nothing on %s failure', async failure => {
    const h = host();
    if (failure === 'encryption') h.D.encrypt.mockResolvedValue(null);
    else {
      const put = h.D.put;
      h.D.put = vi.fn((store, row, key) => store === (failure === 'message-storage' ? 'messages' : 'identity') ? Promise.resolve(false) : put(store, row, key));
    }
    await h.scheduler.run('sched:1');
    expect(h.stores.identity.has('sched:1')).toBe(true);
    expect(h.D.relay).not.toHaveBeenCalled();
    expect(h.D.failure).toHaveBeenCalled();
    expect(h.D.release).toHaveBeenCalled();
  });

  it.each(['sender', 'recipient', 'blocked'])('fails closed for a changed %s', async changed => {
    const h = host();
    if (changed === 'sender') h.stores.identity.get('sched:1').sender = 'another-account';
    if (changed === 'recipient') h.stores.contacts.get('bob').pubB64 = 'replacement-key';
    if (changed === 'blocked') h.D.permit.mockResolvedValue(false);
    await h.scheduler.run('sched:1');
    expect(h.D.relay).not.toHaveBeenCalled(); expect(h.stores.identity.has('sched:1')).toBe(true);
  });

  it('aborts a running operation and its timers on account switch', async () => {
    let resolve;
    const h = host({ encrypt: vi.fn(() => new Promise(r => { resolve = r; })) });
    const flight = h.scheduler.run('sched:1');
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    h.controller.abort(); h.scheduler.stop(); resolve('encrypted'); await flight;
    await vi.advanceTimersByTimeAsync(60000);
    expect(h.D.relay).not.toHaveBeenCalled(); expect(h.stores.identity.has('sched:1')).toBe(true);
  });

  it('does not resurrect a cancelled in-flight schedule', async () => {
    let resolve;
    const h = host({ encrypt: vi.fn(() => new Promise(r => { resolve = r; })) });
    const flight = h.scheduler.run('sched:1');
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    h.scheduler.stop(); h.stores.identity.delete('sched:1'); resolve('encrypted'); await flight;
    expect(h.D.relay).not.toHaveBeenCalled(); expect(h.stores.identity.has('sched:1')).toBe(false);
  });

  it('retains the job honestly if the cross-tab lock is unavailable', async () => {
    const h = host({ lock: () => Promise.reject(new Error('locks unavailable')) });
    await h.scheduler.run('sched:1');
    expect(h.D.failure).toHaveBeenCalled(); expect(h.D.relay).not.toHaveBeenCalled();
    expect(h.stores.identity.has('sched:1')).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });

  it('uses direct delivery only when its persistence ACK confirms it', async () => {
    const send = vi.fn();
    const h = host({ peer: () => ({ connected: true, dc: { readyState: 'open', send } }), ack: () => ({ expect: () => Promise.resolve(true) }) });
    await h.scheduler.run('sched:1');
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ type: 'msg', msgId: 'alice:1001' });
    expect(h.D.relay).not.toHaveBeenCalled(); expect(h.D.status).toHaveBeenCalledWith(expect.anything(), 'delivered');
  });

  it('keeps an unacknowledged or throwing socket send until the relay confirms it', async () => {
    const cancel = vi.fn();
    const h = host({ peer: () => ({ connected: true, dc: { readyState: 'open', send() { throw new Error('closed'); } } }),
      ack: () => ({ expect: () => Promise.resolve(false), cancel }), relay: vi.fn(async () => false) });
    await h.scheduler.run('sched:1');
    expect(cancel).toHaveBeenCalledWith('bob-key', 1001);
    expect(h.stores.identity.has('sched:1')).toBe(true);
    expect(h.D.status).not.toHaveBeenCalled();
  });

  it('persists group encryption and resumes only the remaining member deposits', async () => {
    const h = host({ relay: vi.fn(async id => id === 'bob') });
    h.stores.identity.get('sched:1').contactId = 'group'; delete h.stores.identity.get('sched:1').recipient;
    h.stores.contacts.set('group', { id: 'group', name: 'Group', isGroup: true, members: [bob, { id: 'carol', pubB64: 'carol-key' }] });
    await h.scheduler.run('sched:1'); h.scheduler.stop();
    expect(h.stores.identity.get('sched:1').prepared.done).toEqual(['bob-key']);
    const reloaded = host({}, h.stores); await reloaded.scheduler.run('sched:1');
    expect(reloaded.D.encryptGroup).not.toHaveBeenCalled();
    expect(reloaded.D.relay).toHaveBeenCalledTimes(1); expect(reloaded.D.relay.mock.calls[0][0]).toBe('carol');
    expect(reloaded.D.relay.mock.calls[0][1]).toMatchObject({ groupId: 'group', isGroupSK: true, groupAuthor: 'author-signature' });
  });

  it('does nothing for missing/cancelled jobs and delays future ones', async () => {
    const h = host(); await h.scheduler.run('missing');
    h.stores.identity.get('sched:1').sendAt = 2000; await h.scheduler.run('sched:1');
    expect(h.D.timestamp).not.toHaveBeenCalled(); expect(h.D.relay).not.toHaveBeenCalled();
    h.stores.identity.delete('sched:1'); await vi.advanceTimersByTimeAsync(1000);
    expect(h.D.relay).not.toHaveBeenCalled();
  });

  it('does not send expired prepared data', async () => {
    const h = host({ expired: () => true }); await h.scheduler.run('sched:1');
    expect(h.D.relay).not.toHaveBeenCalled(); expect(h.D.failure).toHaveBeenCalled();
    expect(h.stores.identity.has('sched:1')).toBe(false);
  });

  it('wires both creation and recovery without replacing the active chat or composer', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const command = html.slice(html.indexOf("if (val.startsWith('/schedule '))"), html.indexOf("if (val.startsWith('/search '))"));
    expect(command).toContain('_scheduledMessages().arm(scheduled)');
    expect(command).toContain("dbPut('identity', scheduled, schedId)");
    expect(html).toContain('_scheduledMessages().arm(item)');
    expect(command).not.toContain('activeContact =');
    expect(command).not.toContain("_DOM.get('msg-input').value =");
    expect(html).toContain('_scheduler?.stop()');
    expect(readFileSync(new URL('../sw.js', import.meta.url), 'utf8')).toContain('/src/app/scheduled-send.js');
  });
});
