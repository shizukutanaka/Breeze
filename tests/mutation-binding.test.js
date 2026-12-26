import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { currentEdit } from '../src/app/outbox.js';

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
  const bubble = { innerHTML: 'original', querySelector: () => null, classList: { remove: vi.fn() } };
  const D = {
    _replyDrafts: {}, _replyTo: null, _messageActions: new WeakMap(), _persistReplyDrafts: vi.fn(),
    _clearReply: vi.fn(), _renderReplyPreview: vi.fn(), broadcastToTabs: vi.fn(),
    dbGet: vi.fn(async (_store, id) => saved?.msgId === id ? structuredClone(saved) : undefined),
    dbPut: vi.fn(async (_store, value) => { saved = structuredClone(value); return true; }),
    document: { querySelector: vi.fn(() => bubble) },
    safeSetHTML: vi.fn((el, value) => { el.innerHTML = value; }),
    _safeAppend: vi.fn(), _safeReplace: vi.fn(), _dbg: vi.fn(),
    safeMsgId: id => typeof id === 'string' ? id.replace(/[^a-zA-Z0-9+/=:_-]/g, '').slice(0, 64) : '',
    t: key => key, esc: text => text, renderLinks: text => text, renderMarkdown: text => text,
    renderReactions: () => 'reaction',
  };
  const receive = new AsyncFunction('D', 'signal', 'ackOut', `
    const _ac = new AbortController(), _contactList = null, _expiry = null;
    const { _replyDrafts, _replyTo, _messageActions, _persistReplyDrafts, _clearReply, _renderReplyPreview,
      dbGet, dbPut, document, safeSetHTML, _safeAppend, _safeReplace, _dbg, broadcastToTabs,
      safeMsgId, t, esc, renderLinks, renderMarkdown, renderReactions } = D;
    const myId = 'self', _selectedMsgs = new Set(), contactId = 'alice', contact = { id: contactId }, member = contact;
    const _peerPub = 'alice-key', peerPub = _peerPub;
    const msg = { isSignal: true, payload: {}, from: 'alice', groupId: 'g_one' };
    const decryptFrom = async () => JSON.stringify(signal);
    ${fragment('  function paintMessageChange(', '  async function changeMessage(')}
    ${sources[kind]}
  `);
  return { D, bubble, saved: () => saved, receive: (signal, ack) => receive(D, signal, ack) };
}

describe('mutation dispatch', () => {
  const contact = { id: 'alice', pubB64: 'alice-key' };
  const data = { type: 'edit', msgId: 'me:1000', text: 'private', ts: 1000 };
  const revision = { msgId: data.msgId, editId: 'revision', contactId: contact.id };
  function sender() {
    const dc = { readyState: 'open', send: vi.fn() };
    const D = {
      peers: { [contact.pubB64]: { connected: true, dc } },
      _retryStore: { guard: () => () => !D.blocked },
      _contactVerify: { permit: vi.fn(async () => true) },
      _mutationAck: { expect: vi.fn(async () => true), cancel: vi.fn() },
      encryptFor: vi.fn(async () => 'ciphertext'), dbGet: vi.fn(async store => store === 'contacts' ? contact : null),
      relaySend: vi.fn(async () => true), _fanOut: vi.fn(), _dbg: vi.fn(),
      _groupLive: { depositEncrypted: vi.fn(async () => {}) },
    };
    const run = new AsyncFunction('D', 'contact', 'data', `
      const { peers, _contactVerify, _mutationAck, encryptFor, dbGet, relaySend, _fanOut, _dbg, _groupLive, _retryStore } = D;
      const myId = 'me', myName = 'Me', myPubB64 = 'my-key', correctedNow = () => 2000;
      let _lastSendTs = 1000;
      ${fragment('  async function sendSignal(', '  let _prevConnState')}
      return sendSignal(data, contact, undefined, 'revision');
    `);
    return { D, dc, send: (target = contact, signal = data) => run(D, target, signal) };
  }
  it('registers a peer-specific receipt before sending and still syncs linked devices', async () => {
    const { D, dc, send } = sender();
    expect(await send()).toBe(true);
    const frame = JSON.parse(dc.send.mock.calls[0][0]);
    expect(frame).toEqual({ type: 'mutation', payload: 'ciphertext', ts: 2000, id: expect.any(String) });
    expect(D._mutationAck.expect).toHaveBeenCalledWith(contact.pubB64, frame.id);
    expect(D._mutationAck.expect.mock.invocationCallOrder[0]).toBeLessThan(dc.send.mock.invocationCallOrder[0]);
    expect(D.relaySend).not.toHaveBeenCalled();
    expect(D._fanOut).toHaveBeenCalledWith(contact, JSON.stringify(data), frame.ts, { isSignal: true }, { isSignal: true }, undefined, revision);
  });
  it('does not send through a live peer when another tab already blocked the contact', async () => {
    const { D, dc, send } = sender();
    D.dbGet.mockResolvedValueOnce({ ...contact, blocked: true });
    expect(await send()).toBe(false);
    expect(dc.send).not.toHaveBeenCalled();
    expect(D.relaySend).not.toHaveBeenCalled();
    expect(D._fanOut).not.toHaveBeenCalled();
  });
  it('does not fall back or fan out when blocked while waiting for a receipt', async () => {
    const { D, send } = sender();
    D._mutationAck.expect.mockImplementation(async () => { D.blocked = true; return false; });
    expect(await send()).toBe(false);
    expect(D.relaySend).not.toHaveBeenCalled();
    expect(D._fanOut).not.toHaveBeenCalled();
  });
  it.each(['timeout', 'throw'])('uses the same ciphertext and requires a relay ACK on %s', async failure => {
    const { D, dc, send } = sender();
    if (failure === 'throw') dc.send.mockImplementation(() => { throw Error('closed'); });
    D._mutationAck.expect.mockResolvedValue(false);
    D.relaySend.mockResolvedValue(false);
    expect(await send()).toBe(false);
    const frame = JSON.parse(dc.send.mock.calls[0][0]);
    if (failure === 'throw') expect(D._mutationAck.cancel).toHaveBeenCalledWith(contact.pubB64, frame.id);
    expect(D.encryptFor).toHaveBeenCalledTimes(1);
    expect(D.relaySend).toHaveBeenCalledWith(contact.id,
      expect.objectContaining({ payload: frame.payload, ts: frame.ts, isSignal: true }), contact.pubB64, undefined, true, undefined, revision);
  });
  it('does not bind a delete to the edit it supersedes', async () => {
    const { D, send } = sender();
    D._mutationAck.expect.mockResolvedValue(false);
    await send(contact, { type: 'delete', msgId: data.msgId });
    const deletion = { type: 'delete', msgId: data.msgId, contactId: contact.id };
    expect(D.relaySend.mock.calls[0][6]).toEqual(deletion);
    expect(D._fanOut.mock.calls[0][6]).toEqual(deletion);
  });
  it('never sends raw edits on verification or encryption failure', async () => {
    const { D, dc, send } = sender();
    D._contactVerify.permit.mockResolvedValueOnce(false);
    expect(await send()).toBe(false);
    expect(D.encryptFor).not.toHaveBeenCalled();
    D.encryptFor.mockResolvedValue(null);
    expect(await send()).toBe(false);
    expect(dc.send).not.toHaveBeenCalled();
    expect(D.relaySend).not.toHaveBeenCalled();
  });
  it('keeps group signals scoped to their group and reports partial rejection', async () => {
    const { D, dc, send } = sender();
    const group = { id: 'g_one', isGroup: true, members: [contact, { id: 'bob', pubB64: 'bob-key' }] };
    D.relaySend.mockResolvedValueOnce(false);
    expect(await send(group)).toBe(false);
    expect(dc.send).not.toHaveBeenCalled();
    expect(D.relaySend).toHaveBeenCalledTimes(2);
    expect(D._groupLive.depositEncrypted).toHaveBeenCalledTimes(2);
    const groupRevision = { ...revision, contactId: group.id };
    for (const args of D.relaySend.mock.calls) {
      expect(args[1]).toMatchObject({ groupId: group.id, isSignal: true });
      expect(args[6]).toEqual(groupRevision);
    }
    for (const args of D._groupLive.depositEncrypted.mock.calls) expect(args[3]).toEqual(groupRevision);
  });
});

