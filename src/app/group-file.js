import { expired, encodeExpiry } from './disappearing.js';

// Breeze D25 wave 9 — group file transfer.
// Files join stickers and location on the group sender-key text channel:
// the wire is a {gfile} JSON document carrying the same {type:'file',
// name, mime, data} record the 1:1 path stores, so the existing message
// record shape and the appendMsg file renderer (esc()'d name, blob URL)
// serve groups unchanged. 1:1 keeps its own paths (P2P binary, ratchet
// relay); group voice stays refused — it has no transport here either.
//
// Size budget (measured model; tests/group-file.test.js re-measures the
// real thing): encryptGroupMsg JSON-encodes every ciphertext byte as a
// decimal number via arr() — 658/256 ≈ 2.57 digits + 1 comma ≈ 3.57
// chars/byte — over a plaintext padded to 4096-byte buckets (+2 length
// prefix, +16 GCM tag). The Worker caps the relay payload at 262,144
// chars (256 * 1024, _worker.js handleMsg), and relay deposits are the
// fallback for every member (and the only path for secondary senders),
// so the ciphertext must fit it. Authenticated expiry also fits within the
// existing 16-bit plaintext length prefix; no crypto framing change is needed.
export const GROUP_FILE_DATA_MAX = 68996; // Preserve legacy receive compatibility.
export const GROUP_FILE_RAW_MAX = 45000; // Leave room for authenticated expiry in the 16-bit plaintext length prefix.
export const GROUP_FILE_TEXT_MAX = 69312; // decrypted wire chars (receive cap)

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MIME_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

// The one sanitizer both directions share: whatever survives this is
// safe to store and render — bounded name/mime, strictly-shaped base64,
// and the data cap that keeps the ciphertext inside the relay envelope.
export function sanitizeGroupFile(o) {
  if (!o || typeof o !== 'object') return null;
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 128) : '';
  const mime = typeof o.mime === 'string' && o.mime.length <= 64 && MIME_RE.test(o.mime)
    ? o.mime : 'application/octet-stream';
  const data = typeof o.data === 'string' ? o.data : '';
  if (!data || data.length > GROUP_FILE_DATA_MAX || data.length % 4 !== 0 || !B64_RE.test(data)) return null;
  return { type: 'file', name: name || 'file', mime, data };
}

// Group wire text (inside the sender-key ciphertext). The {gfile}
// marker keeps it distinct from ordinary text, {gctl}, {stk} and {loc}.
export function groupTextForFile(file) {
  const clean = sanitizeGroupFile(file);
  if (!clean || clean.data.length > GROUP_FILE_RAW_MAX * 4 / 3) return null;
  return JSON.stringify({ gfile: clean });
}

export function parseGroupFileText(text) {
  if (typeof text !== 'string' || !text.startsWith('{"gfile":')) return null;
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if (!obj || typeof obj !== 'object' || !obj.gfile) return null;
  return sanitizeGroupFile(obj.gfile);
}

// Sender side (the _sendFile group branch delegates here with the
// initMessenger closure as deps, the location-share factory pattern).
// Images compress exactly like 1:1 (the caller passes _compressImage);
// oversize files refuse honestly with groupFileTooLarge, before
// anything is stored or drawn. Secondaries are supported: the shared
// transport skips its direct leg for them and deposits via relay.
const flights = new Set();
export async function sendGroupFile(D, contact, file, retry) {
  let flight;
  try {
    const snapshot = retry ? await D.dbGet('contacts', contact.id) : { ...contact };
    if (!snapshot?.isGroup || snapshot.blocked || snapshot.kicked) {
      D.showToast(D.t('toastSendFail'), 'error');
      return false;
    }
    const sender = D.myId();
    if (snapshot.announceOnly && snapshot.createdBy !== sender && snapshot.relayCreatorId !== sender &&
        !snapshot.admins?.includes(sender) && !snapshot.relayAdmins?.includes(sender)) {
      D.showToast(D.t('toastAnnounceOnlySend'), 'error');
      return false;
    }
    const started = retry?.ts ?? D.correctedNow();
    const policy = retry ? { meta: retry } : D.prepare ? await D.prepare(snapshot, '', started, 'file') : { meta: { msgId: sender + ':' + started, ts: started } };
    let clean;
    if (retry) {
      if (retry.contactId !== snapshot.id || !retry.mine || !retry.failed || retry.deleted ||
          retry.msgId !== sender + ':' + started || expired(retry)) return false;
      clean = sanitizeGroupFile(JSON.parse(retry.fileData));
    } else {
      file = await D.compressImage(file);
      const ab = await file.arrayBuffer();
      if (ab.byteLength > GROUP_FILE_RAW_MAX) { D.showToast(D.t('groupFileTooLarge'), 'error'); return false; }
      clean = sanitizeGroupFile({ name: file.name, mime: file.type, data: D.bufToB64(ab) });
    }
    if (!clean) { D.showToast(D.t('groupFileTooLarge'), 'error'); return; }
    let ts = started;
    if (!retry && !D.prepare && ts <= D.lastTs()) ts = D.lastTs() + 1;
    D.setLastTs(ts);
    const msgId = retry?.msgId || sender + ':' + ts;
    if (flights.has(msgId)) return false;
    flights.add(msgId); flight = msgId;
    const label = '📎 ' + clean.name;
    const fileData = JSON.stringify(clean);
    if (expired(policy.meta) || D.myId() !== sender) return false;
    const body = groupTextForFile(clean);
    if (!body) { D.showToast(D.t('groupFileTooLarge'), 'error'); return false; }
    const wire = encodeExpiry(body, policy.meta, 'file');
    const meta = { ...policy.meta, msgId, failed: true, senderName: D.myName() };
    const record = { ...meta, contactId: contact.id, text: label, mine: true, ts, fileData };
    if (!retry) {
      record.groupPending = (snapshot.members || []).filter(m => m.id !== sender).map(m => m.id);
      if (await D.dbPut('messages', record) === false) throw new Error('group file persistence failed');
      if (!D.activeId || D.activeId() === contact.id) D.appendMsg(label, true, ts, null, fileData, meta);
    }
    // After redistribution peers may no longer have the old message key. Retry
    // the durable bytes at the current ratchet position, keeping ID and expiry.
    const result = await D.sendGroupTransport(snapshot, wire, ts, msgId, null, record,
      () => D.myId() === sender && !expired(policy.meta), true, undefined, { redistribute: !!retry, report: true });
    const status = result === true ? 'deposited' : result?.status || 'failed';
    await D.updateMsgStatus(ts, status, contact.id, msgId, undefined, result || {});
    if (status === 'failed') D.showToast(D.t('sendFailed'), 'error');
    const stored = await D.dbGet('contacts', contact.id).catch(() => null);
    if (stored && !(stored.lastMsgAt > ts)) {
      stored.lastMsg = label; stored.lastMsgAt = ts; stored.lastDisappearAt = policy.meta.disappearAt;
      await D.dbPut('contacts', stored);
    }
    D.renderContacts();
    return status !== 'failed';
  } catch(e) { D.dbg(e, 'group-file-send'); D.showToast(D.t('toastSendFail'), 'error'); return false; }
  finally { if (flight) flights.delete(flight); }
}
