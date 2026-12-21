// Reply-target drafts: a conversation switch used to restore the typed
// draft text but silently drop the reply linkage (_clearReply on switch),
// so the resumed message went out without its quote. The reply target now
// persists per conversation next to the draft text (account-scoped, like
// _drafts) and is restored through the same provenance validation as a
// fresh selection (_setReply), never trusted from storage directly.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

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

// Extract the reply-drafts block (from `let _replyDrafts` through the
// _persistReplyDrafts definition) and run it against a stubbed environment.
function runReplyDraftsBlock(localStorage, accountId) {
  const start = INDEX.indexOf('let _replyDrafts = {};');
  expect(start, 'reply-drafts block present').toBeGreaterThan(-1);
  const persistAt = INDEX.indexOf('function _persistReplyDrafts()', start);
  const lineEnd = INDEX.indexOf('\n', persistAt);
  const block = INDEX.slice(start, lineEnd);
  const factory = new Function('localStorage', 'getActiveAccountId', `
    ${block}
    return { get replyDrafts() { return _replyDrafts; }, persist: _persistReplyDrafts, setReplyDrafts: (d) => { _replyDrafts = d; } };
  `);
  return factory(localStorage, () => accountId);
}

const entry = { msgId: 'bob:1', text: 'quoted', contactId: 'bob', contactPub: 'bob-key', accountPub: 'alice-key' };

describe('reply drafts: storage', () => {
  it('round-trips a stashed reply target through localStorage', () => {
    const ls = makeLocalStorage();
    const a = runReplyDraftsBlock(ls, 'A');
    a.setReplyDrafts({ bob: entry });
    a.persist();
    expect(JSON.parse(ls.store.get('brz-reply-drafts-A'))).toEqual({ bob: entry });
    const reloaded = runReplyDraftsBlock(ls, 'A');
    expect(reloaded.replyDrafts).toEqual({ bob: entry });
  });

  it('accounts read and persist only their own scoped key', () => {
    const ls = makeLocalStorage({
      'brz-reply-drafts-A': JSON.stringify({ bob: entry }),
      'brz-reply-drafts-B': JSON.stringify({}),
    });
    const a = runReplyDraftsBlock(ls, 'A');
    expect(a.replyDrafts).toEqual({ bob: entry });
    const b = runReplyDraftsBlock(ls, 'B');
    expect(b.replyDrafts).toEqual({});
    b.setReplyDrafts({ carol: { ...entry, contactId: 'carol' } });
    b.persist();
    expect(JSON.parse(ls.store.get('brz-reply-drafts-A'))).toEqual({ bob: entry });
  });

  it('falls back to empty on corrupt stored JSON', () => {
    const ls = makeLocalStorage({ 'brz-reply-drafts-A': '{not json' });
    expect(runReplyDraftsBlock(ls, 'A').replyDrafts).toEqual({});
  });
});

describe('reply drafts: wiring', () => {
  it('stashes only the outgoing conversation’s reply before chat or account cleanup', () => {
    const start = INDEX.indexOf('  function _saveComposerDraft()');
    const end = INDEX.indexOf('  let openConversation =', start);
    const save = new Function('activeContact', '_replyTo', '_replyDrafts', `
      const _DOM = { get: () => ({ value: 'draft' }) }, _drafts = {};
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
    expect(slice).toContain('delete _replyDrafts[contact.id]; _persistReplyDrafts();');
  });

  it('clears the stored reply on send, on preview close, and on target deletion', () => {
    const sendStart = INDEX.indexOf('  async function sendMessage()');
    const sendSlice = INDEX.slice(sendStart, INDEX.indexOf('  // File send', sendStart));
    expect(sendSlice).toContain('delete _replyDrafts[contact.id]; _persistReplyDrafts();');
    const closeAt = INDEX.indexOf('if (e.target.closest(\'[data-action="close-reply"]\'))');
    expect(INDEX.slice(closeAt, closeAt + 400)).toContain('delete _replyDrafts[activeContact.id]; _persistReplyDrafts();');
    const bridgeAt = INDEX.indexOf('clearReply: id =>');
    expect(INDEX.slice(bridgeAt, bridgeAt + 500)).toContain('_replyDrafts[_cid]?.msgId === id');
  });

  it('vault cleanup wipes reply drafts with the other composer state', () => {
    expect(INDEX).toContain('_drafts = {}; _replyDrafts = {};');
  });

  it('startReply renders through the shared preview helper', () => {
    expect(INDEX).toContain('function _renderReplyPreview(text)');
    const startAt = INDEX.indexOf('function startReply(msg)');
    expect(INDEX.slice(startAt, startAt + 200)).toContain('_renderReplyPreview(msg.text);');
  });
});
