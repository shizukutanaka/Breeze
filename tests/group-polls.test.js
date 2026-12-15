import { describe, it, expect, vi } from 'vitest';
import { createGroupPolls, GROUP_POLL_CAP } from '../src/app/group-polls.js';

const group = { id: 'g_test', isGroup: true, members: [{ id: 'alice' }, { id: 'bob', caps: [GROUP_POLL_CAP, 'group-author-sig-v1'] }] };
const fields = { question: 'Lunch?', options: ['Soup', 'Salad'] };
function harness(contact = group) {
  const messages = new Map();
  let time = 99;
  const D = {
    dbGet: async (store, id) => structuredClone(store === 'contacts' ? contact : messages.get(id)),
    dbPut: vi.fn(async (store, record) => {
      if (store === 'messages') messages.set(record.msgId, structuredClone(record));
      return true;
    }),
    activeId: () => group.id, accountId: () => 'alice', name: () => 'Alice',
    nextTs: () => ++time, now: () => time, lock: (_, work) => work(),
    permit: async () => true, isGroupAdmin: () => false,
    prepare: async (_, wire, ts) => ({ wire, meta: { msgId: 'alice:' + ts, ts } }),
    transport: vi.fn(async () => ({ status: 'deposited', pending: [] })), updateMsgStatus: vi.fn(), appendMsg: vi.fn(),
    renderContacts: vi.fn(), repaintPoll: vi.fn(), showToast: vi.fn(), t: k => k, dbg: vi.fn(),
  };
  const polls = createGroupPolls(D);
  const author = { verified: true, kind: GROUP_POLL_CAP, commit: vi.fn(async record => { if (record) await D.dbPut('messages', record); }) };
  const receive = (data, ts = 105, id = 'bob', ack = {}) => polls.receive(
    JSON.stringify({ gpoll: { groupId: group.id, ts, ...data } }), group, { id }, { msgId: id + ':' + ts, ts }, author, ack);
  return { D, messages, polls, author, receive };
}

