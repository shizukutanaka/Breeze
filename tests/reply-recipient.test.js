import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function source(name) {
  const start = html.indexOf('  function ' + name + '(');
  return html.slice(start, html.indexOf('\n  }\n', start) + 5);
}
const metaStart = html.indexOf('    const meta = { msgId };', html.indexOf('  async function sendMessage('));
const metadata = html.slice(metaStart, html.indexOf('    if (!_expiry)', metaStart));
const consumeAt = html.indexOf('    if (!quick && reply) {', html.indexOf("throw new Error('message persistence failed')", metaStart));
const consume = html.slice(consumeAt, html.indexOf('    if (activeContact?.id === contact.id) appendMsg', consumeAt));
const commandStart = html.indexOf("    if (val.startsWith('/reply ')) {");
const command = html.slice(commandStart, html.indexOf('    // v3.2: /print', commandStart));
function harness() {
  const ac = new AbortController(), input = { value: '/reply private answer' };
  const remove = vi.fn();
  const scope = { _pendingDraft: null, _persistDrafts: vi.fn(), _replyTo: null, activeContact: { id: 'bob', pubB64: 'bob-key' }, myPubB64: 'alice-key', _ac: ac,
    window: {}, document: { querySelector: () => ({ remove }) }, correctedNow: () => 1000, _replyDrafts: {}, _persistReplyDrafts: vi.fn(),
    _DOM: { get: () => input }, e: { preventDefault() {} }, clearInput: vi.fn(() => { input.value = ''; }),
    showToast: vi.fn(), t: key => key, _dbg: vi.fn(), sendMessage: vi.fn(),
    dbGetByIndex: vi.fn(async () => [{ msgId: 'bob:1', contactId: 'bob', text: 'private result', ts: 1 }]),
  };
  const methods = new Function('D', `with(D){${source('_clearReply')}${source('_setReply')}
    return { set: _setReply, clear: _clearReply,
      take: (reply = _replyTo || window._breezeReplyTo, quick = false) => { const contact = activeContact, msgId = 'outgoing'; ${metadata} ${consume} return meta.replyTo; },
      slash: async () => { const val = _DOM.get('msg-input').value.trim(); ${command} }
    }; }`)(scope);
  return { ...methods, scope, input, ac, remove };
}
const quote = { msgId: 'bob:1', contactId: 'bob', text: 'private result', disappearAt: 2000 };

