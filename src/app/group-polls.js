import { encodeExpiry, expired } from './disappearing.js';
import { GROUP_AUTHOR_CAP } from './group-author.js';

export const GROUP_POLL_CAP = 'group-poll-v1';

const label = value => typeof value === 'string' && value.trim() && value.length <= 200;
function validQuestion(question, options) {
  return label(question) && Array.isArray(options) && options.length >= 2 && options.length <= 20 && options.every(label);
}

// Only the question and option labels travel with a new poll. Derive the
// creator and the shared message id from the group delivery, never the body.
function newPoll(creator, ts, question, options) {
  return { type: 'poll', pollId: creator + ':' + ts, creator, question, options: options.map(text => ({ text, votes: [] })) };
}

function wire(groupId, ts, fields) {
  return JSON.stringify({ gpoll: { groupId, ts, ...fields } });
}

export function createGroupPolls(D) {
  const sending = new Set();
  const fail = (key = 'toastSendFail') => { D.showToast(D.t(key), 'error'); return false; };

  async function destination(id) {
    const group = await D.dbGet('contacts', id);
    if (!group?.isGroup || group.blocked || group.kicked || !group.members?.some(m => m.id !== D.accountId())) return fail();
    if (group.announceOnly && !D.isGroupAdmin(group)) return fail('toastAnnounceOnlySend');
    if (!await D.permit(group)) return fail('cvBlocked');
    const unsupported = group.members.filter(m => m.id !== D.accountId() &&
      (!Array.isArray(m.caps) || !m.caps.includes(GROUP_POLL_CAP) || !m.caps.includes(GROUP_AUTHOR_CAP)));
    if (unsupported.length) {
      const names = unsupported.map(m => m.name || m.id).join(', ');
      D.showToast(D.t('menuPoll') + ' — ' + D.t('secNotAvail') + ': ' + names, 'error');
      return false;
    }
    return group;
  }

  function deliver(group, payload, meta, live, retry = false) {
    return D.transport(group, payload, meta.ts, meta.msgId, null, meta, live, true, undefined,
      { kind: GROUP_POLL_CAP, redistribute: retry, report: true });
  }

  async function send(groupId, question, options, retry) {
    const ts = retry?.ts ?? D.nextTs();
    const msgId = D.accountId() + ':' + ts;
    if (sending.has(msgId)) return false;
    sending.add(msgId);
    let pending = false;
    try {
      const group = await destination(groupId);
      if (!group) return false;
      if (retry) {
        if (!retry.isPoll || !retry.mine || !retry.failed || retry.deleted || retry.contactId !== groupId ||
            retry.msgId !== msgId || expired(retry, D.now())) return false;
        const saved = JSON.parse(retry.text);
        question = saved.question;
        options = saved.options.map(o => o.text);
      }
      if (!validQuestion(question, options)) return fail('uiUsagePoll');
      const poll = newPoll(D.accountId(), ts, question, options);
      const body = wire(groupId, ts, { question, options });
      const prepared = retry ? { meta: retry, wire: encodeExpiry(body, retry, 'text') } : await D.prepare(group, body, ts);
      const meta = { ...prepared.meta, msgId, senderName: D.name(), failed: true };
      const record = retry || { ...meta, contactId: groupId, mine: true, isPoll: true, text: JSON.stringify(poll) };
      if (!retry) {
        record.groupPending = group.members.filter(m => m.id !== D.accountId()).map(m => m.id);
        if (!await D.dbPut('messages', record)) return fail();
        pending = true;
        if (D.activeId() === groupId) D.appendMsg(null, true, ts, null, null, { ...meta, poll, pendingPoll: true });
        const stored = await D.dbGet('contacts', groupId);
        if (stored && !(stored.lastMsgAt > ts)) {
          stored.lastMsg = '📊 ' + question.slice(0, 30);
          stored.lastMsgAt = ts;
          stored.lastMsgSender = D.name();
          stored.lastDisappearAt = meta.disappearAt;
          await D.dbPut('contacts', stored);
        }
        D.renderContacts();
      }
      // Keep the logical ID and expiry, not a ciphertext from a potentially obsolete epoch.
      const result = await deliver(group, prepared.wire, record, () => !expired(meta, D.now()), !!retry);
      const status = result === true ? 'deposited' : result?.status || 'failed';
      await D.lock(msgId, () => D.updateMsgStatus(ts, status, groupId, msgId, undefined, result || {}));
      return status !== 'failed' || fail('sendFailed');
    } catch (e) {
      D.dbg(e, 'group-poll');
      if (pending) await D.updateMsgStatus(ts, 'failed', groupId, msgId);
      return fail();
    }
    finally { sending.delete(msgId); }
  }

  async function target(groupId, pollId, optionIndex) {
    if (typeof pollId !== 'string' || !pollId || pollId.length > 64 || !Number.isInteger(optionIndex) || optionIndex < 0) return;
    const record = await D.dbGet('messages', pollId);
    if (!record?.isPoll || record.contactId !== groupId || record.deleted || expired(record, D.now())) return;
    let poll;
    try { poll = JSON.parse(record.text); } catch { return; }
    if (poll?.pollId !== pollId || !Array.isArray(poll.options) || !poll.options[optionIndex] ||
        poll.options.length > 20 || !poll.options.every(o => Array.isArray(o?.votes))) return;
    return { record, poll };
  }

  // Serialize read/modify/write across voters (including another tab), and
  // ignore delayed copies of a previous choice from the same account.
  function applyVote(groupId, pollId, optionIndex, voter, ts, author) {
    return D.lock(pollId, async () => {
      const current = await target(groupId, pollId, optionIndex);
      if (!current) return false;
      const { record, poll } = current;
      if (poll.votedAt?.[voter] >= ts) {
        if (author) await author.commit(null);
        return true;
      }
      poll.votedAt = { ...poll.votedAt, [voter]: ts };
      for (const o of poll.options) o.votes = o.votes.filter(v => v !== voter);
      poll.options[optionIndex].votes.push(voter);
      record.text = JSON.stringify(poll);
      if (author) await author.commit(record, { mutation: true });
      else if (!await D.dbPut('messages', record)) return false;
      D.repaintPoll(groupId, poll, pollId);
      return true;
    });
  }

  async function vote(groupId, pollId, optionIndex) {
    const ts = D.nextTs();
    try {
      const group = await destination(groupId);
      if (!group) return false;
      const current = await target(groupId, pollId, optionIndex);
      if (!current || current.record.failed) return false;
      const body = wire(groupId, ts, { pollId, optionIndex });
      const { wire: payload, meta } = await D.prepare(group, body, ts);
      const result = await deliver(group, payload, meta, () => !expired(current.record, D.now()));
      if (!result || result.status === 'failed') return fail();
      return await applyVote(groupId, pollId, optionIndex, D.accountId(), ts) || fail();
    } catch (e) { D.dbg(e, 'group-vote'); return fail(); }
  }

  async function receive(text, group, member, meta, author, ackOut) {
    if (!author?.verified || author.kind !== GROUP_POLL_CAP) return;
    let data;
    try { data = JSON.parse(text).gpoll; } catch { return; }
    if (!data || data.groupId !== group.id || data.ts !== meta.ts || !Number.isSafeInteger(data.ts)) return;
    if (data.pollId !== undefined) {
      if (typeof data.pollId !== 'string' || data.pollId.length > 64) return;
      const applied = await applyVote(group.id, data.pollId, data.optionIndex, member.id, data.ts, author);
      if (applied && ackOut) ackOut.stored = true;
      return;
    }
    if (!validQuestion(data.question, data.options)) return;
    const poll = newPoll(member.id, data.ts, data.question, data.options);
    await author.commit({ ...meta, contactId: group.id, text: JSON.stringify(poll), mine: false, isPoll: true });
    if (ackOut) ackOut.stored = true;
    return poll;
  }

  return { send, receive, vote };
}

