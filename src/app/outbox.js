import { decodeExpiry, encodeExpiry, expired, wireReply } from './disappearing.js?quotes=1';

// Track only the entries this connection has observed. The queue owns the
// references: clearing it must release the previous values (including text).
const views = new WeakMap();
const writes = new WeakMap();
export const peerLimit = 50;
// The account is scoped by db; legacy items acquire their msgId on first flush.
const keyOf = (peer, item) => peer + ':' + item.ts;
const throttled = Symbol('relay throttled');

// Only initial writes may claim a message ID. Both native IDB and the vault
// support add(); a successful request alone is not a committed transaction.
export async function insertMessage(db, record, signal, cleanup, log) {
  if (signal?.aborted) return false;
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      const request = tx.objectStore('messages').add(record);
      const cancel = () => { try { tx.abort(); } catch (e) { log(e, 'write-abort'); } };
      signal?.addEventListener('abort', cancel, { once: true });
      let failure;
      request.onerror = () => { failure = request.error; };
      tx.onabort = () => {
        signal?.removeEventListener('abort', cancel);
        if (signal?.aborted) resolve(false);
        else reject(failure || tx.error);
      };
      tx.oncomplete = () => {
        signal?.removeEventListener('abort', cancel);
        resolve(true);
      };
    });
  } catch (e) {
    if (e?.name === 'ConstraintError') return 'collision';
    if (e?.name === 'QuotaExceededError') await cleanup();
    else log(e, 'message-insert');
    return false;
  }
}

// The timestamp is also the delivery/ACK identity. Retimestamp before
// encryption and keep the exact duration authenticated by the expiry wire.
export async function saveText(record, { insert, active, nextTs, sender }) {
  let retried = false, collisions = 0;
  while (active()) {
    const result = await insert(record);
    if (result === true) return record;
    if (result !== 'collision') {
      if (retried) return null;
      retried = true; // one retry after quota cleanup
      continue;
    }
    if (!active() || ++collisions > peerLimit) return null;
    const ts = nextTs();
    const next = { ...record, ts, msgId: sender + ':' + ts };
    if (record.disappearAt) next.disappearAt += ts - record.ts;
    record = next;
  }
  return null;
}

// Relay deadlines use the local clock, not the message timestamp correction.
function cooldowns(items, now) {
  const waits = new Map();
  for (const item of items) {
    if (!Array.isArray(item.relayWait)) continue;
    for (const wait of item.relayWait) {
      if (wait?.url && Number.isFinite(wait.notBefore) && wait.notBefore > now && wait.notBefore > (waits.get(wait.url) || 0)) {
        waits.set(wait.url, wait.notBefore);
      }
    }
  }
  return waits;
}

function rememberWait(item, waits) {
  item.relayWait = Array.from(waits, ([url, notBefore]) => ({ url, notBefore }));
}

function snapshot(queue) {
  const entries = new Map();
  for (const [peer, items] of queue) {
    for (const item of items) entries.set(keyOf(peer, item), { peer, item, value: structuredClone(item) });
  }
  return entries;
}

function remember(db, entries) {
  // A second save may already be queued with references retired by this one.
  const values = views.get(db)?.values ?? new WeakMap();
  for (const { item, value } of entries.values()) values.set(item, value);
  views.set(db, { keys: new Set(entries.keys()), values });
}

export function rememberOutbox(db, queue) {
  remember(db, snapshot(queue));
}

// Take over new sends and manual retries, not in-flight work or local edits.
function adoptSnapshot(db, queue, saved) {
  const view = views.get(db) ?? { keys: new Set(), values: new WeakMap() };
  for (const [peer, items] of Object.entries(saved)) {
    const local = queue.get(peer) ?? [];
    const positions = new Map(local.map((item, i) => [item.ts, i]));
    for (const item of items) {
      const key = keyOf(peer, item);
      const index = positions.get(item.ts);
      if (index !== undefined) {
        const previous = local[index];
        if (item.failed || !previous.failed || !view.values.get(previous)?.failed) continue;
        local[index] = item;
      } else {
        if (view.keys.has(key)) continue;
        local.push(item);
        view.keys.add(key);
      }
      view.values.set(item, structuredClone(item));
    }
    if (local.length) queue.set(peer, local.sort((a, b) => a.ts - b.ts));
  }
  views.set(db, view);
}

