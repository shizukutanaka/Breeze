import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as outbox from '../src/app/outbox.js';
import { applyPollVote } from '../src/app/poll-vote.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const slice = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const peer = { id: 'alice', pubB64: 'alice-key' };
const poll = (extra = {}) => ({ msgId: 'self:1000', contactId: 'alice', isPoll: true,
  text: JSON.stringify({ pollId: 'poll-1', options: [{ votes: ['alice'] }, { votes: [] }] }), ...extra });
const group = { id: 'g_one', isGroup: true, members: [peer] };

function pollWorld(records, contacts = [peer, group], putResult = true) {
  const D = {
    dbGetAll: vi.fn(async () => structuredClone(records)),
    dbGet: vi.fn(async (_s, id) => contacts.find(c => c.id === id)),
    dbPut: vi.fn(async () => putResult), document: { querySelector: vi.fn(() => ({ querySelector: () => ({}) })) },
    activeContact: peer, safeMsgId: id => id, _safeReplace: vi.fn(), renderPollHtml: vi.fn(() => 'poll'), _applyPollVoteModule: applyPollVote,
  };
  const run = new AsyncFunction('D', 'msg', 'contact',
    'const { dbGetAll, dbGet, dbPut, document, activeContact, safeMsgId, _safeReplace, renderPollHtml, _applyPollVoteModule } = D;\n' +
    slice('function repaintPoll(', 'function renderPollHtml(') +
    slice("if (msg.type === 'poll_vote') {", '// v3 Peer Relay'));
  return { D, vote: (extra = {}) => run(D, { type: 'poll_vote', pollId: 'poll-1', optionIndex: 1, userId: 'forged', ...extra }, peer) };
}

describe('direct poll vote conversation and membership binding', () => {
  it('skips a foreign poll with the same id and updates only this conversation using authenticated identity', async () => {
    const w = pollWorld([poll({ contactId: 'bob', msgId: 'foreign' }), poll()]);
    await w.vote();
    expect(w.D.dbPut).toHaveBeenCalledTimes(1);
    const saved = w.D.dbPut.mock.calls[0][1];
    expect(saved.contactId).toBe('alice');
    expect(JSON.parse(saved.text).options.map(o => o.votes)).toEqual([[], ['alice']]);
    expect(w.D._safeReplace).toHaveBeenCalledTimes(1);
  });
  it('saves a vote without repainting a different conversation', async () => {
    const w = pollWorld([poll()]);
    w.D.activeContact = group;
    await w.vote();
    expect(w.D.dbPut).toHaveBeenCalledOnce();
    expect(w.D.document.querySelector).not.toHaveBeenCalled();
  });
  it('does not let a direct-conversation vote target a group even when the peer is a group member', async () => {
    for (const g of [group, { ...group, members: [] }, { ...group, kicked: true }]) {
      const w = pollWorld([poll({ contactId: 'g_one' })], [peer, g]);
      await w.vote();
      expect(w.D.dbPut).not.toHaveBeenCalled();
      expect(w.D._safeReplace).not.toHaveBeenCalled();
    }
  });
  it('ignores foreign, deleted, missing and malformed polls without touching DOM', async () => {
    for (const records of [[], [poll({ contactId: 'bob' })], [poll({ deleted: true })], [poll({ text: '{' })], [poll({ text: 'null' })]]) {
      const w = pollWorld(records); await w.vote();
      expect(w.D.dbPut).not.toHaveBeenCalled();
      expect(w.D.document.querySelector).not.toHaveBeenCalled();
    }
  });
  it.each([-1, 2, 0.5, '1', null])('leaves an existing vote unchanged for invalid option %j', async optionIndex => {
    const w = pollWorld([poll()]); await w.vote({ optionIndex });
    expect(w.D.dbPut).not.toHaveBeenCalled();
    expect(w.D._safeReplace).not.toHaveBeenCalled();
  });
  it('rechecks contact admission and refuses blocked, absent or replaced contact keys', async () => {
    for (const contacts of [[], [{ ...peer, blocked: true }], [{ ...peer, pubB64: 'changed' }]]) {
      const w = pollWorld([poll()], contacts); await w.vote();
      expect(w.D.dbPut).not.toHaveBeenCalled();
    }
  });
  it('does not paint a vote when storage fails', async () => {
    const w = pollWorld([poll()], [peer], false); await w.vote();
    expect(w.D._safeReplace).not.toHaveBeenCalled();
    w.D.dbGet.mockRejectedValueOnce(Error('store unavailable'));
    await expect(w.vote()).rejects.toThrow('store unavailable');
  });
});

