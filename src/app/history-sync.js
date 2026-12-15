import { liveRecords } from './disappearing.js';

function sliceNoSplit(s, n) {
  const o = s.slice(0, n);
  return o.length && o.charCodeAt(o.length - 1) >= 0xD800 && o.charCodeAt(o.length - 1) <= 0xDBFF ? o.slice(0, -1) : o;
}

// ============================================================================
// HISTORY SYNC — SHARE_PLAN stage 4 step 3: encrypted conversation-history
// transfer from an existing device to a newly linked one.
//
// The transfer rides the exact channel new-message self-sync already uses
// (a ratchet-encrypted deposit to the sibling device's inbox, sent only to
// a device the signed registry verifies as the same account), so the relay
// sees nothing new: the same envelope shape, the same ciphertext, no
// plaintext and no new metadata fields beyond the chunk counters any
// multi-deposit flow produces. This module packs bounded records and
// orchestrates missing-only import; crypto, authority and storage are injected
// by the host in index.html.
//
// Byte-identity is the step's completion condition, so two rules are
// load-bearing here:
//   - Records travel AS STORED. Validation inspects a record but never
//     rebuilds it field by field, so key order and values survive the
//     JSON round trip exactly.
//   - An import never overwrites a record the receiving device already
//     holds. For a freshly linked device (the case this feature exists
//     for) the store is empty, so the result is the sender's conversation
//     byte for byte; for a re-link, local data wins and nothing is lost.
// ============================================================================

// Serialized-chunk budget. A chunk is ratchet-encrypted and base64'd into
// a relay deposit whose envelope cap is 512KB; 200K chars of plaintext
// leaves generous headroom for that expansion plus the envelope fields.
export const HISTORY_CHUNK_MAX = 200000;
// A single record larger than this cannot travel in one deposit at all.
// In practice it is an oversized attachment record (the 1:1 file path caps
// fileData well below this), so the sender skips it and counts the skip.
export const HISTORY_RECORD_MAX = 340000;
// Bounds on the chunk counters a receiver will honour — a hostile or
// garbled envelope must not make a device buffer unbounded state.
export const HISTORY_MAX_CHUNKS = 512;
export const HISTORY_MAX_RECORDS = 100000;
export const HISTORY_PARTIAL_TTL = 15 * 60 * 1000;
// Leave room for JSON escaping and device-authority proofs in the 64 KiB channel.
export const HISTORY_GROUP_CHUNK_MAX = 24000;
const utf8Size = text => new TextEncoder().encode(text).length;

// Pack stored records into chunk payloads, in the order given. Each
// payload is the JSON string of { h: 1, records: [...] } with length at
// most maxChars, except a chunk holding one record that exceeds the
// budget on its own. Records whose own serialization exceeds
// HISTORY_RECORD_MAX are not packed; they are counted in `skipped`.
// Returns { chunks: string[], skipped: number }.
export function chunkHistoryRecords(records, maxChars = HISTORY_CHUNK_MAX, group = null) {
  const chunks = [];
  let skipped = 0;
  let cur = [];
  let curLen = 0;
  const frame = recs => JSON.stringify(group ? { h: 2, group, records: recs } : { h: 1, records: recs });
  for (const rec of records || []) {
    const recLen = JSON.stringify(rec)?.length ?? 0;
    if (!recLen || recLen > HISTORY_RECORD_MAX) { skipped++; continue; }
    if (group) {
      if (utf8Size(frame([rec])) > HISTORY_GROUP_CHUNK_MAX) { skipped++; continue; }
      if (cur.length && utf8Size(frame([...cur, rec])) > HISTORY_GROUP_CHUNK_MAX) { chunks.push(frame(cur)); cur = []; curLen = 0; }
    }
    if (cur.length && curLen + recLen + 1 > maxChars) {
      chunks.push(frame(cur));
      cur = []; curLen = 0;
    }
    cur.push(rec);
    curLen = frame(cur).length;
  }
  if (cur.length) chunks.push(frame(cur));
  return { chunks, skipped };
}

// Parse one received chunk payload. Returns its records array, or null
// for anything that is not a well-formed history chunk.
export function parseHistoryChunk(text) {
  if (typeof text !== 'string' || !text || text.length > HISTORY_RECORD_MAX + 64) return null;
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if (!obj || obj.h !== 1 || !Array.isArray(obj.records)) return null;
  if (obj.records.length > HISTORY_MAX_RECORDS) return null;
  return obj.records;
}

// Judge one record for import into the conversation `contactId`. Returns
// the record itself (unchanged — see the byte-identity rule above) or
// null when the record is malformed or belongs to another conversation.
// A record whose disappearing-message deadline has passed is also
// refused: transferring it would resurrect content meant to be gone.
export function historyRecordOk(rec, contactId, now = Date.now()) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (typeof rec.msgId !== 'string' || !rec.msgId || rec.msgId.length > 256) return null;
  if (rec.contactId !== contactId) return null;
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts)) return null;
  if (rec.disappearAt !== undefined
    && (typeof rec.disappearAt !== 'number' || !Number.isFinite(rec.disappearAt) || rec.disappearAt <= now)) return null;
  return rec;
}

