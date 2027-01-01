import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyPollVote } from '../src/app/poll-vote.js';

// 1:1 poll votes ride the encrypted signal path (sendSignal): the live
// DataChannel when the peer is connected, the encrypted relay otherwise.
// Before this, votePoll sent only over an open DataChannel, so a vote cast
// while the peer was offline was stored locally and silently never delivered.
// These tests extract the real sendSignal and the real encrypted-signal
// receive block from index.html and run them in mocked worlds, following the
// mutation-binding.test.js harness pattern.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const fragment = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const contact = { id: 'alice', pubB64: 'alice-key' };
const vote = { type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 1 };

function senderWorld(dcOpen) {
  const dc = { readyState: dcOpen ? 'open' : 'closed', send: vi.fn() };
  const D = {
    peers: dcOpen ? { [contact.pubB64]: { connected: true, dc } } : {},
    _retryStore: { guard: () => () => true },
    _contactVerify: { permit: vi.fn(async () => true) },
    _mutationAck: { expect: vi.fn(async () => true), cancel: vi.fn() },
    encryptFor: vi.fn(async () => 'ciphertext'),
    dbGet: vi.fn(async store => store === 'contacts' ? contact : null),
    relaySend: vi.fn(async () => true), _fanOut: vi.fn(), _dbg: vi.fn(),
    _groupLive: { depositEncrypted: vi.fn(async () => {}) },
  };
  const run = new AsyncFunction('D', 'contact', 'data', `
    const { peers, _contactVerify, _mutationAck, encryptFor, dbGet, relaySend, _fanOut, _dbg, _groupLive, _retryStore } = D;
    const myId = 'me', myName = 'Me', myPubB64 = 'my-key', correctedNow = () => 2000;
    let _lastSendTs = 1000;
    ${fragment('  async function sendSignal(', '  let _prevConnState')}
    return sendSignal(data, contact, undefined, undefined);
  `);
  return { D, dc, send: (target = contact, signal = vote) => run(D, target, signal) };
}

describe('poll vote sending', () => {
  it('delivers via the encrypted relay when the peer is offline', async () => {
    const { D, dc, send } = senderWorld(false);
    expect(await send()).toBe(true);
    expect(dc.send).not.toHaveBeenCalled();
    expect(D.encryptFor).toHaveBeenCalledWith(JSON.stringify(vote), contact.pubB64);
    expect(D.relaySend).toHaveBeenCalledWith(contact.id,
      expect.objectContaining({ payload: 'ciphertext', isSignal: true }), contact.pubB64, undefined, true, undefined, undefined);
    expect(D._mutationAck.expect).not.toHaveBeenCalled();
    expect(D._fanOut).toHaveBeenCalled();
  });

  it('uses the live DataChannel as the fast path and still relays for offline delivery', async () => {
    const { D, dc, send } = senderWorld(true);
    expect(await send()).toBe(true);
    expect(dc.send).toHaveBeenCalledWith(JSON.stringify(vote));
    expect(D.relaySend).toHaveBeenCalled();
  });

  it('refuses group contacts (group votes use the group-polls module)', async () => {
    const { D, dc, send } = senderWorld(true);
    const group = { ...contact, isGroup: true, members: [] };
    expect(await send(group)).toBe(false);
    expect(dc.send).not.toHaveBeenCalled();
    expect(D.relaySend).not.toHaveBeenCalled();
  });
});

