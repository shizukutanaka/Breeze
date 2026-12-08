import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fragment = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const sources = {
  direct: fragment('    // v3.6: Encrypted signal (edit/delete)', '    // SECURITY (removed)'),
  group: fragment('      // v3.6: Encrypted signal for group', '      // v3.1: Try Sender Key'),
};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const record = (extra = {}) => ({ msgId: 'alice:1000', contactId: 'alice', text: 'original', mine: false, ...extra });

function world(kind, initial) {
  let saved = structuredClone(initial);
  const bubble = { innerHTML: 'original', querySelector: () => null };
  const D = {
    dbGet: vi.fn(async (_store, id) => saved?.msgId === id ? structuredClone(saved) : undefined),
    dbPut: vi.fn(async (_store, value) => { saved = structuredClone(value); return true; }),
    document: { querySelector: vi.fn(() => bubble) },
    safeSetHTML: vi.fn((el, value) => { el.innerHTML = value; }),
    _safeAppend: vi.fn(), _safeReplace: vi.fn(), _dbg: vi.fn(),
    safeMsgId: id => typeof id === 'string' ? id.replace(/[^a-zA-Z0-9+/=:_-]/g, '').slice(0, 64) : '',
    t: key => key, esc: text => text, renderLinks: text => text, renderMarkdown: text => text,
    renderReactions: () => 'reaction',
  };
  const receive = new AsyncFunction('D', 'signal', `
    const { dbGet, dbPut, document, safeSetHTML, _safeAppend, _safeReplace, _dbg,
      safeMsgId, t, esc, renderLinks, renderMarkdown, renderReactions } = D;
    const contactId = 'alice', contact = { id: contactId }, member = contact;
    const _peerPub = 'alice-key', peerPub = _peerPub;
    const msg = { isSignal: true, payload: {}, from: 'alice', groupId: 'g_one' };
    const decryptFrom = async () => JSON.stringify(signal);
    ${sources[kind]}
  `);
  return { D, bubble, saved: () => saved, receive: signal => receive(D, signal) };
}

describe.each(['direct', 'group'])('%s encrypted mutation binding', kind => {
  const home = kind === 'direct' ? 'alice' : 'g_one';
  it.each(['edit', 'delete', 'reaction'])('ignores cross-conversation %s in storage and DOM', async type => {
    const initial = record({ contactId: 'g_other' });
    const w = world(kind, initial);
    await w.receive({ type, msgId: initial.msgId, text: 'forged', emoji: '👍', add: true });
    expect(w.saved()).toEqual(initial);
    expect(w.D.dbPut).not.toHaveBeenCalled();
    expect(w.D.document.querySelector).not.toHaveBeenCalled();
    expect(w.bubble.innerHTML).toBe('original');
  });
  it.each(['edit', 'delete'])('rejects unauthorized %s without painting the bubble', async type => {
    for (const extra of kind === 'group' ? [{ mine: true }, { msgId: 'bob:1000' }] : [{ mine: true }]) {
      const initial = record({ contactId: home, ...extra }), w = world(kind, initial);
      await w.receive({ type, msgId: initial.msgId, text: 'forged' });
      expect(w.saved()).toEqual(initial);
      expect(w.D.document.querySelector).not.toHaveBeenCalled();
      expect(w.D.dbPut).not.toHaveBeenCalled();
    }
  });
  it.each(['edit', 'delete', 'reaction'])('ignores unknown, malformed and deleted %s targets', async type => {
    for (const [initial, id] of [[undefined, 'alice:1000'], [record({ contactId: home }), 'alice:1000!'], [record({ contactId: home, deleted: true, text: '' }), 'alice:1000']]) {
      const w = world(kind, initial);
      await w.receive({ type, msgId: id, text: 'new', emoji: '👍', add: true });
      expect(w.saved()).toEqual(initial);
      expect(w.D.dbPut).not.toHaveBeenCalled();
      expect(w.D.document.querySelector).not.toHaveBeenCalled();
    }
  });
  it('accepts an authorized edit, persists it across reload, then deletes it', async () => {
    const w = world(kind, record({ contactId: home }));
    await w.receive({ type: 'edit', msgId: 'alice:1000', text: 'edited', ts: 1000 });
    expect(w.saved()).toMatchObject({ text: 'edited', edited: true });
    expect(w.bubble.innerHTML).toContain('edited');
    const reloaded = world(kind, w.saved());
    await reloaded.receive({ type: 'delete', msgId: 'alice:1000' });
    expect(reloaded.saved()).toMatchObject({ text: '', deleted: true });
    expect(reloaded.bubble.innerHTML).toContain('deleted');
  });
  it('allows reactions to our message in this conversation only', async () => {
    const w = world(kind, record({ contactId: home, mine: true, msgId: 'self:1000' }));
    await w.receive({ type: 'reaction', msgId: 'self:1000', emoji: '👍', add: true });
    expect(w.saved().reactions).toEqual({ '👍': ['alice'] });
    expect(w.D._safeAppend).toHaveBeenCalled();
  });
  it('preserves edits of incoming messages from an attributed device in the same account', async () => {
    if (kind !== 'direct') return;
    const w = world(kind, record({ msgId: 'linked-device:1000', contactId: home }));
    await w.receive({ type: 'edit', msgId: 'linked-device:1000', text: 'account edit', ts: 1000 });
    expect(w.saved().text).toBe('account edit');
    expect(w.bubble.innerHTML).toContain('account edit');
  });
  it('ignores malformed edit content and fails closed on storage read failure', async () => {
    const w = world(kind, record({ contactId: home }));
    await w.receive({ type: 'edit', msgId: 'alice:1000', text: {} });
    expect(w.D.document.querySelector).not.toHaveBeenCalled();
    w.D.dbGet.mockRejectedValueOnce(Error('unavailable'));
    await w.receive({ type: 'delete', msgId: 'alice:1000' });
    expect(w.D._dbg).toHaveBeenCalled();
    expect(w.D.dbPut).not.toHaveBeenCalled();
    expect(w.D.document.querySelector).not.toHaveBeenCalled();
  });
});
