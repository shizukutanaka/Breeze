// Multi-account isolation (2026-11-27): per-account data must never
// ride device-global storage keys. The audit found two live leaks —
// composer drafts and the retry queue's emergency localStorage copy
// both used one shared key for every account, so account A's unsent
// draft (same contact) surfaced in account B's composer, and A's
// queued sends could be restored (and retried) under B. Drafts now use
// scoped keys; the relay queue writes only to the account's settings store.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDraftStore } from '../src/app/drafts.js';

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function makeLocalStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

function openDrafts(storage, account = 'A') {
  const drafts = createDraftStore(storage, account, () => {});
  drafts.preload([{ id: 'bob' }, { id: 'carol' }]);
  return drafts;
}

describe('multi-account isolation: drafts', () => {
  it('keeps a submission recoverable across a switch until saved, but prefers a newer draft', () => {
    const ls = makeLocalStorage(), a = openDrafts(ls);
    const pending = { bob: 'submitted' };
    a.save('bob', pending);
    expect(a.texts).toEqual({});
    expect(openDrafts(ls, 'B').texts).toEqual({});
    expect(openDrafts(ls).texts).toEqual(pending);
    a.texts.bob = 'next draft';
    a.save('bob', pending);
    a.save('bob', null, true);
    expect(openDrafts(ls).texts).toEqual({ bob: 'next draft' });
  });

  it('accounts migrate and persist only their own drafts', () => {
    const ls = makeLocalStorage({
      'brz-drafts-A': JSON.stringify({ bob: 'draft from A' }),
      'brz-drafts-B': JSON.stringify({ bob: 'draft from B' }),
    });
    expect(openDrafts(ls).texts.bob).toBe('draft from A');
    expect(ls.store.has('brz-drafts-B')).toBe(true);
    const b = openDrafts(ls, 'B');
    expect(b.texts.bob).toBe('draft from B');
    b.texts.bob = 'B edited';
    b.save('bob');
    expect(openDrafts(ls, 'B').texts.bob).toBe('B edited');
    expect(openDrafts(ls).texts.bob).toBe('draft from A');
  });

  it('the legacy shared key is claimed once by the first account and removed', () => {
    const ls = makeLocalStorage({ 'brz-drafts': JSON.stringify({ bob: 'legacy draft' }) });
    expect(openDrafts(ls).texts.bob).toBe('legacy draft');
    expect(ls.store.has('brz-drafts')).toBe(false);
    expect(openDrafts(ls, 'B').texts).toEqual({});
    expect(INDEX).not.toContain("localStorage.setItem('brz-drafts',");
  });

  it('retains old drafts when migration runs out of space and respects subsequent clearing', () => {
    const ls = makeLocalStorage({ 'brz-drafts-A': JSON.stringify({ bob: 'first', carol: 'second' }) });
    const set = ls.setItem;
    ls.setItem = () => { throw new Error('quota'); };
    const tab = openDrafts(ls);
    expect(tab.texts).toEqual({ bob: 'first', carol: 'second' });
    expect(ls.store.has('brz-drafts-A')).toBe(true);
    ls.setItem = set;
    delete tab.texts.bob;
    tab.save('bob');
    expect(openDrafts(ls).texts).toEqual({ carol: 'second' });
    expect(ls.store.has('brz-drafts-A')).toBe(false);
  });

  it('does not restore a sent draft from an unchanged tab, or erase a different chat', () => {
    const ls = makeLocalStorage({ 'brz-drafts-A': JSON.stringify({ bob: 'to send' }) });
    const first = openDrafts(ls), second = openDrafts(ls);
    delete first.texts.bob;
    first.save('bob', null, true);
    second.save('bob');
    second.texts.carol = 'elsewhere';
    second.save('carol');
    expect(openDrafts(ls).texts).toEqual({ carol: 'elsewhere' });
    first.load('carol');
    expect(first.texts.carol).toBe('elsewhere');
  });

  it('does not let late send cleanup delete another tab’s newer draft', () => {
    const ls = makeLocalStorage({ 'brz-drafts-A': JSON.stringify({ bob: 'to send' }) });
    const first = openDrafts(ls), second = openDrafts(ls);
    second.texts.bob = 'newer';
    second.save('bob');
    delete first.texts.bob;
    first.save('bob', null, true);
    first.save('bob');
    expect(openDrafts(ls).texts.bob).toBe('newer');
  });
});

describe('multi-account isolation: retry queue emergency copy', () => {
  it('does not write queued messages to localStorage or clear migration data on unload', () => {
    expect(INDEX).not.toContain("localStorage.setItem('brz-retry-queue");
    const unload = INDEX.slice(INDEX.indexOf("window.addEventListener('beforeunload'"), INDEX.indexOf('// v3.1: Pause polling'));
    expect(unload).not.toContain('brz-retry-queue');
  });

  it('the restore reads scoped first, then the legacy key, and clears both', () => {
    const loadAt = INDEX.indexOf('async function _loadRetryQueue()');
    expect(loadAt).toBeGreaterThan(-1);
    const block = INDEX.slice(loadAt, loadAt + 1600);
    expect(block).toContain("typeof getActiveAccountId === 'function' ? getActiveAccountId() : '0'");
    expect(block).toContain("localStorage.getItem('brz-retry-queue-' + _rqAcct)");
    expect(block).toContain("localStorage.getItem('brz-retry-queue')");
    expect(block).toContain("localStorage.removeItem('brz-retry-queue')");
    expect(block).toContain("localStorage.removeItem('brz-retry-queue-' + _rqAcct)");
    const scopedAt = block.indexOf("getItem('brz-retry-queue-'");
    const legacyAt = block.indexOf("getItem('brz-retry-queue')");
    expect(scopedAt).toBeLessThan(legacyAt);
  });
});