function receiverWorld() {
  const pollText = JSON.stringify({
    type: 'poll', pollId: 'alice:poll:1000', question: 'q?',
    options: [{ text: 'a', votes: ['alice'] }, { text: 'b', votes: [] }], creator: 'alice',
  });
  let records = [
    { msgId: 'alice:1000', contactId: 'alice', text: pollText, isPoll: true, deleted: false, mine: false },
    { msgId: 'alice:2000', contactId: 'alice', text: 'plain', deleted: false, mine: false },
  ];
  const D = {
    _replyDrafts: {}, _replyTo: null, _messageActions: new WeakMap(), _persistReplyDrafts: vi.fn(),
    _clearReply: vi.fn(), _renderReplyPreview: vi.fn(), broadcastToTabs: vi.fn(),
    dbGet: vi.fn(async (_store, id) => { const r = records.find(r => r.msgId === id); return r ? structuredClone(r) : undefined; }),
    dbGetAll: vi.fn(async () => structuredClone(records)),
    dbPut: vi.fn(async (_store, value) => {
      const i = records.findIndex(r => r.msgId === value.msgId);
      if (i >= 0) records[i] = structuredClone(value); else records.push(structuredClone(value));
      return true;
    }),
    document: { querySelector: vi.fn(() => null) },
    safeSetHTML: vi.fn(), _safeAppend: vi.fn(), _safeReplace: vi.fn(), _dbg: vi.fn(),
    safeMsgId: id => typeof id === 'string' ? id.replace(/[^a-zA-Z0-9+/=:_-]/g, '').slice(0, 64) : '',
    t: key => key, esc: text => text, renderLinks: text => text, renderMarkdown: text => text,
    renderReactions: () => 'reaction',
    repaintPoll: vi.fn(),
    applyPollVote,
  };
  const receive = new AsyncFunction('D', 'signal', 'ackOut', `
    const _ac = new AbortController(), _contactList = null, _expiry = null;
    const { _replyDrafts, _replyTo, _messageActions, _persistReplyDrafts, _clearReply, _renderReplyPreview,
      dbGet, dbGetAll, dbPut, document, safeSetHTML, _safeAppend, _safeReplace, _dbg, broadcastToTabs,
      safeMsgId, t, esc, renderLinks, renderMarkdown, renderReactions, repaintPoll, applyPollVote } = D;
    const myId = 'me', _selectedMsgs = new Set(), contactId = 'alice', contact = { id: contactId, pubB64: 'alice-key' }, member = contact;
    const _applyPollVote = (c, p, o, s) => applyPollVote({ dbGetAll: D.dbGetAll, dbPut: D.dbPut, repaintPoll: D.repaintPoll }, c, p, o, s);
    const _peerPub = 'alice-key', peerPub = _peerPub;
    const msg = { isSignal: true, payload: {}, from: 'alice' };
    const decryptFrom = async () => JSON.stringify(signal);
    ${fragment('  function paintMessageChange(', '  async function changeMessage(')}
    ${fragment('    // v3.6: Encrypted signal (edit/delete)', '    // SECURITY (removed)')}
  `);
  return { D, receive: signal => receive(D, signal, {}), poll: () => JSON.parse(records[0].text), records: () => records };
}

describe('poll vote receiving over the encrypted signal path', () => {
  it('applies the vote under the authenticated contact id and repaints', async () => {
    const w = receiverWorld();
    await w.receive({ type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 1, userId: 'mallory' });
    const poll = w.poll();
    expect(poll.options[0].votes).toEqual([]);
    expect(poll.options[1].votes).toEqual(['alice']);
    expect(w.D.repaintPoll).toHaveBeenCalledWith('alice', poll, 'alice:1000');
  });

  it('is idempotent when the same vote arrives twice (DC + relay)', async () => {
    const w = receiverWorld();
    await w.receive({ type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 0 });
    await w.receive({ type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 0 });
    expect(w.poll().options[0].votes).toEqual(['alice']);
  });

  it.each([
    ['unknown pollId', { type: 'poll_vote', pollId: 'alice:poll:9999', optionIndex: 1 }],
    ['out-of-range optionIndex', { type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 5 }],
    ['negative optionIndex', { type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: -1 }],
    ['fractional optionIndex', { type: 'poll_vote', pollId: 'alice:poll:1000', optionIndex: 0.5 }],
    ['missing pollId', { type: 'poll_vote', optionIndex: 1 }],
  ])('changes nothing for %s', async (_name, signal) => {
    const w = receiverWorld();
    const before = JSON.stringify(w.records());
    await w.receive(signal);
    expect(JSON.stringify(w.records())).toBe(before);
    expect(w.D.repaintPoll).not.toHaveBeenCalled();
  });
});