// A burst needs only one outstanding vault read and one catch-up snapshot.
const adoptions = new WeakMap();
export function adoptPending(db, queue, read, active) {
  const pending = adoptions.get(db);
  if (pending) {
    pending.again = true;
    return pending.done;
  }
  const state = {};
  adoptions.set(db, state);
  state.done = (async () => {
    try {
      while (active()) {
        state.again = false;
        const start = writes.get(db);
        const saved = await read('settings', 'outbox');
        if (!active()) return;
        // A local save queued after our read does not yet know these entries.
        if (start !== writes.get(db)) continue;
        if (saved) adoptSnapshot(db, queue, saved);
        if (!state.again) return;
      }
    } finally { adoptions.delete(db); }
  })();
  return state.done;
}

function mergeOutbox(saved, previous, entries) {
  const refresh = [];
  const pending = new Map(entries);
  for (const [peer, items] of Object.entries(saved)) {
    saved[peer] = items.flatMap(stored => {
      const key = keyOf(peer, stored), local = pending.get(key);
      pending.delete(key);
      if (!local) return previous?.keys.has(key) ? [] : [stored];
      const before = previous?.values.get(local.item);
      // Another tab advanced this retry or replaced the envelope. Invalidate
      // our old object so an in-flight flush fails its membership check.
      if (!previous?.keys.has(key) || (before && JSON.stringify(before) !== JSON.stringify(stored))) {
        const replacement = structuredClone(stored);
        refresh.push({ ...local, replacement });
        entries.set(key, { peer, item: replacement, value: stored });
        return [stored];
      }
      return [local.value];
    });
    if (!saved[peer].length) delete saved[peer];
  }
  for (const [key, local] of pending) {
    // A missing known item is complete or canceled. For a new item, enforce
    // the shared limit here too: another tab may have taken the last slot.
    if (previous?.keys.has(key) || previous?.values.has(local.item) || saved[local.peer]?.length >= peerLimit) {
      refresh.push(local);
      entries.delete(key);
    } else (saved[local.peer] ??= []).push(local.value);
  }
  // A second tab can enqueue before OR after the first tab receives a 429.
  // Share deadlines in the same transaction, even if a broadcast was missed.
  const now = Date.now();
  for (const [peer, items] of Object.entries(saved)) {
    const waits = cooldowns(items, now);
    if (!waits.size) continue;
    for (const item of items) {
      rememberWait(item, waits);
      const local = entries.get(keyOf(peer, item));
      if (local) local.item.relayWait = item.relayWait;
    }
  }
  return refresh;
}

export function persistOutbox(db, queue, log) {
  const entries = snapshot(queue);
  writes.set(db, Symbol());
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readwrite', { durability: 'relaxed' });
    const store = tx.objectStore('settings');
    const req = store.get('outbox');
    let refresh;
    req.onsuccess = () => {
      const saved = req.result ?? {};
      refresh = mergeOutbox(saved, views.get(db), entries);
      store.put(saved, 'outbox');
    };
    tx.oncomplete = () => {
      remember(db, entries);
      for (const { peer, item, replacement } of refresh) {
        if (!replacement) views.get(db).values.set(item, null);
        const items = queue.get(peer), index = items?.indexOf(item) ?? -1;
        if (index < 0) continue;
        if (replacement) items[index] = replacement;
        else items.splice(index, 1);
      }
      resolve(true);
    };
    tx.onabort = () => reject(tx.error);
  }).catch(e => { log(e, 'outbox-persist'); return false; });
}

// Older relays can report a duplicate before storage completes.
export async function hasDepositAck(response) {
  if (!response?.ok) return false;
  try {
    const receipt = await response.json();
    const ack = receipt?.ack;
    return (receipt?.ok === undefined || receipt.ok === true) &&
      (ack === true || (Number.isSafeInteger(ack) && ack > 0));
  } catch { return false; }
}

export async function currentEdit({ edit, to }, get, now) {
  const message = await get('messages', edit.msgId);
  // Linked devices and group members have different mailbox and conversation IDs.
  return !!message?.mine && message.contactId === (edit.contactId ?? to) && message.editId === edit.editId &&
    !message.deleted && !expired(message, now());
}

