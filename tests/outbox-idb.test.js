// Outbox persistence contract: queueOutbox entries hold PLAINTEXT until flushed, so
// AGENTS.md's "no localStorage for sensitive data" rule puts them in the per-account
// IndexedDB 'settings' store instead of the old 'brz-outbox-<id>' localStorage key.
// These tests execute the real functions extracted from index.html — a regression back
// to localStorage, or a restore that drops the legacy-key migration, fails here.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function extractOutbox() {
  const start = INDEX.indexOf('function queueOutbox');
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
          put(val, key) { backing[key] = val; },
          get(key) {
            const req = {};
            queueMicrotask(() => { req.result = backing[key]; if (req.onsuccess) req.onsuccess(); });
            return req;
          },
        }),
      };
      queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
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

function build({ db, ls } = {}) {
  const _outbox = new Map();
  const src = extractOutbox();
  const fn = new Function(
    '_outbox', '_currentAccountDb', 'localStorage', '_dbg',
    `${src} return { queueOutbox, _persistOutbox, _restoreOutbox };`
  );
  return fn(_outbox, db ?? null, ls ?? mockLocalStorage(), () => {});
}

describe('outbox persistence — IndexedDB, not localStorage', () => {
  it('persists a complete snapshot to the settings store under "outbox"', () => {
    const backing = {};
    const ls = mockLocalStorage();
    const { queueOutbox } = build({ db: mockDb(backing), ls });
    queueOutbox('peerA', 'secret draft', null);
    queueOutbox('peerB', 'second draft', { kind: 'x' });
    expect(backing.outbox.peerA[0].text).toBe('secret draft');
    expect(backing.outbox.peerB[0].text).toBe('second draft');
    // The plaintext never touches localStorage.
    expect(ls._m).toEqual({});
  });

  it('is a no-op when the account DB is not open', () => {
    const { queueOutbox } = build({ db: null });
    expect(() => queueOutbox('peerA', 'x', null)).not.toThrow();
  });

  it('keeps the original encrypted envelope, timestamp, ID and deadline in its persisted snapshot', () => {
    const backing = {};
    const { queueOutbox } = build({ db: mockDb(backing) });
    const meta = { msgId: 'sender:123', disappearAt: 456 };
    const env = { ts: 123, payload: 'original ciphertext', disappearAt: 456 };
    const item = queueOutbox('peerA', 'wire text', meta, env);
    expect(backing.outbox.peerA).toEqual([{ text: 'wire text', ts: 123, attempts: 0, meta, env }]);
    expect(queueOutbox('peerA', 'replacement', meta, { ...env, ts: 124 })).toBe(item);
    expect(backing.outbox.peerA).toHaveLength(1);
    expect(backing.outbox.peerA[0].env).toEqual(env);
  });

  it('refuses overflow instead of silently dropping the oldest pending entry', () => {
    const backing = {};
    const { queueOutbox } = build({ db: mockDb(backing) });
    for (let i = 1; i <= 50; i++) queueOutbox('peerA', 'message ' + i, { ts: i, msgId: 'sender:' + i });
    expect(queueOutbox('peerA', 'overflow', { ts: 51, msgId: 'sender:51' })).toBeNull();
    expect(backing.outbox.peerA).toHaveLength(50);
    expect(backing.outbox.peerA[0].text).toBe('message 1');
  });

  it('restores queued entries from the settings store', async () => {
    const backing = { outbox: { peerA: [{ text: 'pending', meta: null, ts: 1, attempts: 0 }] } };
    const _outboxProbe = new Map();
    const src = extractOutbox();
    const fn = new Function(
      '_outbox', '_currentAccountDb', 'localStorage', '_dbg',
      `${src} return { _restoreOutbox };`
    );
    const { _restoreOutbox } = fn(_outboxProbe, mockDb(backing), mockLocalStorage(), () => {});
    await _restoreOutbox('acct1');
    expect(_outboxProbe.get('peerA')[0].text).toBe('pending');
  });

  it('migrates only the active account and preserves other accounts until they migrate', async () => {
    const backing = {};
    const legacy = { peerA: [{ text: 'old draft', ts: 2, attempts: 0 }] };
    const other = JSON.stringify({ peerB: [{ text: 'another account draft' }] });
    const ls = mockLocalStorage({ 'brz-outbox-acct1': JSON.stringify(legacy), 'brz-outbox-acct2': other });
    const _outboxProbe = new Map();
    const src = extractOutbox();
    const fn = new Function(
      '_outbox', '_currentAccountDb', 'localStorage', '_dbg',
      `${src} return { _restoreOutbox };`
    );
    const { _restoreOutbox } = fn(_outboxProbe, mockDb(backing), ls, () => {});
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
      const tx = { objectStore: () => ({ put() {} }) };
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
    const src = extractOutbox();
    const fn = new Function(
      '_outbox', '_currentAccountDb', 'localStorage', '_dbg',
      `${src} return { _restoreOutbox };`
    );
    const { _restoreOutbox } = fn(_outboxProbe, mockDb(backing), ls, () => {});
    await _restoreOutbox('acct1');
    expect(_outboxProbe.has('peerNew')).toBe(true);
    expect(_outboxProbe.has('peerOld')).toBe(false);
    expect(ls._m['brz-outbox-acct1']).toBeUndefined();
  });
});

describe('outbox persistence — static contract', () => {
  it('never writes the outbox through localStorage', () => {
    expect(/localStorage\.setItem\([^)]*outbox/i.test(INDEX)).toBe(false);
    expect(/localStorage\.setItem\([^)]*_outboxKey/i.test(INDEX)).toBe(false);
    expect(INDEX).not.toContain('brz-outbox-\' + myId');
  });
});