// The records an import may write: the valid ones whose msgId the
// receiving store does not already hold. Existing records always win.
export function planHistoryImport(records, contactId, existingIds, now = Date.now()) {
  const have = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  const out = [];
  for (const rec of liveRecords(records, now)) {
    const ok = historyRecordOk(rec, contactId, now);
    if (ok && !have.has(ok.msgId)) { have.add(ok.msgId); out.push(ok); }
  }
  return out;
}

// Canonical serialization of a conversation, for the byte-identity
// comparison: records sorted by (ts, msgId), serialized as stored.
export function canonicalHistory(records) {
  const sorted = [...(records || [])].sort((a, b) =>
    (a.ts - b.ts) || (a.msgId < b.msgId ? -1 : a.msgId > b.msgId ? 1 : 0));
  return JSON.stringify(sorted);
}

export function historyGroup(group) {
  if (!group?.isGroup || typeof group.id !== 'string' || !group.id || group.id.length > 64 || !Array.isArray(group.members) || !group.members.length || group.members.length > 1000) return null;
  const members = [];
  for (const m of group.members) {
    if (typeof m?.pubB64 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(m.pubB64) || m.id !== m.pubB64.slice(0, 12)) return null;
    members.push({ id: m.id, pubB64: m.pubB64, name: typeof m.name === 'string' ? sliceNoSplit(m.name, 64) : '' });
  }
  return { id: group.id, isGroup: true, name: typeof group.name === 'string' ? sliceNoSplit(group.name, 64) : '', members };
}

export async function groupHistoryAllowed(group, peer, D) {
  try {
    if (!historyGroup(group)) return false;
    const cp = await D.authority?.own(false), me = D.myPubB64();
    if (!cp || !cp.devices.some(d => d.pub === peer) || !cp.devices.some(d => d.pub === me) || cp.revoked.includes(peer) || cp.revoked.includes(me)) return false;
    for (const pub of [me, peer]) if (pub !== cp.root && !await D.authority.authorPin(pub, cp.root)) return false;
    return group.members.some(m => [cp.root, me, peer].includes(m.pubB64));
  } catch (e) { D.dbg?.(e, 'history membership'); return false; }
}

export function insertHistoryRecord(db, record) {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction('messages', 'readwrite'), store = tx.objectStore('messages');
      let inserted = false;
      tx.oncomplete = () => resolve(inserted);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('history insert failed'));
      const get = store.get(record.msgId);
      get.onsuccess = () => { if (get.result === undefined) { store.add(record); inserted = true; } };
    } catch (e) { reject(e); }
  });
}