// The first envelope may be the peer's only session bootstrap. Retain its
// public header, never the old ciphertext, and only for the same sending chain.
function queuedBootstrap(item) {
  if (item?.bootstrap) return item.bootstrap;
  if (!item?.env?.payload) return;
  try {
    const { msg, ...header } = JSON.parse(item.env.payload);
    if (header.v === 5 && header.t === 'pkm') return { header, rk: JSON.parse(msg).rk };
  } catch { return undefined; }
}

export function carryBootstrap(bootstrap, payload) {
  if (!bootstrap?.rk || !payload) return payload;
  let inner;
  try { inner = JSON.parse(payload); } catch { return payload; }
  if (inner?.v !== 4 || JSON.stringify(inner.rk) !== JSON.stringify(bootstrap.rk)) return payload;
  return JSON.stringify({ ...bootstrap.header, msg: payload });
}

// Clearing the whole queue leaves no next envelope to carry the first
// message's public header. Return it to the same, still unanswered session.
export function pendingHeader(session, items) {
  if (!session?.ratchetPub || session._pkm || session.recvCounter !== 0) return;
  for (const item of items) {
    if (item.handoff) continue;
    const bootstrap = queuedBootstrap(item);
    if (!bootstrap?.rk || JSON.stringify(bootstrap.rk) !== JSON.stringify(session.ratchetPub)) continue;
    const { ik, ek, opkId, pqct } = bootstrap.header;
    return { ik, ek, opkId, ...(pqct ? { pqct } : {}) };
  }
}

function cancel(items, index) {
  const [removed] = items.splice(index, 1);
  if (removed.handoff) return {};
  const bootstrap = queuedBootstrap(removed);
  if (!bootstrap) return {};
  // A queued message can retry before any later control signal.
  const next = items.findIndex(i => i.ts > removed.ts && !i.handoff && !i.failed);
  if (next < 0) return { bootstrap };
  const { wire, env, ...item } = items[next];
  if (!env) items[next] = { ...item, bootstrap };
  else {
    const payload = carryBootstrap(bootstrap, env.payload);
    if (payload === env.payload) return { bootstrap };
    items[next] = { ...item, env: { ...env, payload } };
  }
  return {};
}

// Remove later expirations first so the first envelope's public header
// goes directly to a surviving message, never another expired one.
export function pruneExpired(items, now) {
  const before = items.length;
  for (let i = before - 1; i >= 0; i--) {
    if (expired(items[i].meta, now)) cancel(items, i);
  }
  return items.length !== before;
}

// Retry a failed cleanup even if it emptied the queue. Never put the
// expired plaintext back or rewrite an unchanged snapshot from an idle tab.
const unsaved = new WeakMap();
export async function prunePending(queues, now, persist) {
  const changed = [];
  for (const items of queues) {
    if (pruneExpired(items, now) || unsaved.has(items)) changed.push(items);
  }
  if (!changed.length) return true;
  // A sweep and a flush can overlap. Only clear this write's generation.
  const generation = Symbol();
  for (const items of changed) unsaved.set(items, generation);
  if (!await persist()) return false;
  for (const items of changed) if (unsaved.get(items) === generation) unsaved.delete(items);
  return true;
}

// Replace rather than mutate: an in-flight attempt holds the old object and
// must fail its membership check before it can write to either transport.
export function syncQueuedMessage(queue, message) {
  if (!message?.mine || !message.msgId || !(message.deleted || message.edited)) return false;
  for (const [peer, items] of queue) {
    if (peer.slice(0, 12) !== message.contactId) continue;
    const index = items.findIndex(item => item.meta?.msgId === message.msgId && item.ts === message.ts);
    if (index < 0) continue;
    const item = items[index];
    if (message.deleted) return cancel(items, index);
    if (item.env?.isFile || item.handoff || !message.text) return false;
    const text = encodeExpiry(message.text, item.meta, 'text');
    if (text === item.text) return false;
    // Manual retries may carry a whole message record, including a second copy of the body.
    const { text: previous, ...meta } = item.meta;
    const { env, wire, ...pending } = item;
    items[index] = { ...pending, text, meta, acctRoot: env?.acctRoot ?? item.acctRoot, bootstrap: queuedBootstrap(item) };
    return {};
  }
  return false;
}