describe('reply metadata stays in its originating conversation and account', () => {
  it('does not consume the pending quote when acknowledging a safety card', () => {
    const h = harness(); h.set(quote);
    const pending = h.scope._replyTo;
    h.scope._replyDrafts.bob = pending;
    expect(h.take({ ...pending, msgId: 'bob:2' }, true)).toEqual({ msgId: 'bob:2', disappearAt: 2000 });
    expect(h.scope._replyTo).toBe(pending);
    expect(h.scope._replyDrafts.bob).toBe(pending);
  });
  it('does not take or clear a newly selected reply while verifying a submission', () => {
    const h = harness(); h.set(quote);
    const submitted = h.scope._replyTo;
    h.set({ ...quote, msgId: 'bob:2' });
    h.scope._replyDrafts.bob = h.scope._replyTo;
    expect(h.take(submitted)).toEqual({ msgId: quote.msgId, disappearAt: quote.disappearAt });
    expect(h.scope._replyTo.msgId).toBe('bob:2');
    expect(h.scope._replyDrafts.bob).toBe(h.scope._replyTo);
  });
  it('keeps unchanged-recipient replies and sends only wire quote fields', () => {
    const h = harness(); expect(h.set(quote)).toBe(true);
    expect(h.take()).toEqual({ msgId: quote.msgId, disappearAt: quote.disappearAt });
    expect(h.scope._replyTo).toBeNull(); expect(h.scope.window._breezeReplyTo).toBeNull();
  });
  it.each([
    ['chat', h => { h.scope.activeContact = { id: 'carol', pubB64: 'carol-key' }; }],
    ['key', h => { h.scope.activeContact.pubB64 = 'replaced-key'; }],
    ['account', h => { h.scope.myPubB64 = 'other-account'; }],
    ['cleanup', h => { h.ac.abort(); }],
    ['expiry', h => { h.scope.correctedNow = () => 2000; }],
  ])('drops a quote after a %s change, even if stale state reaches sendMessage', (_, change) => {
    const h = harness(); h.set(quote); change(h); expect(h.take()).toBeUndefined();
  });
  it('also binds group replies, whose contacts have no public key', () => {
    const h = harness(); h.scope.activeContact = { id: 'group-a', isGroup: true };
    h.set({ ...quote, contactId: 'group-a' }); expect(h.take()).toEqual({ msgId: quote.msgId, disappearAt: quote.disappearAt });
    h.set({ ...quote, contactId: 'group-a' }); h.scope.activeContact.id = 'group-b'; expect(h.take()).toBeUndefined();
  });
  it('handles no reply and refuses unknown legacy global reply provenance', () => {
    const h = harness(); expect(h.take()).toBeUndefined();
    h.scope.window._breezeReplyTo = quote; expect(h.take()).toBeUndefined();
  });
  it.each([null, {}, { ...quote, deleted: true }, { ...quote, contactId: 'carol' }])('does not select an invalid or foreign target: %j', value => {
    const h = harness(); expect(h.set(value)).toBe(false); expect(h.scope._replyTo).toBeNull();
  });
  it('clears both reply-state aliases and the preview', () => {
    const h = harness(); h.set(quote); h.remove.mockClear(); h.clear();
    expect(h.scope._replyTo).toBeNull(); expect(h.scope.window._breezeReplyTo).toBeNull(); expect(h.remove).toHaveBeenCalledOnce();
  });
  it('wires selection changes, account cleanup, and all reply entry points', () => {
    expect(html).toContain("_ac.signal.addEventListener('abort', _clearReply, { once: true });");
    const switchStart = html.indexOf('    if (activeContact?.id !== contact.id || activeContact?.pubB64 !== contact.pubB64)');
    expect(html.slice(switchStart, html.indexOf('    activeContact = contact;', switchStart))).toContain('_clearReply();');
    expect(html).toContain('if (!_setReply(msg)) return;');
    expect(html).toContain('startReply(action);');
    expect(html).toContain("startReply({ ...action, text: (action.text || '').slice(0, 80) });");
    expect(command).toContain('if (!_setReply({ ...lastTheir,');
  });
});

describe('asynchronous slash reply lookup', () => {
  it('sends an unchanged-recipient reply', async () => {
    const h = harness(); await h.slash(); expect(h.scope.sendMessage).toHaveBeenCalledOnce();
    expect(h.input.value).toBe('private answer'); expect(h.take()).toEqual({ msgId: 'bob:1' });
  });
  it.each([
    ['chat', h => { h.scope.activeContact = { id: 'carol', pubB64: 'carol-key' }; h.input.value = 'Carol draft'; }],
    ['key', h => { h.scope.activeContact.pubB64 = 'replaced-key'; }],
    ['account', h => { h.scope.myPubB64 = 'other-account'; }],
    ['cleanup', h => { h.ac.abort(); }],
    ['draft', h => { h.input.value = 'new draft'; }],
  ])('does not send or replace the composer after a %s change', async (_, change) => {
    const h = harness(); h.scope.dbGetByIndex.mockImplementation(async () => { change(h); return [quote]; });
    await h.slash(); expect(h.scope.sendMessage).not.toHaveBeenCalled(); expect(h.scope._replyTo).toBeNull();
    expect(h.input.value).not.toBe('private answer'); expect(h.scope.showToast).toHaveBeenCalledWith('toastSendFail', 'error');
  });
  it('keeps the existing no-received-message behavior', async () => {
    const h = harness(); h.scope.dbGetByIndex.mockResolvedValue([]); await h.slash();
    expect(h.scope.sendMessage).not.toHaveBeenCalled(); expect(h.scope.clearInput).toHaveBeenCalledOnce();
    expect(h.scope.showToast).toHaveBeenCalledWith('toastNoReply', 'error');
  });
  it('handles a failed history lookup without overwriting the draft or sending', async () => {
    const h = harness(); h.scope.dbGetByIndex.mockRejectedValue(new Error('storage failed')); await h.slash();
    expect(h.input.value).toBe('/reply private answer'); expect(h.scope.sendMessage).not.toHaveBeenCalled();
    expect(h.scope.showToast).toHaveBeenCalledWith('toastSendFail', 'error');
  });
});
