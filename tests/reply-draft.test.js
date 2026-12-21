// Reply-target drafts: a conversation switch used to restore the typed
// draft text but silently drop the reply linkage (_clearReply on switch),
// so the resumed message went out without its quote. The reply target now
// persists per conversation next to the draft text (account-scoped, like
// _drafts) and is restored through the same provenance validation as a
// fresh selection (_setReply), never trusted from storage directly.
import { afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createDraftStore, watchDraft } from '../src/app/drafts.js';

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

describe('active composer autosave', () => {
  afterEach(() => vi.useRealTimers());
  function composer() {
    vi.useFakeTimers();
    const ac = new AbortController(), doc = new EventTarget(), input = new EventTarget();
    doc.defaultView = new EventTarget();
    input.ownerDocument = doc;
    const saved = [];
    let id = 'bob';
    const cancel = watchDraft({ input, signal: ac.signal, delay: 300, currentId: () => id,
      save: () => saved.push([id, input.value]) });
    return { ac, doc, input, saved, cancel, switchTo: next => { id = next; },
      type: value => { input.value = value; input.dispatchEvent(new Event('input')); } };
  }

  it('coalesces keystrokes, flushes once when hidden, and clears immediately', () => {
    const { type, doc, saved } = composer();
    type('first'); vi.advanceTimersByTime(250);
    type('second'); vi.advanceTimersByTime(250);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(50);
    type('third');
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    doc.defaultView.dispatchEvent(new Event('pagehide'));
    doc.hidden = false;
    type('');
    vi.runAllTimers();
    expect(saved).toEqual([['bob', 'second'], ['bob', 'third'], ['bob', '']]);
  });

  it('never hands delayed text to another chat or a new account', () => {
    const { type, switchTo, saved, ac, doc } = composer();
    type('only bob');
    switchTo('carol');
    vi.runAllTimers();
    type('only carol');
    ac.abort();
    doc.defaultView.dispatchEvent(new Event('pagehide'));
    type('other account');
    vi.runAllTimers();
    expect(saved).toEqual([]);
  });

  it('skips commands and never writes a captured copy after send or deletion', () => {
    const { type, input, doc, saved, cancel } = composer();
    type('replaced'); type('   /lock reset');
    doc.defaultView.dispatchEvent(new Event('pagehide'));
    type('discarded'); cancel();
    vi.runAllTimers();
    expect(saved).toEqual([]);
    type('submitted');
    input.value = '';
    doc.defaultView.dispatchEvent(new Event('pagehide'));
    expect(saved).toEqual([['bob', '']]);
  });
});

describe('reply drafts: storage', () => {
  it('migrates only reply IDs, with their text drafts, and keeps accounts isolated', () => {
    const ls = makeLocalStorage({
      'brz-drafts-A': JSON.stringify({ bob: 'unsent' }),
      'brz-reply-drafts-A': JSON.stringify({ bob: { msgId: 'bob:1', text: 'private excerpt' } }),
    });
    const first = createDraftStore(ls, 'A', () => {});
    first.load('bob');
    expect(first.texts.bob).toBe('unsent');
    expect(first.replies.bob).toEqual({ msgId: 'bob:1' });
    expect(ls.store.size).toBe(1);
    expect([...ls.store.values()][0]).not.toContain('private excerpt');
    const other = createDraftStore(ls, 'B', () => {});
    other.load('bob');
    expect(other.replies).toEqual({});
    other.replies.bob = { msgId: 'bob:2' };
    other.save('bob');
    first.load('bob');
    expect(first.replies.bob).toEqual({ msgId: 'bob:1' });
  });

  it('stores text and target together per chat even across stale tab snapshots', () => {
    const ls = makeLocalStorage();
    const tabs = ['bob', 'carol'].map(() => createDraftStore(ls, 'A', () => {}));
    tabs.forEach(tab => tab.preload([{ id: 'bob' }, { id: 'carol' }]));
    for (const [i, id] of ['bob', 'carol'].entries()) {
      tabs[i].texts[id] = 'answer ' + id;
      tabs[i].replies[id] = { msgId: id + ':1' };
      tabs[i].save(id);
    }
    const loaded = createDraftStore(ls, 'A', () => {});
    loaded.load('bob'); loaded.load('carol');
    expect(loaded.texts).toEqual({ bob: 'answer bob', carol: 'answer carol' });
    expect(loaded.replies).toEqual({ bob: { msgId: 'bob:1' }, carol: { msgId: 'carol:1' } });
    loaded.clear();
    expect(loaded.texts).toEqual({});
    expect(loaded.replies).toEqual({});
  });

  it('discards the deleted chat even if it was never opened in this tab', () => {
    const ls = makeLocalStorage({ 'brz-drafts-A': JSON.stringify({ bob: 'remove', carol: 'keep' }),
      'brz-reply-drafts-A': JSON.stringify({ bob: { msgId: 'bob:2' } }) });
    const tab = createDraftStore(ls, 'A', vi.fn());
    tab.discard('bob');
    tab.preload([{ id: 'bob' }, { id: 'carol' }]);
    expect(tab.texts).toEqual({ carol: 'keep' });
    expect(tab.replies).toEqual({});
  });

  it('falls back to empty on corrupt stored JSON', () => {
    const ls = makeLocalStorage({ 'brz-reply-drafts-A': '{not json' });
    const drafts = createDraftStore(ls, 'A', () => {});
    drafts.load('bob');
    expect(drafts.replies).toEqual({});
  });
});