export function createHistoryReceiver(D) {
  const pending = new Set();
  let stopped = false, chain = Promise.resolve();
  const enqueue = work => (chain = chain.then(() => stopped ? undefined : work()).catch(e => D.dbg(e, 'historySync')));
  async function prune() {
    const keys = D.keys ? await D.keys() : [...pending];
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith('hist:')) continue;
      const asm = await D.dbGet('settings', key);
      if (!asm || !Number.isFinite(asm.expiresAt) || asm.expiresAt <= Date.now()) { await D.dbDel('settings', key); pending.delete(key); }
    }
  }
  enqueue(prune);
  const timer = setInterval(() => enqueue(prune), 60 * 1000);
  timer.unref?.();
  async function receive(msg) {
    try {
      if (!(await D.devices()).includes(msg.fromPub)) return;
      const total = msg.hTotal, idx = msg.hIdx, tid = String(msg.hTid || '');
      if (!tid || tid.length > 32 || !Number.isInteger(total) || total < 1 || total > HISTORY_MAX_CHUNKS || !Number.isInteger(idx) || idx < 0 || idx >= total) return;
      const text = await D.decryptFrom(msg.payload, msg.fromPub);
      let records = parseHistoryChunk(text), group = null;
      if (!records) {
        if (typeof text !== 'string' || utf8Size(text) > HISTORY_GROUP_CHUNK_MAX) return;
        const frame = JSON.parse(text);
        group = frame.h === 2 ? historyGroup(frame.group) : null;
        if (!group || group.id !== msg.sfFor || !Array.isArray(frame.records) || frame.records.length > HISTORY_MAX_RECORDS || !await groupHistoryAllowed(group, msg.fromPub, D)) return;
        records = frame.records;
      }
      const key = 'hist:' + msg.fromPub + ':' + tid;
      let asm = await D.dbGet('settings', key);
      if (asm && (!Number.isFinite(asm.expiresAt) || asm.expiresAt <= Date.now())) { await D.dbDel('settings', key); asm = null; }
      asm ||= { sfFor: msg.sfFor, total, group, parts: {}, expiresAt: Date.now() + HISTORY_PARTIAL_TTL };
      pending.add(key);
      if (asm.sfFor !== msg.sfFor || asm.total !== total || JSON.stringify(asm.group) !== JSON.stringify(group)) return;
      asm.parts[idx] = records;
      if (Object.values(asm.parts).reduce((n, p) => n + p.length, 0) > HISTORY_MAX_RECORDS) { await D.dbDel('settings', key); return; }
      if (Object.keys(asm.parts).length < total) { await D.dbPut('settings', asm, key); return; }
      const all = [];
      for (let i = 0; i < total; i++) all.push(...asm.parts[i]);
      let target = await D.dbGet('contacts', String(msg.sfFor).slice(0, 64));
      if (group) {
        if (target && (!target.isGroup || !await groupHistoryAllowed(target, msg.fromPub, D))) return;
        if (!target) { await D.dbPut('contacts', group); target = group; }
      } else {
        if (target?.isGroup) return;
        if (!target && typeof msg.sfPub === 'string' && msg.sfPub.slice(0, 12) === msg.sfFor) {
          await D.addContact(msg.sfPub, typeof msg.sfName === 'string' ? sliceNoSplit(msg.sfName, 64) : D.t('unknown'));
          target = await D.dbGet('contacts', msg.sfFor);
        }
      }
      if (!target) return;
      const existing = new Set((await D.collect(target.id)).map(r => r.msgId));
      const toWrite = planHistoryImport(all, target.id, existing), written = [];
      for (const r of toWrite) if (historyRecordOk(r, target.id) && await D.insert(r)) written.push(r);
      await D.dbDel('settings', key);
      pending.delete(key);
      if (written.length) {
        const newest = written.reduce((a, b) => a.ts > b.ts ? a : b);
        if (typeof newest.text === 'string' && (target.lastMsgAt || 0) <= newest.ts) {
          target.lastMsg = newest.text.slice(0, 40); target.lastMsgAt = newest.ts; target.lastDisappearAt = newest.disappearAt;
          await D.dbPut('contacts', target);
        }
        if (!group) D.received(written.length);
        D.render?.();
      }
      D.audit?.('history-sync', `Imported ${written.length} records in ${total} chunk(s) from a linked device`);
    } catch (e) { D.dbg(e, 'historySync'); }
  }
  return { receive: msg => enqueue(() => receive(msg)), stop: () => { stopped = true; clearInterval(timer); pending.clear(); } };
}

// Sender side: collects conversations from the host's store and
// deposits the chunks to the sibling device. Host deps supply the
// store walk and the crypto/relay primitives; the chunking itself is
// the pure layer above.
export function createHistorySender(D) {
  async function sendHistoryTo(devPub) {
    if (!devPub) return { sent: 0, skipped: 0, complete: false };
    let sent = 0, skipped = 0, seq = 0;
    try {
      const base = Date.now(); // chunk ts must be unique per run: the inbox dedup keys on from+ts
      const contacts = await D.dbGetAll('contacts');
      if (!Array.isArray(contacts)) throw new Error('history contacts unavailable');
      for (const c of contacts) {
        if (!c || (!c.isGroup && !c.pubB64)) continue;
        const group = c.isGroup ? historyGroup(c) : null;
        if (c.isGroup && (!group || !await groupHistoryAllowed(group, devPub, D))) continue;
        const now = Date.now();
        const records = (await D.collect(c.id))
          .filter(r => historyRecordOk(r, c.id, now))
          .sort((a, b) => (a.ts - b.ts) || (a.msgId < b.msgId ? -1 : 1));
        if (!records.length) continue;
        const packed = chunkHistoryRecords(records, HISTORY_CHUNK_MAX, group);
        skipped += packed.skipped;
        if (packed.chunks.length > HISTORY_MAX_CHUNKS) return { sent, skipped, complete: false };
        const tid = now.toString(36) + Math.floor(Math.random() * 1e6).toString(36);
        for (let i = 0; i < packed.chunks.length; i++) {
          let enc;
          for (let attempt = 0; attempt < 3 && !enc; attempt++) {
            try { enc = await D.encryptFor(packed.chunks[i], devPub); }
            catch(e) { D.dbg?.(e, 'history encryption'); }
          }
          if (!enc) return { sent, skipped, complete: false };
          const deposited = await D.relaySend(devPub.slice(0, 12), { to: devPub.slice(0, 12), from: D.myId(), fromPub: D.myPubB64(), fromName: D.myName(),
            payload: enc, ts: base + (seq++), selfSync: true, historySync: true, sfFor: c.id, sfPub: c.pubB64, sfName: c.name || '',
            hTid: tid, hIdx: i, hTotal: packed.chunks.length }, devPub);
          if (deposited !== true) return { sent, skipped, complete: false };
          sent++;
        }
      }
      return { sent, skipped, complete: skipped === 0 };
    } catch(e) { D.dbg?.(e, 'history send'); return { sent, skipped, complete: false }; }
  }
  return { sendHistoryTo };
}