function forwardWorld({ confirmed = true, saved = true, encrypted = 'cipher', targets = [{ id: 'bob', pubB64: 'bob-key' }], lastTs = 999 } = {}) {
  const records = [], toasts = [];
  const D = {
    targets, msg: { msgId: 'alice:1', contactId: 'alice', text: 'forward me' }, encryptFor: vi.fn(async () => encrypted),
    dbGet: vi.fn(async () => ({ ...D.msg })), _ac: new AbortController(),
    correctedNow: () => 1000, myId: 'self', myPubB64: 'self-key', myName: 'Me',
    dbPut: vi.fn(async (store, value) => { if (store === 'messages') records.push(structuredClone(value)); return saved; }),
    relaySend: vi.fn(async () => confirmed), showToast: (...a) => toasts.push(a),
    t: (key, ...args) => args.length ? key + ':' + args.join(',') : key,
    renderContacts: vi.fn(), _dbg: vi.fn(),
  };
  // Select the forwarding callback rather than any earlier "let sent" helper.
  const start = html.indexOf('      const source = await dbGet(', html.indexOf('// Multi-forward'));
  const body = html.slice(start, html.indexOf('      renderContacts();', start));
  const send = new AsyncFunction('D', 'lastTs',
    'const { targets, msg, encryptFor, correctedNow, myId, myPubB64, myName, dbGet, dbPut, relaySend, showToast, t, _dbg, _ac } = D; let _lastSendTs = lastTs;\n' + body + '\nreturn _lastSendTs;');
  return { D, records, toasts, send: () => send(D, lastTs) };
}

describe('forward identity and confirmation', () => {
  it.each([null, { deleted: true }, { text: 'updated' }, { contactId: 'other' }, { disappearAt: 1000 }])(
    'rejects a stale picker before encrypting or saving: %j', async change => {
      const w = forwardWorld();
      w.D.dbGet.mockResolvedValue(change && { ...w.D.msg, ...change });
      await w.send();
      expect(w.D.dbGet).toHaveBeenCalledWith('messages', 'alice:1');
      expect(w.D.encryptFor).not.toHaveBeenCalled();
      expect(w.D.dbPut).not.toHaveBeenCalled();
      expect(w.toasts).toEqual([['toastFwdFail', 'error']]);
    });
  it('matches receiver-derived ids, uses monotonic timestamps and requests explicit deposit ACKs', async () => {
    const w = forwardWorld({ targets: [{ id: 'bob', pubB64: 'bob-key' }, { id: 'carol', pubB64: 'carol-key' }] });
    expect(await w.send()).toBe(1001);
    expect(w.records.map(m => m.msgId)).toEqual(['self:1000', 'self:1001']);
    for (const [i, call] of w.D.relaySend.mock.calls.entries()) {
      expect(call[1].msgId).toBe('self:' + call[1].ts);
      expect(call[1].msgId).toBe(w.records[i].msgId);
      expect(call[4]).toBe(true);
    }
    expect(w.toasts).toEqual([['toastFwdTo:2', 'success']]);
  });
  it.each([false, undefined, null])('never counts an unconfirmed result (%j)', async confirmed => {
    const w = forwardWorld(); w.D.relaySend.mockResolvedValue(confirmed);
    await w.send(); expect(w.toasts).toEqual([['toastFwdFail', 'error']]);
  });
  it('counts only the confirmed subset of a multi-forward', async () => {
    const w = forwardWorld({ targets: [{ id: 'bob' }, { id: 'carol' }] });
    w.D.relaySend.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await w.send(); expect(w.toasts).toEqual([['toastFwdTo:1', 'success']]);
  });
  it('does not send or claim success after encryption/persistence failure or empty selection', async () => {
    for (const opts of [{ encrypted: null }, { saved: false }, { targets: [] }]) {
      const w = forwardWorld(opts); await w.send();
      expect(w.D.relaySend).not.toHaveBeenCalled();
      expect(w.toasts).toEqual([['toastFwdFail', 'error']]);
    }
  });
  it('handles a transport exception without claiming success', async () => {
    const w = forwardWorld(); w.D.relaySend.mockRejectedValue(Error('network'));
    await w.send(); expect(w.toasts).toEqual([['toastFwdFail', 'error']]);
  });
});

describe('relay confirmation policy', () => {
  const relaySource = slice('  async function relaySend(', '  function scheduleRetry()');
  async function deposit({ mode, ack, requireAck }) {
    const home = mode === 'fanout' ? 'remote' : 'origin';
    const D = {
      API: '/api', correctedNow: () => 1000, _deviceRevocation: { allowed: async () => true },
      window: { __breezeOutbox: outbox },
      _settings: {}, _isOffline: false, _dbg: vi.fn(), _queueRelaySend: vi.fn(),
      _contactVerify: null, _retryStore: { guard: () => () => true, retryPolicy: async () => 'send' },
      dbGet: async () => null, _resolveHomeCandidates: async () => ({ homes: [home, 'backup'], fan: 1 }),
      _buildWire: async () => ({ sv: 2 }), isOriginRelay: entry => entry === 'origin',
      _depositCopy: async () => ({ ok: true, ack, withheld: false }), _noteQuota: vi.fn(),
      _noteRelayFailover: vi.fn(), updateMsgStatus: vi.fn(), scheduleRetry: vi.fn(),
      postAPIRaw: async () => ({ ok: mode !== 'failover', status: 503, json: async () => ({ ack }) }),
    };
    return new Function('D', 'requireAck', 'const { ' + Object.keys(D).join(',') + ' } = D;\n' + relaySource +
      '\nreturn relaySend("bob", { ts: 1000, from: "self" }, "bob-key", undefined, requireAck);')(D, requireAck);
  }
  it.each(['fanout', 'origin', 'failover'])('%s requires explicit ack for forwards, retaining existing caller semantics', async mode => {
    expect(await deposit({ mode, ack: false, requireAck: true })).toBe(false);
    expect(await deposit({ mode, ack: 1234, requireAck: true })).toBe(true);
    if (mode !== 'origin') expect(await deposit({ mode, ack: false, requireAck: false })).toBe(true);
  });
});