describe('reply drafts: wiring', () => {
  it('stashes only the outgoing conversation’s reply before chat or account cleanup', () => {
    const start = INDEX.indexOf('  function _saveComposerDraft()');
    const end = INDEX.indexOf('  let openConversation =', start);
    const save = new Function('activeContact', '_replyTo', '_replyDrafts', `
      const _DOM = { get: () => ({ value: 'draft' }) }, _drafts = {}, _cancelDraftSave = null;
      function _persistDrafts() {} function _persistReplyDrafts() {}
      ${INDEX.slice(start, end)}
      _saveComposerDraft();
    `);
    const replies = {}, quote = { contactId: 'bob', msgId: 'bob:7', text: 'private quote' };
    save({ id: 'alice' }, quote, replies);
    expect(replies).toEqual({});
    save({ id: 'bob' }, quote, replies);
    expect(replies).toEqual({ bob: { msgId: 'bob:7' } });
    expect(INDEX.slice(end, INDEX.indexOf('_clearReply();', end))).toContain('_saveComposerDraft();');
    const cleanup = INDEX.indexOf('  function _registerMessengerCleanup()');
    expect(INDEX.slice(cleanup, INDEX.indexOf('_ac.abort();', cleanup))).toContain('_saveComposerDraft();');
  });

  it('restores via re-fetch and _setReply validation, dropping stale entries', () => {
    const restoreAt = INDEX.indexOf('const _savedReply = _replyDrafts[contact.id];');
    expect(restoreAt).toBeGreaterThan(-1);
    const slice = INDEX.slice(restoreAt, restoreAt + 700);
    expect(slice).toContain("await dbGet('messages', _savedReply.msgId)");
    expect(slice).toContain('_setReply(_replyTarget)');
    expect(slice).toContain('_renderReplyPreview(_replyTarget.text)');
    expect(slice).toContain('delete _replyDrafts[contact.id]; _persistReplyDrafts(contact.id);');
  });

  it('clears the stored reply on send, on preview close, and on target deletion', () => {
    const sendStart = INDEX.indexOf('  async function sendMessage(');
    const sendSlice = INDEX.slice(sendStart, INDEX.indexOf('  // File send', sendStart));
    expect(sendSlice).toMatch(/delete _replyDrafts\[contact.id\];\s+}\s+if \(!quick\) { _pendingDraft = null; _persistDrafts\(contact.id, true\);/);
    const closeAt = INDEX.indexOf('if (e.target.closest(\'[data-action="close-reply"]\'))');
    expect(INDEX.slice(closeAt, closeAt + 400)).toContain('delete _replyDrafts[activeContact.id]; _persistReplyDrafts(activeContact.id);');
    const bridgeAt = INDEX.indexOf('clearReply: id =>');
    expect(INDEX.slice(bridgeAt, bridgeAt + 500)).toContain('_replyDrafts[_cid]?.msgId === id');
  });

  it('vault cleanup wipes reply drafts with the other composer state', () => {
    expect(INDEX).toContain('_draftStore?.clear(); _drafts = {}; _replyDrafts = {}; _pendingDraft = null;');
  });

  it('startReply renders through the shared preview helper', () => {
    expect(INDEX).toContain('function _renderReplyPreview(text)');
    const startAt = INDEX.indexOf('function startReply(msg)');
    expect(INDEX.slice(startAt, startAt + 200)).toContain('_renderReplyPreview(msg.text);');
  });
});