describe('group poll delivery', () => {
  it('stays in the original conversation when selection changes during policy checks', async () => {
    const { D, polls, messages } = harness();
    D.permit = async () => { D.activeId = () => 'other'; return true; };
    expect(await polls.send(group.id, fields.question, fields.options)).toBe(true);
    expect(D.appendMsg).not.toHaveBeenCalled();
    expect(messages.get('alice:100')).toMatchObject({ contactId: group.id, isPoll: true });
    const [dest, wire, ts, id, , , , requireAck] = D.transport.mock.calls[0];
    expect([dest.id, ts, id, requireAck]).toEqual([group.id, 100, 'alice:100', true]);
    expect(JSON.parse(wire).gpoll).toEqual({ ...fields, groupId: group.id, ts });
  });

  it('re-encrypts a retry at the current key position but keeps the logical ID and group', async () => {
    const { D, polls, messages } = harness();
    D.transport.mockRejectedValueOnce(new Error('offline'));
    expect(await polls.send(group.id, fields.question, fields.options)).toBe(false);
    expect(D.appendMsg.mock.calls[0][5].pendingPoll).toBe(true);
    expect(D.updateMsgStatus).toHaveBeenCalledWith(100, 'failed', group.id, 'alice:100');
    const retry = messages.get('alice:100');
    expect(await polls.send('g_other', null, null, retry)).toBe(false);
    expect(await polls.send(group.id, null, null, retry)).toBe(true);
    expect(D.transport).toHaveBeenCalledTimes(2);
    expect(D.transport.mock.calls[1][8]).toBeUndefined();
    expect(D.transport.mock.calls[1][9]).toEqual({ kind: GROUP_POLL_CAP, redistribute: true, report: true });
    expect(D.transport.mock.calls[1].slice(1, 4)).toEqual(D.transport.mock.calls[0].slice(1, 4));
    expect(D.updateMsgStatus).toHaveBeenLastCalledWith(100, 'deposited', group.id, 'alice:100', undefined, { status: 'deposited', pending: [] });
    expect(messages.size).toBe(1);
  });

  it('keeps a partially confirmed question retryable with only the missing recipients', async () => {
    const { D, polls, messages } = harness({ ...group, members: [...group.members, { ...group.members[1], id: 'cara' }] });
    const result = { status: 'failed', pending: ['cara'] };
    D.transport.mockResolvedValueOnce(result);
    expect(await polls.send(group.id, fields.question, fields.options)).toBe(false);
    expect(D.updateMsgStatus).toHaveBeenCalledWith(100, 'failed', group.id, 'alice:100', undefined, result);
    const original = messages.get('alice:100');
    expect(original.groupPending).toEqual(['bob', 'cara']);
    expect(await polls.send(group.id, null, null, { ...original, groupPending: result.pending })).toBe(true);
    expect(D.transport.mock.calls[1][5].groupPending).toEqual(['cara']);
    expect(messages.size).toBe(1);
  });

  it.each([undefined, [], ['group-author-sig-v1'], [GROUP_POLL_CAP]])('blocks a mixed roster before posting or voting: %j', async caps => {
    const { D, polls, receive } = harness({ ...group, members: [...group.members, { id: 'legacy', caps }] });
    await receive(fields);
    expect(await polls.send(group.id, fields.question, fields.options)).toBe(false);
    expect(await polls.vote(group.id, 'bob:105', 0)).toBe(false);
    expect(D.showToast).toHaveBeenCalledWith(expect.stringContaining('legacy'), 'error');
    expect(D.transport).not.toHaveBeenCalled();
    expect(D.appendMsg).not.toHaveBeenCalled();
  });

  it('rejects unsigned, untyped and malformed poll content without acknowledging or changing any vote', async () => {
    const { messages, receive, author } = harness();
    const poll = await receive(fields, 100);
    author.commit.mockClear();
    for (const patch of [{ verified: false }, { verified: true, kind: undefined }]) {
      Object.assign(author, patch);
      const ack = {};
      await receive(fields, 101, 'bob', ack);
      await receive({ pollId: poll.pollId, optionIndex: 1 }, 102, 'bob', ack);
      expect(ack.stored).toBeUndefined();
    }
    author.kind = GROUP_POLL_CAP;
    await receive({ question: 'bad', options: [] });
    expect(author.commit).not.toHaveBeenCalled();
    expect(messages.size).toBe(1);
  });

  it.each([{ blocked: true }, { kicked: true }, { announceOnly: true }, { members: [] }, { isGroup: false }])(
    'does not create a local success for a disallowed group: %j', async extra => {
      const { D, polls, messages } = harness({ ...group, ...extra });
      expect(await polls.send(group.id, fields.question, fields.options)).toBe(false);
      expect(messages.size).toBe(0);
      expect(D.transport).not.toHaveBeenCalled();
    });

  it('rejects invalid choices and refuses to paint an unconfirmed vote', async () => {
    const { D, polls, messages, receive } = harness();
    await receive(fields);
    for (const index of [-1, 2, 0.5, '1']) expect(await polls.vote(group.id, 'bob:105', index)).toBe(false);
    expect(D.transport).not.toHaveBeenCalled();
    D.transport.mockResolvedValue(false);
    expect(await polls.vote(group.id, 'bob:105', 0)).toBe(false);
    expect(D.repaintPoll).not.toHaveBeenCalled();
    expect(JSON.parse(messages.get('bob:105').text).options[0].votes).toEqual([]);
  });

  it('binds creator, voter, timestamp and conversation; ignores claimed tallies and stale choices', async () => {
    const { messages, receive, author } = harness();
    const ack = {};
    const poll = await receive({ ...fields, creator: 'fake', votes: ['fake'] }, 100, 'alice', ack);
    expect(ack.stored).toBe(true);
    expect(poll.creator).toBe('alice');
    const vote = { pollId: poll.pollId, optionIndex: 0, userId: 'fake' };
    await receive(vote, 101);
    await receive({ ...vote, optionIndex: 1 }, 103);
    await receive(vote, 102);
    expect(messages.size).toBe(1);
    expect(JSON.parse(messages.get('alice:100').text).options.map(o => o.votes)).toEqual([[], ['bob']]);
    author.commit.mockClear();
    for (const patch of [{ groupId: 'g_else' }, { ts: 2 }, { optionIndex: 2 }, { pollId: 'unknown' }]) await receive({ ...vote, ...patch });
    const original = messages.get(poll.pollId);
    for (const patch of [{ contactId: 'g_else' }, { deleted: true }, { disappearAt: 1 }, { isPoll: false }]) {
      messages.set(poll.pollId, { ...original, ...patch });
      await receive(vote);
    }
    expect(author.commit).not.toHaveBeenCalled();
  });
});
