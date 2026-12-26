import { describe, expect, it, vi } from 'vitest';
import { createRelayRetryStore } from '../src/app/relay-retry.js';

const record = { msgId: 'alice:11', contactId: 'trip', failed: true, groupPending: ['bob', 'cara'] };
const copy = (to, changes = {}) => ({
  to, payload: { isGroupSK: true, groupId: 'trip', from: 'alice', ts: 11, payload: 'old', ...changes },
  attempts: 0,
});

function fixture(entries) {
  const data = { pending: entries, failed: [] };
  const read = vi.fn(async () => structuredClone(data.pending));
  const locks = new Map();
  function lock(name, run) {
    const next = (locks.get(name) || Promise.resolve()).then(run);
    locks.set(name, next.catch(() => {}));
    return next;
  }
  function tab(withLocks = true, active = () => true, notify) {
    const queue = [];
    const retry = createRelayRetryStore({
      queue, active, notify, log: vi.fn(), lock: withLocks ? lock : (_, run) => run(),
      read,
      write: async rows => { data.pending = structuredClone(rows); return true; },
      readFailed: async () => structuredClone(data.failed),
      writeFailed: async rows => { data.failed = structuredClone(rows); return true; },
    });
    retry.restore(structuredClone(data.pending));
    return { queue, ...retry };
  }
  return { data, tab, read };
}

