export const EXPIRY_CAP = 'expiry-v1';
const PREFIX = '\u001eBreezeExpiry/1\n';
export const expired = (record, now = Date.now()) => record?.disappearAt !== undefined &&
  (!Number.isSafeInteger(record.disappearAt) || record.disappearAt <= now);
export const liveRecords = (records, now = Date.now()) => (records || []).filter(r => !expired(r, now)).map(r => {
  if (!expired(r?.replyTo, now)) return r;
  const next = { ...r }; delete next.replyTo; return next;
});
export function filterBackupExpiry(data, now = Date.now()) {
  const messages = Array.isArray(data.messages) ? data.messages : [];
  const gone = messages.filter(r => expired(r, now)), ids = new Set(gone.map(r => r.msgId));
  return { ...data,
    messages: liveRecords(messages, now).map(r => { if (!ids.has(r.replyTo?.msgId)) return r; const next = { ...r }; delete next.replyTo; return next; }),
    contacts: (data.contacts || []).map(c => c.lastDisappearAt <= now || gone.some(r => r.contactId === c.id && r.ts === c.lastMsgAt) ? { ...c, lastMsg: '', lastMsgSender: '' } : c),
  };
}
const durations = [0, 30, 300, 3600, 86400];
const kinds = ['text', 'file', 'voice', 'manifest'];
const durationKeys = { 30: 'expiryDuration30', 300: 'expiryDuration300', 3600: 'expiryDuration3600', 86400: 'expiryDuration86400' };

export function encodeExpiry(body, meta, kind) {
  if (!meta.authenticated) return body;
  return PREFIX + JSON.stringify({ v: 1, body, kind, ts: meta.ts, msgId: meta.msgId, disappearAt: meta.disappearAt });
}

export function decodeExpiry(text, envelope, now = Date.now()) {
  if (typeof text !== 'string') return null;
  if (!text.startsWith(PREFIX)) {
    const at = envelope.disappearAt;
    if (at !== undefined && (!Number.isSafeInteger(at) || at <= now)) return null;
    return { body: text, disappearAt: at, authenticated: false };
  }
  try {
    const p = JSON.parse(text.slice(PREFIX.length));
    if (p.v !== 1 || typeof p.body !== 'string' || !kinds.includes(p.kind) ||
      !Number.isSafeInteger(p.ts) || p.ts !== envelope.ts || typeof p.msgId !== 'string' ||
      p.msgId.length > 160 || !p.msgId.endsWith(':' + p.ts) ||
      (envelope.fromPub && p.msgId !== envelope.fromPub.slice(0, 12) + ':' + p.ts) ||
      !Number.isSafeInteger(p.disappearAt) || p.disappearAt <= p.ts || p.disappearAt <= now ||
      !durations.some(seconds => seconds > 0 && p.disappearAt - p.ts === seconds * 1000)) return null;
    return { body: p.body, kind: p.kind, ts: p.ts, msgId: p.msgId, disappearAt: p.disappearAt, authenticated: true };
  } catch { return null; }
}

