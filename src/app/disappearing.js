export const EXPIRY_CAP = 'expiry-v1';
const PREFIX = '\u001eBreezeExpiry/1\n';
export const expired = (record, now = Date.now()) => record?.disappearAt !== undefined &&
  (!Number.isSafeInteger(record.disappearAt) || record.disappearAt <= now);
// Old clients render only the wire excerpt. Give them a label, never a copy of another message.
export function wireReply(reply, now, t) {
  if (!reply?.msgId || expired(reply, now)) return undefined;
  return { msgId: reply.msgId, disappearAt: reply.disappearAt, text: t('reply') };
}
export function withoutQuoteText(record) {
  if (record?.replyTo?.text === undefined) return record;
  const { text, ...replyTo } = record.replyTo;
  return { ...record, replyTo };
}
export const liveRecords = (records, now = Date.now()) => (records || []).filter(r => !expired(r, now)).map(r => {
  if (!expired(r?.replyTo, now)) return withoutQuoteText(r);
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
  let timer, closed = false, running, started = false, generation = 0;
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
      else if (el.dataset.reply === id) { quotes.delete(el); el.remove(); }
    });
    D.clearReply(id);
  }
  function track(id, url, disappearAt) {
    if (!id) return;
    if (!urls.has(id)) urls.set(id, new Set());
    if (url) urls.get(id).add(url);
    if (disappearAt) deadlines.set(id, disappearAt);
  }
  // A quote is a reference, not a second copy of the original message.
  const quotes = new WeakMap();
  function paintQuote(el, original) {
    const ref = quotes.get(el);
    if (!ref || !original || original.contactId !== ref.contactId || original.msgId !== el.dataset.reply) return;
    ref.resolved = true;
    if (expired(original, now()) || expired(ref, now()) || closed || D.signal?.aborted || D.blocked() || D.active()?.id !== ref.contactId) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    if (original.disappearAt) track(original.msgId, null, original.disappearAt);
    const box = el.parentElement?.parentElement;
    const atBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight <= 1;
    el.textContent = original.deleted ? D.t('deleted') : D.sliceNoSplit(original.text || '', 80);
    el.hidden = !el.textContent;
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  async function bindQuote(bubble, contactId, reply) {
    if (!contactId || !reply?.msgId || D.safeMsgId(reply.msgId) !== reply.msgId || expired(reply, now())) return;
    const el = D.document.createElement('div');
    el.className = 'msg-quote';
    el.dataset.reply = reply.msgId;
    el.title = D.t('ttClickToJump');
    el.hidden = true;
    const sender = bubble.querySelector('.msg-sender');
    if (sender) sender.after(el);
    else bubble.prepend(el);
    const ref = { contactId, disappearAt: reply.disappearAt, resolved: false };
    quotes.set(el, ref);
    try {
      const original = await D.getMessage(reply.msgId);
      // A newer edit or deletion may already have painted this quote.
      if (!ref.resolved) paintQuote(el, original);
    } catch (e) { D.dbg(e, 'reply-quote'); }
  }
  function updateQuotes(original, missingOnly = false) {
    for (const el of D.document.querySelectorAll('.msg-quote[data-reply]')) {
      if (missingOnly && quotes.get(el)?.resolved) continue;
      if (el.dataset.reply === original.msgId) paintQuote(el, original);
    }
  }
  // Clean legacy excerpts in the existing sweep. Re-read inside the write transaction
  // so a concurrent edit or receipt cannot be replaced by the earlier sweep snapshot.
  function cleanQuotes(ids) {
    return new Promise((resolve, reject) => {
      const tx = D.db.transaction('messages', 'readwrite');
      const store = tx.objectStore('messages');
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => { if (!closed && !D.signal.aborted) D.dirty('messages'); resolve(); };
      for (const id of ids) {
        const req = store.get(id);
        req.onsuccess = () => {
          if (closed || D.signal.aborted || D.blocked()) return;
          const row = req.result;
          if (row?.replyTo?.text !== undefined) store.put(withoutQuoteText(row));
        };
      }
    });
  }
  async function sweep() {
    if (closed || D.blocked() || D.idle?.()) return;
    if (running) return running;
    running = (async () => {
      try {
        for (const [id, at] of deadlines) if (at <= now()) release(id);
        for (const el of D.document.querySelectorAll('.msg-quote[data-reply]')) {
          if (expired(quotes.get(el), now())) { quotes.delete(el); el.remove(); }
        }
        const records = await D.all(), gone = records.filter(r => expired(r, now()));
        const ids = new Set(gone.map(r => r.msgId));
        for (const r of gone) { release(r.msgId); await D.del(r.msgId); }
        for (const r of records) if (!ids.has(r.msgId) && (ids.has(r.replyTo?.msgId) || expired(r.replyTo, now()))) {
          const next = { ...r }; delete next.replyTo; await D.putMessage(next);
        }
        const legacy = records.filter(r => r.replyTo?.text !== undefined && !ids.has(r.msgId) && !ids.has(r.replyTo.msgId));
        if (legacy.length && !closed && !D.blocked()) await cleanQuotes(legacy.map(r => r.msgId));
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
  async function receive(payload, pub, envelope, frank) {
    const text = await D.decrypt(payload, pub, frank);
    const opened = decodeExpiry(text, { ...envelope, fromPub: pub }, now());
    if (!opened) return null;
    envelope.disappearAt = opened.disappearAt;
    if (opened.authenticated) {
      envelope.isFile = opened.kind === 'file' || opened.kind === 'voice';
      envelope.isVoice = false;
    }
    return opened;
  }
  async function tick(gen) {
    try { await sweep(); }
    finally { if (!closed && gen === generation) timer = D.schedule(() => tick(gen), Math.max(D.checkMs, D.floor())); }
  }
  function arm() {
    if (!started || closed) return;
    if (timer !== undefined) D.cancel(timer);
    const gen = ++generation;
    timer = D.schedule(() => tick(gen), Math.max(D.checkMs, D.floor()));
  }
  function start() {
    if (started || closed) return;
    started = true;
    arm();
  }
  function powerModeChanged() {
    if (started) arm();
  }
  function clear() { closed = true; D.cancel(timer); for (const id of urls.keys()) release(id); }
  D.dom('b-msg-timer')?.addEventListener('click', change, { signal: D.signal });
  return { seconds, prepare, receive, sweep, update, track, release, start, powerModeChanged, clear, bindQuote, updateQuotes };
}