describe('live tab handoff', () => {
  it('reads once per tab for a burst of 50 group recipients and deposits each copy once', async () => {
    const { data, tab, read } = fixture([]);
    const tabs = Array.from({ length: 4 }, () => tab());
    const entries = Array.from({ length: 50 }, (_, i) => copy('member-' + i));
    data.pending = entries;
    const schedule = vi.fn();
    await Promise.all(tabs.flatMap(t => entries.map(() => t.adoptPending(schedule))));
    expect(read).toHaveBeenCalledTimes(tabs.length);
    expect(schedule).toHaveBeenCalledTimes(tabs.length);
    const deposit = vi.fn(async () => true);
    for (let i = 0; i < entries.length; i++) {
      await Promise.all(tabs.map(t => t.attempt(t.queue[0], deposit)));
    }
    expect(deposit.mock.calls.map(([item]) => item)).toEqual(entries);
    expect(data.pending).toEqual([]);
  });

  it('takes another snapshot for notifications that arrive after a read started', async () => {
    const { data, tab, read } = fixture([]);
    const other = tab(), schedule = vi.fn();
    let next;
    read.mockImplementationOnce(async () => {
      data.pending = [copy('bob'), copy('cara')];
      next = other.adoptPending(schedule);
      return [copy('bob')];
    });
    await other.adoptPending(schedule);
    await next;
    expect(other.queue).toEqual(data.pending);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('announces durable additions, not failed saves or attempt updates', async () => {
    const { data, tab } = fixture([]);
    const notify = vi.fn(() => structuredClone(data.pending));
    const sender = tab(true, undefined, notify);
    sender.queue.push(copy('bob'));
    data.pending = null;
    expect(await sender.save()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    data.pending = [];
    expect(await sender.save()).toBe(true);
    expect(notify).toHaveReturnedWith([copy('bob')]);
    await sender.attempt(sender.queue[0], async item => { item.attempts++; return false; });
    await sender.attempt(sender.queue[0], async () => true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('adopts once and rechecks under the send lock before depositing', async () => {
    const { data, tab } = fixture([]);
    const first = tab(), second = tab(), schedule = vi.fn();
    await first.transfer([copy('bob')]);
    await Promise.all([second.adoptPending(schedule), second.adoptPending(schedule)]);
    expect(schedule).toHaveBeenCalled();
    expect(second.queue).toEqual([copy('bob')]);
    const deposit = vi.fn(async () => true);
    await Promise.all([first.attempt(first.queue[0], deposit), second.attempt(second.queue[0], deposit)]);
    expect(deposit).toHaveBeenCalledTimes(1);
    expect(data.pending).toEqual([]);
  });

  it('does not revive a local cancellation or lose an unsaved addition', async () => {
    const { data, tab } = fixture([copy('bob')]);
    const other = tab();
    other.cancelRecipient('bob', false);
    other.queue.push(copy('cara'));
    data.pending.push(copy('dan'));
    await other.adoptPending(vi.fn());
    expect(other.queue).toEqual([copy('cara'), copy('dan')]);
    await other.save();
    expect(data.pending).toEqual([copy('dan'), copy('cara')]);
  });

  it('drops an in-flight read when the vault locks or account changes', async () => {
    const queue = [], schedule = vi.fn();
    let active = true;
    const retry = createRelayRetryStore({
      queue, active: () => active, lock: (_, run) => run(), log: vi.fn(),
      read: async () => { active = false; return [copy('bob')]; },
    });
    await retry.adoptPending(schedule);
    expect(queue).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
  });
});

describe('clearing history', () => {
  it('removes only copies of cleared messages from live, persisted and failed queues', async () => {
    const direct = (to, changes) => copy(to, { isGroupSK: false, groupId: undefined, ...changes });
    const edit = { ...direct('mine', { selfSync: true, isSignal: true, ts: 13 }),
      edit: { msgId: 'alice:11', contactId: 'bob', editId: 'revision' } };
    const removed = [direct('bob'), { ...direct('device'), recipientId: 'bob' },
      direct('mine', { selfSync: true, sfFor: 'bob' }), edit];
    const kept = [copy('bob'), direct('cara'), direct('bob', { ts: 12 }),
      direct('bob', { isSignal: true, payload: 'delete' }), direct('bob', { isProfile: true, payload: 'profile' })];
    const { data, tab } = fixture([...removed, ...kept]);
    const first = tab(), second = tab();
    data.failed = [...removed, ...kept];
    const ids = new Set(['alice:11']);
    const current = first.guard('bob');
    await first.cancelHistory('bob', ids, true);
    second.cancelHistory('bob', ids, false);
    expect(current()).toBe(false);
    expect(first.guard('bob')()).toBe(true);
    for (const queue of [data.failed, data.pending, first.queue, second.queue]) expect(queue).toEqual(kept);
  });

  it('drops group copies without dropping direct messages to members', async () => {
    const direct = copy('bob', { groupId: undefined, isGroupSK: false });
    const { data, tab } = fixture([copy('bob'), copy('cara'), direct]);
    await tab().cancelHistory('trip', new Set(['alice:11']), true);
    expect(data.pending).toEqual([direct]);
  });
});

describe('blocking a recipient', () => {
  it('removes only the deleted chat from pending self-sync copies', async () => {
    const own = id => copy('mine', { selfSync: true, sfFor: id, payload: 'copy-' + id, groupId: undefined, isGroupSK: false });
    const { data, tab } = fixture([own('bob'), own('cara')]);
    const a = tab();
    await a.cancelRecipient('bob', true, true);
    expect(a.queue).toEqual([own('cara')]);
    expect(data.pending).toEqual([own('cara')]);
  });
  it('removes a deleted group across member mailboxes, not other sends to those members', async () => {
    const keep = [copy('bob', { groupId: 'other' }), copy('cara', { groupId: undefined, isGroupSK: false })];
    const { data, tab } = fixture([copy('bob'), copy('cara'), ...keep]);
    data.failed = structuredClone(data.pending);
    const a = tab();
    await a.cancelRecipient('trip');
    expect(a.queue).toEqual(keep);
    expect(data.pending).toEqual(keep);
    expect(data.failed).toEqual(keep);
  });
  it('drops pending and failed copies across tabs, preserving other recipients and self-sync', async () => {
    const linked = { ...copy('device'), recipientId: 'bob' };
    const own = { ...copy('mine', { selfSync: true }), edit: { contactId: 'bob' } };
    const others = [copy('cara'), own];
    const { data, tab } = fixture([copy('bob'), linked, ...others]);
    const a = tab(), b = tab();
    data.pending.push({ ...copy('older-device', { groupId: undefined, isGroupSK: false }), edit: { contactId: 'bob' } });
    data.failed = structuredClone(data.pending);
    const current = a.guard('bob'), other = a.guard('cara');
    await a.cancelRecipient('bob');
    expect(current()).toBe(false);
    expect(other()).toBe(true);
    expect(a.guard('bob')()).toBe(true);
    expect(a.queue).toEqual(others);
    expect(data.failed).toEqual(others);
    expect(data.pending).toEqual(others);
    const deposit = vi.fn();
    await b.attempt(b.queue[0], deposit);
    await b.attempt(b.queue[0], deposit);
    expect(deposit).not.toHaveBeenCalled();
    expect(b.queue).toEqual(others);
  });
});

describe('group text: manual retry vs queued relay copies', () => {
  it('clears only confirmed targets for that group and logical message, including dead letters', async () => {
    const others = [copy('cara'), copy('bob', { ts: 12 }), copy('bob', { from: 'someone' }),
      copy('bob', { groupId: 'work' }), copy('bob', { selfSync: true }), copy('bob', { isGroupSK: false })];
    const { data, tab } = fixture([copy('bob'), ...others]);
    data.failed = [copy('bob', { payload: 'earlier' }), copy('cara')];
    const a = tab();
    await a.retryGroupText(record, async () => record, async () => ['bob']);
    expect(a.queue).toEqual(others);
    expect(data.pending).toEqual(others);
    expect(data.failed).toEqual([copy('cara')]);
  });

  it.each([true, false])('manual confirmation cancels an overlapping automatic attempt (Web Locks: %s)', async withLocks => {
    const { data, tab } = fixture([]);
    const manual = tab(withLocks);
    data.pending = [copy('bob')];
    const auto = withLocks ? tab() : manual;
    if (!withLocks) auto.restore(structuredClone(data.pending));
    const started = Promise.withResolvers(), ack = Promise.withResolvers();
    const send = vi.fn(() => { started.resolve(); return ack.promise; });
    const deposit = vi.fn(async () => true);
    const first = manual.retryGroupText(record, async () => record, send);
    await started.promise;
    const second = auto.attempt(auto.queue[0], deposit);
    ack.resolve(['bob']);
    await Promise.all([first, second]);
    expect(send).toHaveBeenCalledOnce();
    expect(deposit).not.toHaveBeenCalled();
    expect(auto.queue).toEqual([]);
    expect(data.pending).toEqual([]);
  });

  it('re-reads pending members after an automatic attempt in another tab', async () => {
    const { tab } = fixture([copy('bob'), copy('cara')]);
    const a = tab(), b = tab();
    const started = Promise.withResolvers(), ack = Promise.withResolvers();
    let current = record;
    const automatic = a.attempt(a.queue[0], async () => {
      started.resolve();
      await ack.promise;
      current = { ...record, groupPending: ['cara'] };
      return true;
    });
    await started.promise;
    const send = vi.fn(async message => message.groupPending);
    const manual = b.retryGroupText(record, async () => current, send);
    ack.resolve();
    await Promise.all([automatic, manual]);
    expect(send).toHaveBeenCalledWith(current);
    const stale = vi.fn();
    await b.retryGroupText(record, async () => ({ ...record, failed: false }), stale);
    expect(stale).not.toHaveBeenCalled();
  });

  it('does not discard queued copies when the account changes during a send', async () => {
    const { data, tab } = fixture([copy('bob')]);
    let active = true;
    const a = tab(true, () => active);
    await a.retryGroupText(record, async () => record, async () => { active = false; return ['bob']; });
    expect(data.pending).toEqual([copy('bob')]);
    expect(a.queue).toEqual(data.pending);
  });

  it('coalesces rapid clicks and leaves the queue intact if the manual attempt fails', async () => {
    const { data, tab } = fixture([copy('bob')]);
    const a = tab();
    const send = vi.fn(async () => undefined);
    const click = () => a.retryGroupText(record, async () => record, send);
    await Promise.all([click(), click()]);
    expect(send).toHaveBeenCalledOnce();
    expect(a.queue).toEqual([copy('bob')]);
    expect(data.pending).toEqual(a.queue);
    await a.attempt(a.queue[0], async () => true);
    expect(data.pending).toEqual([]);
  });
});
