// Read the live composer at flush time, never a captured copy of submitted text.
export function watchDraft({ input, signal, delay, currentId, save }) {
  const doc = input.ownerDocument;
  let timer, pendingId;
  function cancel() {
    clearTimeout(timer);
    pendingId = null;
  }
  function flush() {
    const id = pendingId;
    cancel();
    if (id && id === currentId() && !signal.aborted) save();
  }
  input.addEventListener('input', () => {
    cancel();
    if (input.value.trimStart().startsWith('/')) return;
    pendingId = currentId();
    if (!pendingId) return;
    if (!input.value || doc.hidden) flush();
    else timer = setTimeout(flush, delay);
  }, { signal });
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) flush(); }, { signal });
  doc.defaultView.addEventListener('pagehide', flush, { signal });
  signal.addEventListener('abort', cancel, { once: true });
  return cancel;
}

// One vault-covered storage item per account and conversation. Saving a draft
// must never rewrite the other conversations from this tab's memory.
export function createDraftStore(storage, account, dbg) {
  const texts = Object.create(null), replies = Object.create(null);
  const seen = new Map(), unsaved = new Set();
  const legacy = new Map();
  const key = id => 'brz-draft:' + JSON.stringify([account, id]);
  function encode(text, msgId) {
    const body = typeof text === 'string' && text ? text : undefined;
    const target = typeof msgId === 'string' && msgId ? msgId : undefined;
    return body || target ? JSON.stringify({ text: body, msgId: target }) : null;
  }

  function migrate() {
    const textKey = 'brz-drafts-' + account, replyKey = 'brz-reply-drafts-' + account;
    let raw = storage.getItem(textKey);
    if (raw === null) {
      raw = storage.getItem('brz-drafts');
      if (raw !== null) {
        storage.setItem(textKey, raw);
        storage.removeItem('brz-drafts');
      }
    }
    const targets = storage.getItem(replyKey);
    if (raw === null && targets === null) return;
    const parse = value => {
      try {
        const data = JSON.parse(value);
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
      } catch { dbg(null, 'draft-legacy-invalid'); }
      return {};
    };
    const old = parse(raw), quotes = parse(targets);
    for (const id of new Set([...Object.keys(old), ...Object.keys(quotes)])) {
      const value = encode(old[id], quotes[id]?.msgId);
      if (value) legacy.set(id, value);
    }
    for (const [id, value] of legacy) {
      if (storage.getItem(key(id)) === null) storage.setItem(key(id), value);
    }
    if (raw !== null) storage.removeItem(textKey);
    if (targets !== null) storage.removeItem(replyKey);
    legacy.clear();
  }
  try { migrate(); } catch (e) { dbg(e, 'draft-migrate'); }

  function load(id) {
    if (unsaved.has(id)) return;
    try {
      const raw = storage.getItem(key(id)) ?? legacy.get(id) ?? null;
      const { text, msgId } = JSON.parse(raw) || {};
      if (typeof text === 'string' && text) texts[id] = text;
      else delete texts[id];
      if (typeof msgId === 'string' && msgId) replies[id] = { msgId };
      else delete replies[id];
      seen.set(id, encode(text, msgId));
    } catch { dbg(null, 'draft-read-failed'); }
  }

  function write(id, value) {
    // If migration ran out of space, a cleared draft must still mask its old entry.
    if (value === null && !legacy.has(id)) storage.removeItem(key(id));
    else storage.setItem(key(id), value ?? '{}');
  }
  function save(id, pending, cleanup = false) {
    const value = encode(texts[id] || pending?.[id], replies[id]?.msgId);
    const previous = seen.get(id) ?? null;
    if (value === previous) { unsaved.delete(id); return; }
    try {
      // A late send completion or quote removal must not clobber a newer edit.
      if (!cleanup || (storage.getItem(key(id)) ?? legacy.get(id) ?? null) === previous) write(id, value);
      seen.set(id, value);
      unsaved.delete(id);
    } catch (e) { unsaved.add(id); dbg(e, 'draft-save'); }
  }

  function preload(contacts) {
    for (const { id } of contacts) if (!seen.has(id)) load(id);
  }
  function discard(id) {
    delete texts[id];
    delete replies[id];
    seen.delete(id);
    unsaved.delete(id);
    try { write(id, null); } catch (e) { unsaved.add(id); dbg(e, 'draft-discard'); }
  }
  function clear() {
    legacy.clear();
    seen.clear();
    unsaved.clear();
    for (const id of Object.keys(texts)) delete texts[id];
    for (const id of Object.keys(replies)) delete replies[id];
  }
  return { texts, replies, load, preload, save, discard, clear };
}