export function sizePollBars(bubble) {
  for (const bar of bubble.querySelectorAll('.poll-bar')) bar.style.width = Number(bar.dataset.pct) + '%';
}

export function renderPollHtml(poll, msgId, myId, esc, t) {
  // Cap to 20 options (prevent DOM bloat from a crafted poll with thousands of options)
  const safeOptions = (Array.isArray(poll.options) ? poll.options : []).slice(0, 20);
  const totalVotes = safeOptions.reduce((s, o) => s + (Array.isArray(o.votes) ? o.votes.length : 0), 0);
  let html = `<div class="poll-card"><div class="poll-q">📊 ${esc(String(poll.question || '').slice(0, 200))}</div>`;
  safeOptions.forEach((opt, i) => {
    const safeVotes = Array.isArray(opt.votes) ? opt.votes : [];
    const pct = totalVotes > 0 ? Math.round(safeVotes.length / totalVotes * 100) : 0;
    const voted = safeVotes.includes(myId);
    html += `<div class="poll-opt${voted ? ' voted' : ''}" data-action="vote" role="button" tabindex="0" data-msgid="${esc(msgId)}" data-idx="${i}">
      <span class="i-flex1">${esc(String(opt.text || '').slice(0, 200))}</span>
      <div class="i-flex2"><div class="poll-bar" data-pct="${pct}"></div></div>
      <span class="poll-pct">${pct}%</span>
      <span class="poll-pct">${safeVotes.length}</span>
    </div>`;
  });
  html += `<div class="i-tiny-meta">${esc(t('pollVotes', totalVotes))}</div></div>`;
  return html;
}