export function createReliableOutbox(D) {
  const flights = new Map();
  const cap = 5;
  let stopped = false;
  const alive = (peer, item) => !stopped && D.queue.get(peer)?.includes(item);
  const expired = item => D.expired(item.meta, D.now());
  const exhausted = item => item.attempts >= cap || D.now() - item.ts > D.maxAge;
  const backoff = attempts => D.retryMs * 2 ** Math.min(Math.max(attempts - 1, 0), 3);

  async function run(peer) {
    const pending = D.queue.get(peer);
    if (stopped || !pending) return;
    if (!await prunePending([pending], D.now(), D.persist)) return;
    // Idle offline ticks still prune expiry and finish status-only work.
    let waiting = D.unavailable?.(peer);
    for (const item of [...(D.queue.get(peer) || [])]) {
      if (!alive(peer, item)) return;
      let attempted = false;
      try {
        if (expired(item)) {
          await prunePending([D.queue.get(peer)], D.now(), D.persist);
          return;
        }
        if (item.failed || item.nextAt > D.now()) continue;
        if (waiting && !item.handoff && !item.resetStatus && !exhausted(item)) continue;
        if (!await D.permit(peer) || !alive(peer, item)) return;
        if (D.current && !await D.current(peer, item)) continue;
        if (!alive(peer, item)) return;
        const manual = item.resetStatus;
        const initial = !manual && !item.attempts && item.nextAt == null && !item.wire;
        if (manual) { await D.status(peer, item, 'sent'); delete item.resetStatus; }
        if (!alive(peer, item)) return;
        if (!item.handoff && exhausted(item)) {
          await D.status(peer, item, 'failed');
          if (!alive(peer, item)) return;
          item.failed = true;
          await D.persist();
          if (!stopped && D.now() - item.ts > D.maxAge) D.stale(peer);
          continue;
        }
        if (!item.handoff) {
          if (D.deferred && await D.deferred(peer)) {
            waiting = true;
            if (manual && alive(peer, item)) await D.persist();
            continue;
          }
          if (!alive(peer, item)) return;
          attempted = true;
          item.attempts = (item.attempts || 0) + 1;
          item.nextAt = D.now() + backoff(item.attempts);
          if (!await D.persist() || !alive(peer, item)) continue;
          if (!item.env) item.env = await D.prepare(peer, item);
          if (!alive(peer, item)) return;
          if (!item.env) throw new Error('Outbox encryption failed');
          if (!await D.persist() || !alive(peer, item)) continue;
          if (!expired(item)) {
            const result = await D.handoff(peer, item, () => alive(peer, item) && !expired(item), initial);
            if (result === throttled) { item.attempts--; attempted = false; }
            else item.handoff = result;
          }
          if (!alive(peer, item)) return;
        }
        if (item.handoff) {
          await D.status(peer, item, item.handoff);
          if (!alive(peer, item)) return;
          const current = D.queue.get(peer);
          const index = current.indexOf(item);
          current.splice(index, 1);
          if (!await D.persist() && !stopped) current.splice(index, 0, item);
          continue;
        }
      } catch(e) { D.log(e); }
      if (!alive(peer, item)) return;
      if (expired(item)) {
        await prunePending([D.queue.get(peer)], D.now(), D.persist);
        return;
      }
      // The network can drop while preparing or posting the envelope.
      if (attempted && !item.handoff && D.unavailable?.(peer)) {
        item.attempts--;
        item.nextAt = 0;
        waiting = true;
      }
      if (!item.handoff && item.attempts >= cap) {
        try { await D.status(peer, item, 'failed'); item.failed = true; } catch(e) { D.log(e); }
      }
      if (!alive(peer, item)) return;
      try { await D.persist(); } catch(e) { D.log(e); }
    }
  }

  function flush(peer, added) {
    if (stopped) return Promise.resolve();
    const running = flights.get(peer);
    // A new send can miss the snapshot while a previous send waits for ACK.
    if (running) return added ? running.then(() => {
      if (alive(peer, added) && !added.attempts) return flush(peer, added);
    }) : running;
    const start = () => run(peer);
    const flight = Promise.resolve().then(() => D.lock && D.queue.get(peer)?.length ? D.lock(peer, start) : start())
      .catch(D.log).finally(() => flights.delete(peer));
    flights.set(peer, flight);
    return flight;
  }

  async function retry(peer, item) {
    if (!alive(peer, item) || item.resetStatus) return;
    const { failed, attempts, nextAt } = item;
    item.failed = false;
    item.attempts = 0;
    item.nextAt = 0;
    item.resetStatus = true;
    // Commit the request before announcing it, even during another send's ACK wait.
    if (!await D.persist()) {
      if (alive(peer, item) && item.resetStatus) {
        Object.assign(item, { failed, attempts, nextAt });
        delete item.resetStatus;
      }
      return;
    }
    if (!alive(peer, item)) return;
    D.notify?.();
    return flush(peer, item);
  }
  return { flush, retry, stop() { stopped = true; } };
}

