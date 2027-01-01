// 1:1 poll-vote application, extracted from index.html for the line ceiling.
// One validation and voter-attribution authority, shared by the DataChannel
// poll_vote handler and the encrypted-signal poll_vote handler in index.html:
// the vote is attributed to the authenticated contact, never a claimed id.
export async function applyPollVote({ dbGetAll, dbPut, repaintPoll }, contact, pollId, optionIndex, signal) {
  const allMsgs = await dbGetAll('messages');
  for (const pollMsg of allMsgs) {
    if (!pollMsg.isPoll || pollMsg.deleted || pollMsg.contactId !== contact.id) continue;
    let poll; try { poll = JSON.parse(pollMsg.text); } catch { continue; }
    if (poll?.pollId !== pollId || !Array.isArray(poll.options) || !poll.options[optionIndex] || !poll.options.every(o => o && Array.isArray(o.votes))) continue;
    const voterId = contact.id;
    for (const opt of poll.options) opt.votes = opt.votes.filter(v => v !== voterId);
    poll.options[optionIndex].votes.push(voterId);
    pollMsg.text = JSON.stringify(poll);
    if (!await dbPut('messages', pollMsg, undefined, signal)) return false;
    repaintPoll(contact.id, poll, pollMsg.msgId);
    return true;
  }
  return false;
}