export function createDisappearing(D) {
  const urls = new Map(), deadlines = new Map();
  let timer, closed = false, running;
  const seconds = c => durations.includes(c?.disappearSeconds) ? c.disappearSeconds : 0;
  const now = () => D.now();
  function release(id) {
    for (const url of urls.get(id) || []) {
      D.revoke(url);
      D.blobs.delete(url);
      D.document.querySelectorAll('.lightbox').forEach(lb => { if ([...lb.querySelectorAll('img')].some(im => im.src === url)) lb.click(); });
    }
    urls.delete(id);
    deadlines.delete(id);
    D.document.querySelectorAll('[data-msgid], [data-reply]').forEach(el => {
      if (el.dataset.msgid === id) { el.querySelectorAll('audio,video').forEach(media => { media.pause(); media.removeAttribute('src'); media.load(); }); el.remove(); }
      else if (el.dataset.reply === id) el.replaceChildren();
    });
    D.clearReply(id);
  }
  function track(id, url, disappearAt) {
    if (!id) return;
    if (!urls.has(id)) urls.set(id, new Set());
    if (url) urls.get(id).add(url);
    if (disappearAt) deadlines.set(id, disappearAt);
  }
  async function sweep() {
    if (closed || D.blocked() || D.idle?.()) return;
    if (running) return running;
    running = (async () => {
      try {
        for (const [id, at] of deadlines) if (at <= now()) release(id);
        const records = await D.all(), gone = records.filter(r => expired(r, now()));
        const ids = new Set(gone.map(r => r.msgId));
        for (const r of gone) { release(r.msgId); await D.del(r.msgId); }
        for (const r of records) if (!ids.has(r.msgId) && (ids.has(r.replyTo?.msgId) || expired(r.replyTo, now()))) {
          const next = { ...r }; delete next.replyTo; await D.putMessage(next);
        }
        for (const c of await D.contacts()) if (gone.some(r => r.contactId === c.id && r.ts === c.lastMsgAt)) {
          const last = records.filter(r => r.contactId === c.id && !expired(r, now())).sort((a, b) => b.ts - a.ts)[0];
          c.lastMsg = last?.text?.slice(0, 40) || ''; c.lastMsgAt = last?.ts || 0; c.lastDisappearAt = last?.disappearAt; delete c.lastMsgSender;
          await D.putContact(c);
        }
        D.pruneTransfers();
        if (gone.length) D.render();
      } catch (e) { D.dbg(e, 'expiry-sweep'); }
    })();
    try { await running; } finally { running = null; }
  }
  function update(c = D.active()) {
    const button = D.dom('b-msg-timer');
    if (!button) return;
    const value = seconds(c), label = value ? D.t(durationKeys[value]) : D.t('expiryOff');
    const span = button.querySelector('.timer-label'); if (span) span.textContent = value ? label : '';
    button.title = D.t('expiryOutgoing') + ': ' + label;
    button.setAttribute('aria-label', button.title);
    button.classList.toggle('i-color-r', value !== 0); button.classList.toggle('i-color-t3', value === 0);
  }
  async function change() {
    const contact = D.active(); if (!contact) return;
    try {
      const c = await D.getContact(contact.id); if (!c) return;
      c.disappearSeconds = durations[(durations.indexOf(seconds(c)) + 1) % durations.length];
      if (!await D.putContact(c)) throw new Error('expiry preference persistence');
      contact.disappearSeconds = c.disappearSeconds;
      if (D.active()?.id === c.id) update(contact);
      D.changed(c.id);
      D.toast(D.t('expiryOutgoing') + ': ' + (c.disappearSeconds ? D.t(durationKeys[c.disappearSeconds]) : D.t('expiryOff')), 'info');
    } catch (e) { D.dbg(e, 'expiry-setting'); D.toast(D.t('expiryFailed'), 'error'); }
  }
  async function prepare(contact, body, ts, kind = 'text') {
    const duration = seconds(contact);
    const meta = { ts, msgId: D.myId() + ':' + ts };
    if (!duration) return { wire: body, meta };
    meta.disappearAt = ts + duration * D.ms.SEC;
    if (expired(meta, now())) throw new Error('expired send');
    const targets = await D.targets(contact);
    const caps = await Promise.all(targets.map(pub => D.caps(pub)));
    meta.authenticated = targets.length > 0 && caps.every(list => list.includes(EXPIRY_CAP));
    if (!meta.authenticated) D.toast(D.t('expiryLegacy'), 'warn');
    return { wire: encodeExpiry(body, meta, kind), meta };
  }
  function decode(text, pub, envelope) {
    const opened = decodeExpiry(text, { ...envelope, fromPub: pub }, now());
    if (!opened) return null;
    envelope.disappearAt = opened.disappearAt;
    if (opened.authenticated) {
      envelope.isFile = opened.kind === 'file' || opened.kind === 'voice';
      envelope.isVoice = false;
    }
    return opened;
  }
  async function receive(payload, pub, envelope, frank) {
    return decode(await D.decrypt(payload, pub, frank), pub, envelope);
  }
  // Distinct entry point so a cached older receive() can never return
  // uncommitted plaintext to a caller waiting for a storage confirmation.
  async function receiveStored(payload, pub, envelope, frank, store) {
    if (!D.receiveTransaction) return store(await receive(payload, pub, envelope, frank));
    return D.receiveTransaction(payload, pub, frank, (text, commit) =>
      store(decode(text, pub, envelope), commit));
  }
  async function tick() {
    try { await sweep(); }
    finally { if (!closed) timer = D.schedule(tick, Math.max(D.checkMs, D.floor())); }
  }
  function start() { timer = D.schedule(tick, Math.max(D.checkMs, D.floor())); }
  function clear() { closed = true; D.cancel(timer); for (const id of urls.keys()) release(id); }
  D.dom('b-msg-timer')?.addEventListener('click', change, { signal: D.signal });
  return { seconds, prepare, receive, receiveStored, sweep, update, track, release, start, clear };
}