export function createAppOutbox(D) {
  let stopped = false;
  const active = valid => !stopped && valid();
  const identity = D.identity();
  const db = D.db;
  const wallNow = D.wallNow || Date.now;
  const waitsFor = peer => cooldowns(D.queue.get(peer) || [], wallNow());
  const canDirect = peer => {
    const p = D.peer(peer);
    return p?.connected && p.dc?.readyState === 'open' && !!D.ack();
  };
  // A tab may miss a broadcast or reload between the message and queue commits.
  async function current(peer, item) {
    const msgId = item.meta?.msgId || identity.id + ':' + item.ts;
    const m = await db.get('messages', msgId);
    if (stopped || !D.queue.get(peer)?.includes(item) || !m?.mine || m.contactId !== peer.slice(0, 12) ||
        m.msgId !== msgId || m.ts !== item.ts) return false;
    if (!item.meta?.msgId) item.meta = { ...item.meta, msgId, ts: item.ts };
    if (syncQueuedMessage(D.queue, m)) {
      await D.persist();
      return false;
    }
    if (item.afterDirect) item.meta.editId = m.editId;
    return !m.deleted && !(m.edited && !m.text);
  }
  async function status(peer, item, state) {
    if (D.status) return D.status(peer, item, state);
    const msgId = item.meta?.msgId || identity.id + ':' + item.ts;
    const m = await db.get('messages', msgId);
    if (stopped || !m || !m.mine) return;
    if (state === 'failed' && (m.ack || m.readAt)) return;
    m.failed = state === 'failed';
    if (state === 'delivered') m.ack = true;
    if (state === 'deposited') m.dep = true;
    if (!await db.put('messages', m)) throw new Error('Outbox status persistence failed');
    if (stopped || D.contact()?.pubB64 !== peer) return;
    const box = D.dom('msg-messages');
    const el = box ? [...box.querySelectorAll('.msg.me')].find(e => e.dataset.msgid === msgId)?.querySelector('.msg-status') : null;
    if (!el || m.readAt) return;
    const shown = m.ack ? 'delivered' : state;
    el.className = 'msg-status ' + shown;
    el.textContent = shown === 'failed' ? '✗' : shown === 'delivered' ? '✓✓' : '✓';
    el.title = D.t(shown === 'failed' ? 'sendFailed' : shown);
    for (const [key, value] of [['data-action', 'retry-msg'], ['role', 'button'], ['tabindex', '0']]) {
      if (shown === 'failed') el.setAttribute(key, value); else el.removeAttribute(key);
    }
  }
  const delivery = createReliableOutbox({ ...D, status, current,
    unavailable: peer => !D.canRelay() && !canDirect(peer),
    async deferred(peer) {
      if (canDirect(peer)) return false;
      if (!D.canRelay()) return true;
      const waits = waitsFor(peer);
      if (!waits.size) return false;
      const id = peer.slice(0, 12), contact = await db.get('contacts', id);
      if (stopped) return true;
      const { homes } = await D.homes(contact, id);
      return (homes.length ? homes : D.fallback()).every(entry => waits.has(entry.url));
    },
    async prepare(peer, item) {
      const body = item.meta?.authenticated ? decodeExpiry(item.text, item.meta, D.now())?.body : item.text;
      if (!body) return null;
      const payload = carryBootstrap(item.bootstrap, await D.encrypt(item.text, peer));
      const signature = payload && await D.sign?.(body);
      return payload && { v: D.version, type: 'msg', payload, ts: item.ts, sender: identity.pub, name: identity.name,
        ...signature, acctRoot: item.acctRoot,
        disappearAt: item.meta?.disappearAt, replyTo: wireReply(item.meta?.replyTo, D.now(), D.t), nrn: item.meta?.nrn };
    },
    async handoff(peer, item, valid, initial) {
      const p = D.peer(peer);
      const ack = D.ack();
      // The initial fallback must not repeat the direct write we just tried.
      if (!(item.afterDirect && initial) && p?.connected && p.dc?.readyState === 'open' && ack) {
        try {
          await D.buffer(p.dc);
          if (!active(valid) || !await current(peer, item) || !active(valid)) return false;
          const wait = ack.expect(peer, item.ts);
          try { p.dc.send(JSON.stringify(item.env)); }
          catch(e) { ack.cancel(peer, item.ts); throw e; }
          const confirmed = await wait;
          if (!active(valid)) return false;
          D.stat(confirmed ? 'directAck' : 'directNoAck');
          if (confirmed) return 'delivered';
        } catch(e) { D.log(e); }
      }
      if (!active(valid) || !D.canRelay()) return false;
      const contact = await db.get('contacts', peer.slice(0, 12));
      if (!active(valid)) return false;
      const { type, v, sender, name, ...content } = item.env;
      const payload = { ...content, to: peer.slice(0, 12), from: identity.id, fromPub: sender, fromName: name, ...D.homeMetadata() };
      if (!item.wire) item.wire = await D.buildWire(payload.to, payload, peer, item.ts);
      if (!active(valid) || !await D.persist() || !active(valid)) return false;
      const { homes, fan = 1 } = await D.homes(contact, payload.to);
      const targets = homes.length ? homes : D.fallback();
      const canSend = () => active(valid) && D.canRelay();
      const waits = waitsFor(peer);
      const note = (entry, result) => {
        if (!active(valid)) return;
        D.noteQuota(result);
        if (!result.notBefore) return;
        waits.set(entry.url, result.notBefore);
        // Retain the deadline if this item is deleted or succeeds via a different home.
        for (const pending of D.queue.get(peer)) rememberWait(pending, waits);
      };
      const unconfirmed = () => {
        if (!targets.some(entry => waits.has(entry.url))) return false;
        // Don't hammer a broken alternate on every tick while another home is limited.
        if (targets.every(entry => waits.has(entry.url))) item.nextAt = 0;
        else {
          const next = Math.min(...waits.values()) - wallNow();
          item.nextAt = Math.max(item.nextAt, D.now() + Math.min(next, 8 * D.retryMs));
        }
        return throttled;
      };
      if (item.afterDirect) {
        // Preserve the negotiated relay fan-out and fail over only if none acknowledged.
        const owed = [];
        let deposited = false;
        for (const [i, entry] of targets.entries()) {
          if (i >= fan && deposited) break;
          if (!canSend() || !await current(peer, item) || !canSend()) return false;
          if (waits.has(entry.url)) {
            if (i < fan) owed.push({ ...entry, notBefore: waits.get(entry.url) });
            continue;
          }
          const result = await D.deposit(entry, payload.to, item.wire, payload, canSend);
          note(entry, result);
          if (result.ack) {
            deposited = true;
            if (i >= fan) owed.length = 0;
          } else if (!result.withheld && i < fan) owed.push(result.notBefore ? { ...entry, notBefore: result.notBefore } : entry);
        }
        // Only a partial success owes a redundant copy. Total failure stays
        // in the editable outbox; a successful failover replaces a failed home.
        if (deposited && owed.length && canSend()) {
          const edit = { msgId: item.meta.msgId, editId: item.meta.editId };
          await D.queueCopy(payload.to, payload, peer, { wire: JSON.stringify(item.wire), relays: owed, edit });
        }
        return deposited ? 'deposited' : unconfirmed();
      }
      for (const entry of targets) {
        if (waits.has(entry.url)) continue;
        if (!active(valid) || !D.canRelay()) return false;
        if (!D.origin(entry) && await D.verdict(entry) === 'mismatch') continue;
        if (!active(valid) || !await current(peer, item) || !active(valid)) return false;
        try {
          const r = await D.post(entry, '/sealed/send', { to: payload.to, envelope: JSON.stringify(item.wire) }, canSend);
          if (!active(valid)) return false;
          if (await hasDepositAck(r)) return 'deposited';
          if (r?.status === 429) note(entry, await D.throttle(r));
        } catch(e) { D.log(e); }
      }
      return unconfirmed();
    },
  });
  return { ...delivery, status, stop() { stopped = true; delivery.stop(); } };
}
