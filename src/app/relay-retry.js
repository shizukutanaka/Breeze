// Keep one additional batch for edits and deletes, never ordinary traffic.
const batchSize = 50;

// A restored relay queue can be open in multiple tabs. Serialize attempts
// separately from short storage edits so a slow relay never blocks new saves.
export function createRelayRetryStore({ queue, read, write, readFailed, writeFailed, lock, active, log, contact, message, notify, onFull }) {
  let known = new Set();
  // Invalidate work already waiting on a direct ACK or a relay response.
  // Unblocking allows new sends, never the previous generation.
  const generations = new Map();
  function guard(id, allowed, mailbox = id) {
    const generation = generations.get(id), device = generations.get(mailbox);
    return () => active() && generations.get(id) === generation && generations.get(mailbox) === device && (!allowed || allowed());
  }

  // Linked mailboxes don't have contact records. Older edits still name
  // their conversation, including on copies for a peer's other devices.
  const recipient = item => item.recipientId || (!item.payload?.selfSync && !item.payload?.groupId && item.edit?.contactId) || item.to;
  async function retryPolicy(item, verify) {
    for (const id of new Set([item.to, recipient(item)])) {
      const c = await contact(id);
      if (c === null) return 'defer'; // storage unavailable; don't spend an attempt
      if (c?.blocked || (id === item.to && item.sealPub && c?.pubB64 && c.pubB64 !== item.sealPub)) return 'discard';
      if (c && verify && !await verify.permit(c)) return 'defer';
    }
    return 'send';
  }
  const same = (a, b) => a?.payload && b?.payload && a.to === b.to &&
    a.payload.from === b.payload.from && a.payload.groupId === b.payload.groupId &&
    !!a.payload.isGroupSK === !!b.payload.isGroupSK && !!a.payload.selfSync === !!b.payload.selfSync &&
    a.payload.ts === b.payload.ts && a.payload.payload === b.payload.payload;

  function restore(items, persisted = true) {
    for (const item of items) {
      if (!item?.to || !item.payload || queue.some(other => same(item, other))) continue;
      if (!Number.isInteger(item.attempts) || item.attempts < 0) item.attempts = 0;
      queue.push(item);
      if (persisted) known.add(item);
    }
  }

  function reconcile(saved) {
    const removed = [...known].filter(item => !queue.includes(item));
    // Retire other tabs' completed or superseded copies without touching
    // unsaved additions or marking those remote removals as local changes.
    removeLocal(item => {
      if (!known.has(item) || saved.some(other => same(item, other))) return false;
      known.delete(item);
      return true;
    });
    restore(saved.filter(item => !removed.some(other => same(item, other))));
  }

  // Under the store lock, use the committed revision, not the order of
  // network failures. A delete still needs delivery after history is cleared.
  async function stage(item, mutation, current) {
    const { msgId, contactId } = mutation || {};
    const reserved = msgId && (item.edit || mutation.type === 'delete');
    const stored = reserved ? await message(msgId) : undefined;
    if (!active() || !current()) return false;
    let discard;
    if (stored?.mine && stored.contactId === contactId) {
      if (item.edit && (stored.deleted || stored.editId !== item.edit.editId)) return false;
      discard = other => other?.edit?.msgId === msgId && (other.edit.contactId ?? other.to) === contactId &&
        (stored.deleted || other.edit.editId !== stored.editId);
      removeLocal(discard);
    }
    if (queue.some(other => same(item, other))) return { discard };
    if (queue.length >= (reserved ? 2 * batchSize : batchSize)) {
      onFull?.();
      return false;
    }
    queue.push(item);
    return { discard };
  }

  // Commit only our changes; another tab may have added or finished work.
  async function commit({ changed, discard, prepare }) {
    try {
      return await lock('store', async () => {
        if (!active()) return false;
        let saved;
        if (prepare) {
          // Count the shared backlog, not a stale tab's local snapshot.
          saved = await read();
          if (!active()) return false;
          if (saved === undefined || Array.isArray(saved)) reconcile(saved || []);
          const staged = await prepare();
          if (!staged || !active()) return false;
          discard = staged.discard;
        }
        const current = new Set(queue);
        const hold = changed?.notBefore > Date.now() && current.has(changed);
        const removed = [...known].filter(item => !current.has(item) || (item === changed && !hold));
        const added = queue.filter(item => !known.has(item) || item === changed);
        if (!removed.length && !added.length && !discard) return true;
        if (!prepare) saved = await read();
        if (saved !== undefined && !Array.isArray(saved)) return false;
        const next = (saved || []).filter(item => !discard?.(item) && !removed.some(r => same(item, r)));
        if (hold) {
          const index = next.findIndex(item => same(item, changed));
          if (index !== -1) next[index] = changed;
        }
        for (const item of added) {
          // A failed in-flight attempt must not recreate a copy pruned by another tab.
          if (known.has(item) && !saved?.some(other => same(item, other))) {
            removeLocal(other => other === item);
            current.delete(item);
          } else if (!next.some(other => same(item, other))) next.push(item);
        }
        if (!active() || !await write(next) || !active()) return false;
        const fresh = added.some(item => !known.has(item));
        known = current;
        if (fresh) notify?.();
        return true;
      });
    } catch (e) { log(e, 'retry-save'); return false; }
  }

  // Even without Web Locks, writes from this tab must finish in order.
  let tail = Promise.resolve();
  function serialize(change) {
    tail = tail.then(() => commit(change));
    return tail;
  }

  function save(changed, discard) {
    return serialize({ changed, discard });
  }

  function enqueue(item, mutation, current = guard(recipient(item), undefined, item.to)) {
    if (item.relays?.length && item.relays.every(entry => entry.notBefore)) {
      item.notBefore = Math.min(...item.relays.map(entry => entry.notBefore));
    }
    return serialize({ prepare: () => stage(item, mutation, current) });
  }

  // Serialize with local saves so a finishing write cannot forget which
  // copies came from storage. Never restore a removal awaiting its own save.
  let adoptionQueued = false;
  function adoptPending(schedule) {
    if (adoptionQueued) return tail;
    adoptionQueued = true;
    tail = tail.then(() => lock('store', async () => {
      // Combine bursts up to the snapshot, but never miss a later addition.
      adoptionQueued = false;
      if (!active()) return;
      const saved = await read();
      if (!active() || !Array.isArray(saved)) return;
      reconcile(saved);
      if (queue.length) schedule();
    })).catch(e => { adoptionQueued = false; log(e, 'retry-tab'); });
    return tail;
  }

  let sending = Promise.resolve();
  function exclusive(work) {
    const next = sending.then(() => lock('send', work));
    sending = next.catch(e => log(e, 'retry-lock'));
    return next;
  }

  // If persistence failed, the source still owns these entries. Don't send
  // an in-memory copy now and then replay the original on the next load.
  async function transfer(items, manual = false) {
    let batch = items;
    const saved = await serialize({ prepare: () => {
      if (manual) {
        if (queue.length >= batchSize) return false;
        batch = items.slice(0, batchSize - queue.length);
      }
      restore(batch, false);
      return {};
    } });
    if (saved) return batch.length;
    for (const item of batch) {
      const index = queue.indexOf(item);
      if (index !== -1 && !known.has(item)) queue.splice(index, 1);
    }
    throw new Error('retry transfer failed');
  }

  const chat = item => item.payload.groupId || item.payload.sfFor || item.edit?.contactId || recipient(item);
  const turns = new Set();
  // Rotate conversations, not mailboxes: a group fan-out is one turn.
  // Only promote a chat's first copy if it is also first for its mailbox.
  function advanceTurn(previous) {
    const first = new Map(), mailboxes = new Set();
    for (const item of queue) {
      const id = chat(item);
      if (!first.has(id)) first.set(id, mailboxes.has(item.to) ? null : item);
      mailboxes.add(item.to);
      turns.add(id);
    }
    for (const id of turns) if (!first.has(id)) turns.delete(id);
    const last = chat(previous);
    if (turns.delete(last)) turns.add(last);
    for (const id of turns) {
      const next = first.get(id);
      if (!next) continue;
      if (next !== queue[0]) queue.unshift(...queue.splice(queue.indexOf(next), 1));
      break;
    }
  }

  // A sleeping mailbox must not delay ready work in other mailboxes.
  function selectReady(now) {
    const seen = new Set();
    let next = queue[0];
    for (const item of queue) {
      if (seen.has(item.to)) continue;
      seen.add(item.to);
      if (!(item.notBefore > now)) { next = item; break; }
      if (item.notBefore < next.notBefore) next = item;
    }
    if (next !== queue[0]) queue.unshift(...queue.splice(queue.indexOf(next), 1));
  }

  // An exhausted home cannot spend a throttled sibling's retry budget.
  // Keep the legacy shape when every outstanding copy has the same count.
  function recordOwed(item, still) {
    item.attempts = Math.min(...still.map(entry => entry.failures));
    const pending = still.filter(entry => entry.failures < 3);
    const earliest = pending.length && Math.min(...pending.map(entry => entry.notBefore || 0));
    if (earliest || item.notBefore) item.notBefore = earliest;
    // A 429 changes the retry state even when the attempt count is unchanged.
    if (item.retryVersion || still.some(entry => entry.notBefore)) item.retryVersion = (item.retryVersion || 0) + 1;
    for (const entry of still) if (entry.failures === item.attempts) delete entry.failures;
    item.relays = still;
  }

  async function attempt(item, deposit) {
    return exclusive(async () => {
      if (!active() || queue[0] !== item) return;
      let done = false, refreshed = false;
      try {
        await tail;
        if (known.has(item)) {
          const saved = await read();
          if (!Array.isArray(saved)) return;
          const latest = saved.find(other => same(item, other));
          if (!latest) done = true; // Another tab already finished this copy.
          else if (latest.attempts > item.attempts || (latest.retryVersion || 0) > (item.retryVersion || 0)) {
            Object.assign(item, latest);
            refreshed = true; // Don't spend a second attempt in the same interval.
          }
        }
        if (!done && !refreshed && active() && queue[0] === item) {
          if (item.notBefore > Date.now()) refreshed = true;
          else done = await deposit(item);
        }
      } catch (e) { log(e, 'retry-deposit'); }
      if (!active() || queue[0] !== item) return;
      if (done) queue.shift();
      else if (!(item.notBefore > Date.now())) queue.push(queue.shift());
      advanceTurn(item);
      if (!refreshed) await save(item);
    });
  }

  function removeLocal(discard) {
    for (let i = queue.length - 1; i >= 0; i--) if (discard(queue[i])) queue.splice(i, 1);
  }

  async function discardCopies(discard) {
    if (!active()) return;
    removeLocal(discard);
    // Another tab may have queued the failed send after this tab started.
    if (!await save(undefined, discard)) throw new Error('retry cleanup failed');
    if (!active()) return;
    const failed = await readFailed();
    if (failed === null) throw new Error('dead-letter read failed');
    if (active() && failed?.some(discard) && !await writeFailed(failed.filter(item => !discard(item)))) {
      throw new Error('dead-letter cleanup failed');
    }
  }

  function cancelRecipient(id, persist = true, deleted = false) {
    generations.set(id, (generations.get(id) || 0) + 1);
    const discard = item => item?.to === id || item?.payload?.groupId === id || (item && recipient(item) === id) ||
      (deleted && item?.payload?.selfSync && (item.payload.sfFor || item.edit?.contactId) === id);
    // Revoke the in-flight attempt before waiting on its send lock.
    removeLocal(discard);
    if (persist) return exclusive(() => discardCopies(discard));
  }

  function cancelHistory(id, ids, persist) {
    generations.set(id, (generations.get(id) || 0) + 1);
    const discard = item => {
      const p = item?.payload;
      if (!p || p.isProfile) return false;
      if (chat(item) !== id) return false;
      // A pending remote delete is still owed even after clearing local history.
      if (item.edit?.msgId) return ids.has(item.edit.msgId);
      return !p.isSignal && ids.has(p.msgId || p.from + ':' + p.ts);
    };
    removeLocal(discard);
    if (persist) return exclusive(() => discardCopies(discard));
  }

  // A manual retry re-encrypts, so match the logical message, not wire bytes.
  // Read again under the send lock: an automatic deposit may have won the race.
  const manual = new Set();
  function retryGroupText(record, load, send) {
    if (manual.has(record.msgId)) return;
    manual.add(record.msgId);
    return exclusive(async () => {
      if (!active()) return;
      const current = await load(record.msgId);
      if (!active() || !current?.failed || current.msgId !== record.msgId || current.contactId !== record.contactId) return;
      const confirmed = new Set(await send(current));
      if (!active() || !confirmed.size) return;
      const discard = item => item?.payload?.isGroupSK && !item.payload.selfSync &&
        item.payload.groupId === current.contactId && item.payload.from + ':' + item.payload.ts === current.msgId && confirmed.has(item.to);
      await discardCopies(discard);
    }).finally(() => manual.delete(record.msgId));
  }

  // Serialize /retry with attempts that may be adding to the dead-letter list.
  function requeueFailed(load, store) {
    return exclusive(async () => {
      const failed = await load();
      if (!active() || failed === null) throw new Error('dead-letter read failed');
      if (!failed?.length) return 0;
      const count = await transfer(failed.map(({ failedAt, ...item }) => ({ ...item, attempts: 0 })), true);
      if (!active() || !await store(failed.slice(count))) throw new Error('dead-letter update failed');
      return count;
    });
  }

  return { restore, adoptPending, transfer, save, enqueue, attempt, selectReady, recordOwed, guard, cancelRecipient, cancelHistory, retryPolicy, retryGroupText, requeueFailed,
    clear() { queue.length = 0; known.clear(); generations.clear(); turns.clear(); } };
}