describe('direct mutation receipts', () => {
  it('invalidates pending local copies when a linked device edits the same message', async () => {
    const stored = record({ mine: true, editId: 'pending' });
    const item = { to: 'device', edit: { contactId: stored.contactId, msgId: stored.msgId, editId: stored.editId } };
    const get = async () => stored;
    const receive = new AsyncFunction('dbGet', 'dbPut', 'syncText', `
      const msg = { isSignal: true }, safeMsgId = id => id, genMsgId = () => 'synced', paintMessageChange = () => {};
      ${fragment('        if (msg.isSignal) {\n          // A mutation', '        let target = await dbGet(\'contacts\', String(msg.sfFor)')}
    `);
    expect(await currentEdit(item, get, Date.now)).toBe(true);
    await receive(get, async () => true, JSON.stringify({ type: 'edit', msgId: stored.msgId, text: 'synced text' }));
    expect(stored.text).toBe('synced text');
    expect(await currentEdit(item, get, Date.now)).toBe(false);
  });

  it.each(['edit', 'delete'])('acks %s only after a successful, authorized write', async type => {
    const signal = { type, text: 'new', msgId: 'alice:1000' };
    for (const extra of [{ mine: true }, { contactId: 'foreign' }, { deleted: true }]) {
      const ack = {};
      await world('direct', record(extra)).receive(signal, ack);
      expect(ack).toEqual({});
    }
    const w = world('direct', record()), ack = {};
    w.D.dbPut.mockResolvedValueOnce(false);
    await w.receive(signal, ack);
    expect(ack).toEqual({});
    expect(w.D.safeSetHTML).not.toHaveBeenCalled();
    await w.receive(signal, ack);
    expect(ack).toEqual({ mutated: true });
    expect(w.D.dbPut.mock.calls[1][3]).toBeInstanceOf(AbortSignal);
  });
});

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
  it('updates the active menu and quotes on edit and invalidates them on delete', async () => {
    const w = world(kind, record({ contactId: home }));
    const action = { text: 'original', closeMenu: vi.fn() };
    w.D._messageActions.set(w.bubble, action);
    w.D._replyTo = record({ contactId: home });
    w.D._replyDrafts[home] = { ...w.D._replyTo };
    await w.receive({ type: 'edit', msgId: 'alice:1000', text: 'edited' });
    expect(action.text).toBe('edited');
    expect(w.D._replyDrafts[home].text).toBeUndefined();
    expect(w.D.broadcastToTabs).toHaveBeenCalledWith('message-change', { account: 'self', msgId: 'alice:1000' });
    expect(w.D._replyTo.text).toBe('edited');
    expect(w.D._renderReplyPreview).toHaveBeenCalledWith('edited');
    await w.receive({ type: 'delete', msgId: 'alice:1000' });
    expect(action).toMatchObject({ deleted: true, text: '' });
    expect(action.closeMenu).toHaveBeenCalledOnce();
    expect(w.D._clearReply).toHaveBeenCalledOnce();
    expect(w.D._replyDrafts[home]).toBeUndefined();
    expect(w.D._persistReplyDrafts).toHaveBeenCalledTimes(2);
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
