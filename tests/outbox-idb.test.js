// Outbox persistence contract: queueOutbox entries hold PLAINTEXT until flushed, so
// AGENTS.md's "no localStorage for sensitive data" rule puts them in the per-account
// IndexedDB 'settings' store instead of the old 'brz-outbox-<id>' localStorage key.
// These tests execute the real functions extracted from index.html — a regression back
// to localStorage, or a restore that drops the legacy-key migration, fails here.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as outbox from '../src/app/outbox.js';

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function extractOutbox() {
  const start = INDEX.indexOf('async function queueOutbox');
  const end = INDEX.indexOf('function dcSend');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return INDEX.slice(start, end);
}

// Minimal IndexedDB stand-in for the 'settings' store: one backing object, request
// objects resolve on the next microtask like real IDB.
function mockDb(backing = {}) {
  return {
    _backing: backing,
    objectStoreNames: { contains: s => s === 'settings' },
    transaction() {
      const tx = {
        objectStore: () => ({
          put(val, key) { backing[key] = structuredClone(val); },
          get(key) {
            const req = {};
            queueMicrotask(() => {
              req.result = structuredClone(backing[key]);
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return req;
          },
        }),
      };
      return tx;
    },
  };
}

function mockLocalStorage(seed = {}) {
  const m = { ...seed };
  return {
    _m: m,
    getItem: k => (k in m ? m[k] : null),
    setItem: (k, v) => { m[k] = String(v); },
    removeItem: k => { delete m[k]; },
    get length() { return Object.keys(m).length; },
    key: i => Object.keys(m)[i] ?? null,
  };
}

function build({ db, ls, queue = new Map() } = {}) {
  const src = extractOutbox();
  const fn = new Function(
    '_outbox', '_currentAccountDb', 'localStorage', '_dbg', 'globalThis',
    `${src} return { queueOutbox, _persistOutbox, _restoreOutbox };`
  );
  return fn(queue, db ?? null, ls ?? mockLocalStorage(), () => {}, { __breezeOutbox: outbox });
}

describe('initial text insert', () => {
  function pendingInsert() {
    const request = {}, controller = new AbortController();
    const tx = { objectStore: () => ({ add: () => request }), abort: () => tx.onabort() };
    let cleanups = 0;
    const done = outbox.insertMessage({ transaction: () => tx }, { msgId: 'me:1' },
      controller.signal, async () => { cleanups++; }, () => {});
    return { tx, request, controller, done, cleanups: () => cleanups };
  }

  it('does not treat a successful request as a save if commit runs out of space', async () => {
    const { tx, request, done, cleanups } = pendingInsert();
    request.onsuccess?.();
    tx.error = new DOMException('full', 'QuotaExceededError');
    tx.abort();
    expect(await done).toBe(false);
    expect(cleanups()).toBe(1);
  });

  it('does not retry a duplicate if the send is canceled before the abort event', async () => {
    const { request, controller, done, cleanups } = pendingInsert();
    request.error = new DOMException('taken', 'ConstraintError');
    request.onerror();
    controller.abort();
    expect(await done).toBe(false);
    expect(cleanups()).toBe(0);
  });
});

describe('outbox persistence — IndexedDB, not localStorage', () => {
  it('persists a complete snapshot to the settings store under "outbox"', async () => {
    const backing = {};
    const ls = mockLocalStorage();
    const { queueOutbox } = build({ db: mockDb(backing), ls });
    await Promise.all([queueOutbox('peerA', 'secret draft', null), queueOutbox('peerB', 'second draft', { kind: 'x' })]);
    expect(backing.outbox.peerA[0].text).toBe('secret draft');
    expect(backing.outbox.peerB[0].text).toBe('second draft');
    // The plaintext never touches localStorage.
    expect(ls._m).toEqual({});
  });

  it('is a no-op when the account DB is not open', async () => {
    const { queueOutbox } = build({ db: null });
    await expect(queueOutbox('peerA', 'x', null)).resolves.toMatchObject({ text: 'x' });
  });

  it('keeps the original encrypted envelope, timestamp, ID and deadline in its persisted snapshot', async () => {
    const backing = {};
    const { queueOutbox } = build({ db: mockDb(backing) });
    const meta = { msgId: 'sender:123', disappearAt: 456 };
    const env = { ts: 123, payload: 'original ciphertext', disappearAt: 456 };
    const item = await queueOutbox('peerA', 'wire text', meta, env);
    expect(backing.outbox.peerA).toEqual([{ text: 'wire text', ts: 123, attempts: 0, meta, env }]);
    expect(await queueOutbox('peerA', 'replacement', meta, { ...env, ts: 124 })).toBe(item);
    expect(backing.outbox.peerA).toHaveLength(1);
    expect(backing.outbox.peerA[0].env).toEqual(env);
  });

  it('refuses overflow instead of silently dropping the oldest pending entry', async () => {
    const backing = {};
    const { queueOutbox } = build({ db: mockDb(backing) });
    for (let i = 1; i <= 50; i++) await queueOutbox('peerA', 'message ' + i, { ts: i, msgId: 'sender:' + i });
    expect(await queueOutbox('peerA', 'overflow', { ts: 51, msgId: 'sender:51' })).toBeNull();
    expect(backing.outbox.peerA).toHaveLength(50);
    expect(backing.outbox.peerA[0].text).toBe('message 1');
  });

  it('restores queued entries from the settings store', async () => {
    const backing = { outbox: { peerA: [{ text: 'pending', meta: null, ts: 1, attempts: 0 }] } };
    const _outboxProbe = new Map();
    const { _restoreOutbox } = build({ db: mockDb(backing), queue: _outboxProbe });
    await _restoreOutbox('acct1');
    expect(_outboxProbe.get('peerA')[0].text).toBe('pending');
  });

  it('migrates only the active account and preserves other accounts until they migrate', async () => {
    const backing = {};
    const legacy = { peerA: [{ text: 'old draft', ts: 2, attempts: 0 }] };
    const other = JSON.stringify({ peerB: [{ text: 'another account draft' }] });
    const ls = mockLocalStorage({ 'brz-outbox-acct1': JSON.stringify(legacy), 'brz-outbox-acct2': other });
    const _outboxProbe = new Map();
    const { _restoreOutbox } = build({ db: mockDb(backing), ls, queue: _outboxProbe });
    await _restoreOutbox('acct1');
    expect(_outboxProbe.get('peerA')[0].text).toBe('old draft');
    expect(backing.outbox).toEqual(legacy); // adopted into IDB
    expect(ls._m['brz-outbox-acct1']).toBeUndefined();
    expect(ls._m['brz-outbox-acct2']).toBe(other);
  });

  it('keeps legacy drafts if the migration transaction aborts', async () => {
    const legacy = JSON.stringify({ peerA: [{ text: 'recoverable draft' }] });
    const ls = mockLocalStorage({ 'brz-outbox-acct1': legacy });
    const db = mockDb();
    const readTransaction = db.transaction;
    db.transaction = (store, mode) => {
      if (mode !== 'readwrite') return readTransaction();
      const tx = { objectStore: () => ({ get: () => ({}), put() {} }) };
      queueMicrotask(() => { if (tx.onabort) tx.onabort(); });
      return tx;
    };
    const { _restoreOutbox } = build({ db, ls });
    await _restoreOutbox('acct1');
    expect(ls._m['brz-outbox-acct1']).toBe(legacy);
  });

  it('keeps legacy drafts when the account DB is unavailable', async () => {
    const legacy = JSON.stringify({ peerA: [{ text: 'recoverable draft' }] });
    const ls = mockLocalStorage({ 'brz-outbox-acct1': legacy });
    const { _restoreOutbox } = build({ db: null, ls });
    await _restoreOutbox('acct1');
    expect(ls._m['brz-outbox-acct1']).toBe(legacy);
  });

  it('does not overwrite a saved outbox with legacy data after a failed IDB read', async () => {
    const legacy = JSON.stringify({ peerA: [{ text: 'stale draft' }] });
    const ls = mockLocalStorage({ 'brz-outbox-acct1': legacy });
    const backing = { outbox: { peerB: [{ text: 'new draft' }] } };
    const db = mockDb(backing);
    const writeTransaction = db.transaction;
    db.transaction = (store, mode) => {
      if (mode === 'readwrite') return writeTransaction();
      return { objectStore: () => ({ get() {
        const req = {};
        queueMicrotask(() => { if (req.onerror) req.onerror(); });
        return req;
      } }) };
    };
    const { _restoreOutbox } = build({ db, ls });
    await _restoreOutbox('acct1');
    expect(backing.outbox).toEqual({ peerB: [{ text: 'new draft' }] });
    expect(ls._m['brz-outbox-acct1']).toBe(legacy);
  });

  it('prefers the IDB record over a stale legacy key (no merge)', async () => {
    const backing = { outbox: { peerNew: [{ text: 'fresh', ts: 9, attempts: 0 }] } };
    const ls = mockLocalStorage({ 'brz-outbox-acct1': JSON.stringify({ peerOld: [{ text: 'stale' }] }) });
    const _outboxProbe = new Map();
    const { _restoreOutbox } = build({ db: mockDb(backing), ls, queue: _outboxProbe });
    await _restoreOutbox('acct1');
    expect(_outboxProbe.has('peerNew')).toBe(true);
    expect(_outboxProbe.has('peerOld')).toBe(false);
    expect(ls._m['brz-outbox-acct1']).toBeUndefined();
  });
});

describe('outbox persistence across tabs', () => {
  const entry = (ts, text) => ({ ts, text, meta: { msgId: 'acct:' + ts }, attempts: 0 });
  async function open(backing) {
    const queue = new Map();
    const db = mockDb(backing);
    const tab = build({ db, queue });
    await tab._restoreOutbox('acct');
    return { ...tab, queue, db };
  }

  it('takes over unseen sends without replacing local work or reviving a completed send', async () => {
    const first = entry(1, 'from another tab'), second = entry(2, 'local'), third = entry(3, 'done');
    const backing = { outbox: { bob: [second, third] } };
    const { db, queue, _persistOutbox } = await open(backing);
    const local = queue.get('bob')[0];
    local.attempts++;
    queue.get('bob').pop();
    backing.outbox.bob.unshift(first);
    const read = async () => structuredClone(backing.outbox);
    await outbox.adoptPending(db, queue, read, () => true);
    await outbox.adoptPending(db, queue, read, () => true);
    expect(queue.get('bob')).toEqual([first, local]);
    expect(queue.get('bob')[1]).toBe(local);
    backing.outbox.bob.shift();
    await _persistOutbox();
    expect(backing.outbox.bob).toEqual([local]);
    expect(queue.get('bob')).toEqual([local]);
  });

  it('adopts rearmed failures and the last addition in a burst without replacing local edits', async () => {
    const failed = Array.from({ length: 50 }, (_, i) => ({ ...entry(i + 1, 'failed'), attempts: 5, failed: true }));
    const backing = { outbox: { bob: failed } };
    const tabs = await Promise.all(Array.from({ length: 4 }, () => open(backing)));
    const edit = { ...failed[1], text: 'local edit' };
    tabs[0].queue.get('bob')[1] = edit;
    let reads = 0;
    const read = async () => { reads++; return structuredClone(backing.outbox); };
    const pending = [];
    for (const item of failed) {
      Object.assign(item, { failed: false, attempts: 0, nextAt: 0 });
      for (const tab of tabs) pending.push(outbox.adoptPending(tab.db, tab.queue, read, () => true));
    }
    await Promise.all(pending);
    expect(reads).toBeLessThanOrEqual(8);
    for (const tab of tabs) {
      const local = tab.queue.get('bob');
      expect(local).toHaveLength(50);
      expect(local.at(-1)).toEqual(failed.at(-1));
      if (tab === tabs[0]) expect(local[1]).toBe(edit);
      else expect(local).toEqual(failed);
    }
    await tabs[1]._persistOutbox();
    expect(backing.outbox.bob).toEqual(failed);
  });

  it('ignores an adoption read after account switch or vault lock', async () => {
    const { db, queue } = await open({});
    let active = true;
    const pending = outbox.adoptPending(db, queue, async () => ({ bob: [entry(1, 'private')] }), () => active);
    active = false;
    await pending;
    expect(queue.size).toBe(0);
  });

  it('rereads on a concurrent local save so adopted sends are tracked on completion', async () => {
    const backing = {};
    const { db, queue, _persistOutbox } = await open(backing);
    backing.outbox = { bob: [entry(1, 'new')] };
    let reads = 0;
    const pending = outbox.adoptPending(db, queue, async () => {
      reads++;
      return structuredClone(backing.outbox);
    }, () => true);
    await Promise.all([pending, _persistOutbox()]);
    expect(reads).toBe(2);
    expect(queue.get('bob')).toEqual(backing.outbox.bob);
    queue.clear();
    await _persistOutbox();
    expect(backing.outbox).toEqual({});
  });

  it('merges new sends to the same and different peers while removing only observed entries', async () => {
    const first = entry(1, 'first'), second = entry(2, 'second'), other = entry(2, 'other');
    const backing = { outbox: { bob: [first] } };
    const a = await open(backing), b = await open(backing);
    a.queue.get('bob').push(second);
    a.queue.set('cara', [other]);
    b.queue.delete('bob');
    await Promise.all([a._persistOutbox(), b._persistOutbox()]);
    expect(backing.outbox).toEqual({ bob: [second], cara: [other] });
    await Promise.all([a._persistOutbox(), a._persistOutbox()]);
    expect(a.queue.get('bob')).toEqual([second]);
    expect(backing.outbox).toEqual({ bob: [second], cara: [other] });
  });

  it('inherits only live deadlines from the same peer even if the tab missed the broadcast', async () => {
    const backing = {};
    const tab = await open(backing);
    const wait = { url: 'https://relay.test', notBefore: Date.now() + 60000 };
    backing.outbox = { bob: [{ ...entry(1, 'other tab'), relayWait: [wait, { url: 'old', notBefore: 1 }] }] };
    const next = await tab.queueOutbox('bob', 'pending', { ts: 2 });
    const unrelated = await tab.queueOutbox('cara', 'ready', { ts: 3 });
    expect(next.relayWait).toEqual([wait]);
    expect(unrelated.relayWait).toBeUndefined();
    expect(backing.outbox.bob[1].relayWait).toEqual([wait]);
  });

  it('shares a late 429 with already queued sends in tabs unknown to the sender', async () => {
    const backing = {};
    const tabs = await Promise.all(Array.from({ length: 4 }, () => open(backing)));
    const items = await Promise.all(tabs.map((tab, i) => tab.queueOutbox('bob', 'pending', { ts: i + 1 })));
    const wait = { url: 'https://relay.test', notBefore: Date.now() + 60000 };
    items[0].relayWait = [wait];
    await tabs[0]._persistOutbox();
    expect(backing.outbox.bob.map(item => item.relayWait)).toEqual(Array(4).fill([wait]));
    await Promise.all(tabs.slice(1).map(tab => tab._persistOutbox()));
    for (const tab of tabs) expect(tab.queue.get('bob')[0].relayWait).toEqual([wait]);
  });

  it('reserves the last slot once when both tabs see room', async () => {
    const earlier = Array.from({ length: 49 }, (_, i) => entry(i + 1, 'pending'));
    const backing = { outbox: { bob: [...earlier] } };
    const a = await open(backing), b = await open(backing);
    const [accepted, rejected] = await Promise.all([
      a.queueOutbox('bob', 'accepted', { ts: 50 }), b.queueOutbox('bob', 'overflow', { ts: 51 }),
    ]);
    expect(accepted.text).toBe('accepted');
    expect(rejected).toBeNull();
    expect(b.queue.get('bob')).toEqual(earlier);
    expect(backing.outbox.bob).toEqual([...earlier, accepted]);
  });

  it('invalidates a stale in-flight retry without reverting a newer edit, even with overlapping saves', async () => {
    const first = entry(1, 'original');
    const backing = { outbox: { bob: [first] } };
    const a = await open(backing), b = await open(backing);
    const stale = b.queue.get('bob')[0];
    a.queue.get('bob')[0] = entry(1, 'edited');
    await a._persistOutbox();
    stale.attempts++;
    const save = b._persistOutbox();
    stale.wire = { payload: 'obsolete' };
    await Promise.all([save, b._persistOutbox()]);
    expect(b.queue.get('bob')).not.toContain(stale);
    expect(b.queue.get('bob')).toEqual([entry(1, 'edited')]);
    expect(backing.outbox.bob).toEqual([entry(1, 'edited')]);
  });

  it('retries an aborted removal against the newest stored queue', async () => {
    const backing = { outbox: { bob: [entry(1, 'done')] } };
    const db = mockDb(backing), queue = new Map();
    const tab = build({ db, queue });
    await tab._restoreOutbox('acct');
    const original = db.transaction;
    db.transaction = () => {
      const tx = { objectStore: () => ({ get: () => ({}) }) };
      queueMicrotask(() => tx.onabort());
      return tx;
    };
    queue.clear();
    expect(await tab._persistOutbox()).toBe(false);
    backing.outbox.bob.push(entry(2, 'new'));
    db.transaction = original;
    expect(await tab._persistOutbox()).toBe(true);
    expect(backing.outbox.bob).toEqual([entry(2, 'new')]);
  });
});

describe('outbox persistence — static contract', () => {
  it('never writes the outbox through localStorage', () => {
    expect(/localStorage\.setItem\([^)]*outbox/i.test(INDEX)).toBe(false);
    expect(/localStorage\.setItem\([^)]*_outboxKey/i.test(INDEX)).toBe(false);
    expect(INDEX).not.toContain('brz-outbox-\' + myId');
  });
});
