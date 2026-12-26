import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createContactList } from '../src/app/contact-list.js';

const source = readFileSync(new URL('../src/app/contact-list.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
afterEach(() => vi.unstubAllGlobals());

function node() {
  return {
    children: [], attrs: {}, classList: { add: vi.fn(), remove: vi.fn() },
    appendChild(child) { this.children.push(child); },
    insertBefore(child) { this.children.unshift(child); },
    replaceChildren(frag) { this.children = [...frag.children]; },
    setAttribute(key, value) { this.attrs[key] = value; },
    querySelectorAll() { return this.children.filter(c => c.className?.startsWith('contact')); },
    focus: vi.fn(), addEventListener: vi.fn(),
  };
}

function harness(contacts = []) {
  const nodes = new Map(['msg-contacts', 'msg-self-card', 'badge-all', 'badge-unread', 'badge-groups', 'tab-badge-chats', 'peer-count', 'contact-filter', 'msg-messages', 'msg-conv-name', 'msg-input-bar'].map(id => [id, node()]));
  vi.stubGlobal('document', { createDocumentFragment: node, createElement: node, querySelectorAll: () => [] });
  vi.stubGlobal('navigator', { setAppBadge: vi.fn(), clearAppBadge: vi.fn() });
  vi.stubGlobal('window', { breeze: { setBadge: vi.fn() } });
  const D = {
    _requests: { refresh: vi.fn(async () => {}) }, renderSelfCard: vi.fn(async () => {}),
    dbGetAll: vi.fn(async () => [...contacts]), _DOM: { get: id => nodes.get(id) },
    _nameTools: { setContacts: vi.fn(), warningHtml: () => '' },
    _listTab: 'chats', _contactSort: 'recent', _collator: new Intl.Collator(),
    _activeFolder: 'all', _activeLabel: '', _contactFilter: '', _drafts: {}, _presenceCache: {}, _typingContacts: {},
    activeContact: null, peers: {}, contactDisplayName: c => c.name || '', contactPeerNameHtml: () => '',
    _contactVerify: { label: vi.fn(async () => '') },
    t: (k, ...args) => [k, ...args].join(':'), getTimeSection: () => 'today', listTime: () => '12:00',
    _iconSlot: () => '', _statusIcon: () => '', LABEL_COLORS: ['green'], esc: s => String(s).replaceAll('<', '&lt;'),
    safeSetHTML: (el, value) => { el.html = value; },
    openConversation: vi.fn(), IS_TOUCH: false, haptic: { tap: vi.fn() },
    dbPut: vi.fn(async () => {}), showToast: vi.fn(), _dbg: vi.fn(), CONFIG: {},
    showContextMenu: vi.fn(async () => null), showPrompt: vi.fn(async () => null), showConfirm: vi.fn(async () => false),
    setContactNickname: vi.fn(async () => {}), showContactInfo: vi.fn(), showSafetyNumber: vi.fn(), _setContactHomeFlow: vi.fn(async () => {}),
    _showAddContactPanel: vi.fn(), shareInvite: vi.fn(), renderLabelFilter: vi.fn(), _updateTitle: vi.fn(), updateFaviconBadge: vi.fn(),
    _emptyState: (text, actions) => ({ text, actions }),
  };
  return { D, nodes, render: createContactList(D).renderContacts, rows: () => nodes.get('msg-contacts').querySelectorAll('.contact') };
}

describe('history clearing', () => {
  it('ignores other accounts, preserves newer messages and never rebroadcasts', () => {
    const { D } = harness();
    const newer = { ts: 12 }, old = { ts: 11 };
    Object.assign(D, {
      myId: 'alice', activeContact: { id: 'bob', lastMsg: 'new', lastMsgRef: { id: 'alice:12' } },
      signal: new AbortController().signal, blocked: () => false,
      _outbox: new Map([['bob', [old, newer]], ['cara', [old]]]),
      retryStore: { cancelHistory: vi.fn() }, clearHistoryView: vi.fn(),
      refreshOutbox: vi.fn(), broadcast: vi.fn(), refresh: vi.fn(),
    });
    const { onContactChange } = createContactList(D);
    const ids = new Set(['alice:11']);
    const send = account => onContactChange({ data: { type: 'history-cleared', data: { account, id: 'bob', ids } } });
    send('other');
    expect(D.clearHistoryView).not.toHaveBeenCalled();
    expect(D._outbox.get('bob')).toEqual([old, newer]);
    send('alice');
    expect(D.activeContact.lastMsg).toBe('new');
    expect(D._outbox.get('bob')).toEqual([newer]);
    expect(D._outbox.get('cara')).toEqual([old]);
    expect(D.retryStore.cancelHistory).toHaveBeenCalledWith('bob', ids, false);
    expect(D.clearHistoryView).toHaveBeenCalledWith('bob', ids);
    expect(D.broadcast).not.toHaveBeenCalled();
  });
});

describe('chat preview updates', () => {
  function update(contact, message, write = true) {
    const { D } = harness();
    const request = { result: contact }, put = vi.fn();
    const tx = { objectStore: () => ({ get: () => request, put }) };
    Object.assign(D, {
      db: { transaction: () => tx }, signal: new AbortController().signal,
      activeContact: { ...contact }, dirty: vi.fn(), refresh: vi.fn(),
      sliceNoSplit: (s, n) => s.slice(0, n),
    });
    createContactList(D).messageChanged(message, write);
    request.onsuccess();
    tx.oncomplete({ type: 'complete' });
    return { D, put };
  }
  const record = { contactId: 'g', msgId: 'a:10', ts: 10, senderName: 'Alice', text: 'new'.repeat(20) };
  const group = { id: 'g', isGroup: true, unread: 3, lastMsgAt: 10, lastMsg: 'before' };

  it('keeps the group sender, unread state and expiry for an edit on a legacy preview', () => {
    const contact = { ...group, lastDisappearAt: Date.now() + 60_000 };
    const { D, put } = update(contact, record);
    expect(put).toHaveBeenCalledWith(expect.objectContaining({ ...contact, lastMsg: 'new'.repeat(10), lastMsgSender: 'Alice' }));
    expect(D.activeContact.lastMsg).toBe('new'.repeat(10));
    expect(D.dirty).toHaveBeenCalledWith('contacts');
  });
  it.each([{ lastMsgAt: 11 }, { lastMsgRef: { id: 'b:10', ts: 10 } }, { lastDisappearAt: 1 }])(
    'does not replace a different or expired preview: %j', fields => {
      const { D, put } = update({ ...group, ...fields }, { ...record, deleted: true });
      expect(put).not.toHaveBeenCalled();
      expect(D.activeContact.lastMsg).toBe('before');
    });
  it('refreshes another tab without writing the deletion twice', () => {
    const { D, put } = update(group, { ...record, deleted: true }, false);
    expect(D.activeContact).toMatchObject({ lastMsg: 'deleted', lastMsgSender: '' });
    expect(D.refresh).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('contact-list extraction contract', () => {
  it('cancels a pending file before persisting a block even when the active contact is a separate object', async () => {
    const c = { id: 'f', pubB64: 'pub', name: 'Friend' }, h = harness([c]);
    h.D.activeContact = { ...c };
    h.D.cancelFile = vi.fn(); h.D.cancelScheduled = vi.fn(); h.D.auditLog = vi.fn(); h.D._outbox = new Map([['f', []], ['other', []]]);
    const req = { result: { f: ['pending'], newer: ['other tab'] } }, put = vi.fn();
    const mesh = { result: { v: 1, targets: { f: ['pending'], newer: ['other tab'] } } };
    const tx = { objectStore: () => ({ get: key => key === 'mesh-relay:v1' ? mesh : req, put }) };
    h.D.db = { transaction: () => tx }; h.D.signal = new AbortController().signal;
    h.D.retryStore = { cancelRecipient: vi.fn() }; h.D.broadcast = vi.fn(); h.D.refreshOutbox = vi.fn();
    h.D.dbPut.mockImplementation(async () => {
      expect(h.D.cancelFile).toHaveBeenCalledWith(c.id); expect(h.D.activeContact.blocked).toBe(true);
      mesh.onsuccess(); req.onsuccess(); tx.oncomplete();
    });
    await h.render(); h.D.showContextMenu.mockResolvedValue('block');
    await h.rows()[0].oncontextmenu({ preventDefault() {}, clientX: 1, clientY: 2 });
    expect(c.blocked).toBe(true);
    expect(h.D.retryStore.cancelRecipient).toHaveBeenCalledWith('f', true, false);
    expect(h.D.cancelScheduled).toHaveBeenCalledWith('f', true);
    expect([...h.D._outbox.keys()]).toEqual(['other']);
    expect(h.D.refreshOutbox).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledWith({ newer: ['other tab'] }, 'outbox');
    expect(put).toHaveBeenCalledWith({ v: 1, targets: { newer: ['other tab'] } }, 'mesh-relay:v1');
  });
  it('does not report deletion or remove the contact when schedule cleanup fails', async () => {
    const h = harness([{ id: 'bob', name: 'Bob' }]);
    const transaction = vi.fn(() => ({ objectStore: () => ({ get: () => ({}) }) }));
    Object.assign(h.D, {
      db: { transaction }, myId: 'alice', signal: new AbortController().signal, _outbox: new Map(),
      retryStore: { cancelRecipient: vi.fn() }, cancelScheduled: vi.fn().mockRejectedValue(new Error('storage')),
      broadcast: vi.fn(), refreshOutbox: vi.fn(),
    });
    h.D.showConfirm.mockResolvedValue(true);
    h.D.showContextMenu.mockResolvedValue('delete');
    await h.render();
    await h.rows()[0].oncontextmenu({ preventDefault() {}, clientX: 1, clientY: 2 });
    expect(transaction.mock.calls.map(([name]) => name)).toEqual(['settings']);
    expect(h.D.broadcast).toHaveBeenCalledOnce();
    expect(h.D.broadcast).toHaveBeenCalledWith('contact-deleting', { account: 'alice', id: 'bob' });
    expect(h.D.showToast).toHaveBeenCalledWith('errUnknown', 'error');
  });
  it('applies deletion only in the same account without closing another conversation or rebroadcasting', () => {
    const { D } = harness();
    Object.assign(D, {
      myId: 'alice', activeContact: { id: 'carol' }, signal: new AbortController().signal,
      _outbox: new Map([['bob', []], ['carol', []]]), retryStore: { cancelRecipient: vi.fn() },
      cancelScheduled: vi.fn(), discardDraft: vi.fn(), refreshOutbox: vi.fn(), broadcast: vi.fn(), refresh: vi.fn(),
    });
    const { onContactChange } = createContactList(D);
    const send = (type, account) => onContactChange({ data: { type, data: { account, id: 'bob' } } });
    send('contact-deleting', 'other');
    expect(D.cancelScheduled).not.toHaveBeenCalled();
    expect(D.discardDraft).not.toHaveBeenCalled();
    send('contact-deleting', 'alice');
    expect(D.retryStore.cancelRecipient).toHaveBeenCalledWith('bob', false, true);
    expect(D.cancelScheduled).toHaveBeenCalledWith('bob', false);
    expect(D.discardDraft).toHaveBeenCalledWith('bob');
    expect(D.activeContact.id).toBe('carol');
    expect([...D._outbox.keys()]).toEqual(['carol']);
    expect(D.broadcast).not.toHaveBeenCalled();
    send('contact-deleted', 'alice');
    expect(D.refresh).toHaveBeenCalledOnce();
  });
  it('pins the reviewed contact list including draft deletion, apart from dependency qualification', () => {
    const start = source.indexOf('  async function renderContacts() {');
    const end = source.indexOf('  return { renderContacts,', start);
    const body = source.slice(start, end).replace(/\bD\./g, '');
    expect(createHash('sha256').update(body).digest('hex')).toBe('7ee0ca918553200f55d521e7cf6e48768fcdebf7809c62e107a3cb304a299394');
  });

  it('creates the factory without eagerly reading closure bindings, and wires an inert absent bridge', () => {
    expect(typeof createContactList(new Proxy({}, { get() { throw Error('eager dependency read'); } })).renderContacts).toBe('function');
    expect(html).toContain("import { createContactList } from './src/app/contact-list.js?cancel=3'; window.__breezeContactList = { createContactList };");
    expect(html).toContain('const _contactList = globalThis.__breezeContactList?.createContactList({');
    expect(html).toContain('async function renderContacts() { return _contactList?.renderContacts(); }');
    expect(html).toContain('set activeContact(v) { activeContact = v; }');
    expect(html).toContain('set _contactFilter(v) { _contactFilter = v; }');
  });

  it('renders sorted rows and live active state, refreshes the self card and counts all unread', async () => {
    const friend = { id: 'f', pubB64: 'pub', name: '<Friend>', unread: 2, lastMsgAt: 5, lastMsg: '<secret>' };
    const group = { id: 'g', name: 'Group', isGroup: true, unread: 3, lastMsgAt: 8 };
    const h = harness([friend, group, { id: 'a', name: 'Archived', archived: true, unread: 4 }]);
    h.D.activeContact = friend;
    await h.render();
    expect(h.rows()).toHaveLength(2);
    expect(h.rows()[0].attrs['aria-label']).toContain('Group');
    expect(h.rows()[1].attrs['aria-current']).toBe('true');
    expect(h.rows()[1].html).toContain('&lt;secret>');
    expect(h.nodes.get('msg-contacts').children[0]).toBe(h.nodes.get('msg-self-card'));
    expect(h.D._updateTitle).toHaveBeenCalledWith(9);
    expect(navigator.setAppBadge).toHaveBeenCalledWith(9);
    expect(window.breeze.setBadge).toHaveBeenCalledWith(9);
    h.rows()[1].onclick();
    expect(h.D.openConversation).toHaveBeenCalledWith(friend);
    h.D._listTab = 'contacts';
    await h.render();
    expect(h.rows()).toHaveLength(1);
    expect(h.D.renderSelfCard).toHaveBeenCalledTimes(2);
  });

  it('preserves zero-contact invite onboarding and empty-search clearing through live state', async () => {
    const h = harness();
    await h.render();
    let empty = h.nodes.get('msg-contacts').children[1];
    expect(empty.text).toBe('emptyOnboard');
    expect(empty.actions).toHaveLength(1);
    empty.actions[0].onClick();
    expect(h.D.shareInvite).toHaveBeenCalledOnce();
    expect(navigator.clearAppBadge).toHaveBeenCalledOnce();
    h.D._contactFilter = 'missing';
    await h.render();
    empty = h.nodes.get('msg-contacts').children[1];
    expect(empty.text).toBe('uiNoMatches:"missing"');
    empty.actions[0].onClick();
    expect(h.D._contactFilter).toBe('');
    expect(h.nodes.get('contact-filter').focus).toHaveBeenCalledOnce();
  });

  it('delegates calls mode without reading contacts or changing badges', async () => {
    const h = harness();
    h.D._listTab = 'calls';
    const calls = { render: vi.fn(async () => {}) };
    vi.stubGlobal('__breezeCallHistoryUI', calls);
    await h.render();
    expect(calls.render).toHaveBeenCalledOnce();
    expect(h.D.dbGetAll).not.toHaveBeenCalled();
    expect(h.D._updateTitle).not.toHaveBeenCalled();
    vi.stubGlobal('__breezeCallHistoryUI', undefined);
    await expect(h.render()).resolves.toBeUndefined();
  });

  it('keeps refresh error reporting and database failure propagation', async () => {
    const h = harness();
    const error = Error('offline');
    h.D._requests.refresh.mockRejectedValue(error);
    h.D.renderSelfCard.mockRejectedValue(error);
    h.D.dbGetAll.mockRejectedValue(error);
    await expect(h.render()).rejects.toBe(error);
    expect(h.D._dbg).toHaveBeenCalledWith(error, 'requests-refresh');
    expect(h.D._dbg).toHaveBeenCalledWith(error, 'self-card-render');
    expect(h.nodes.get('msg-contacts').children).toEqual([]);
  });

  it.each(['info', 'safety', 'home', 'rename'])('preserves the %s row action', async action => {
    const contact = { id: 'f', name: 'Friend', pubB64: 'pub' };
    const h = harness([contact]);
    await h.render();
    h.D.showContextMenu.mockResolvedValue(action);
    h.D.showPrompt.mockResolvedValue('Nickname');
    await h.rows()[0].oncontextmenu({ preventDefault() {}, clientX: 1, clientY: 2 });
    const target = { info: h.D.showContactInfo, safety: h.D.showSafetyNumber, home: h.D._setContactHomeFlow, rename: h.D.setContactNickname }[action];
    expect(target).toHaveBeenCalledWith(contact, ...(action === 'rename' ? ['Nickname'] : []));
  });
});
