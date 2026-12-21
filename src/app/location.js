// Breeze stage 5 step 6 — location sharing.
// One-shot shares and live shares, both E2EE-only: 1:1 rides a
// dedicated envelope flag with a ratchet-encrypted payload (the
// voice/sticker pattern), groups ride the sender-key channel as a
// {loc} document. Sending is capability-gated on 'loc-v1'; a
// one-shot share to an un-upgraded peer degrades to a plain text
// message carrying the map link (same E2EE channel, readable
// everywhere), while live sharing refuses honestly — a text
// fallback cannot be live.
//
// Live shares collapse into ONE message: the record id is
// deterministic (`live:<senderId>:<sid>`) on both sides, updates
// rewrite that record in place, and a stopped update ends it.
// The sender side keeps sessions in memory only, so a reload ends
// sharing (fail-safe), the stop path clears the timer BEFORE the
// final stopped update goes out, and every share carries an
// `until` the receiver renders — a share that goes silent is
// visibly over, never silently stale.
//
// No map tiles are embedded: a tile server would learn the
// viewer's IP and the shared area. The card links out to
// OpenStreetMap, which the user opens by choice.

export const CAPS_LOC = 'loc-v1';
export const LIVE_INTERVAL_MS = 30000;
export const LIVE_DURATIONS_MIN = [15, 60, 480];

// Coordinates are rounded to 6 decimals (~0.1 m) — finer precision
// is GPS noise, coarser would misplace the pin.
export function sanitizeLoc(o) {
  if (!o || typeof o !== 'object') return null;
  const lat = Number(o.lat), lng = Number(o.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const acc = Number(o.acc);
  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    ...(Number.isFinite(acc) && acc >= 0 && acc <= 100000 ? { acc: Math.round(acc) } : {}),
  };
}

function sanitizeLocationPayload(o) {
  if (!o || typeof o !== 'object') return null;
  const live = typeof o.live === 'string' ? o.live.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : '';
  if (o.stopped === true) return live ? { live, stopped: true } : null;
  const loc = sanitizeLoc(o.loc);
  if (!loc) return null;
  const out = { loc };
  if (live) {
    out.live = live;
    out.seq = Number.isFinite(o.seq) ? Math.max(0, Math.floor(o.seq)) : 0;
    out.until = Number.isFinite(o.until) ? o.until : 0;
  }
  return out;
}

export function buildLocationPayload(p) {
  const clean = sanitizeLocationPayload(p);
  if (!clean) return null;
  return JSON.stringify({ type: 'location', v: 1, ...clean.loc, ...(clean.live ? { live: clean.live, seq: clean.seq, until: clean.until } : {}), ...(clean.stopped ? { live: clean.live, stopped: true } : {}) });
}

export function parseLocationPayload(text) {
  if (typeof text !== 'string') return null;
  let o;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || o.type !== 'location' || o.v !== 1) return null;
  return sanitizeLocationPayload({ loc: o, live: o.live, seq: o.seq, until: o.until, stopped: o.stopped });
}

export function groupTextForLocation(p) {
  const clean = sanitizeLocationPayload(p);
  if (!clean) return null;
  return JSON.stringify({ loc: clean });
}

export function parseGroupLocationText(text) {
  if (typeof text !== 'string' || !text.startsWith('{"loc":')) return null;
  let o;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || !o.loc) return null;
  return sanitizeLocationPayload(o.loc);
}

export function osmUrl(loc) {
  return `https://www.openstreetmap.org/?mlat=${loc.lat}&mlon=${loc.lng}#map=16/${loc.lat}/${loc.lng}`;
}

export function locLabel(loc) {
  return '📍 ' + loc.lat.toFixed(5) + ', ' + loc.lng.toFixed(5);
}

export function liveRecordId(senderId, sid) {
  return 'live:' + senderId + ':' + sid;
}

// Host-side engine (stage 5 step 6, moved out of index.html in the
// line-budget pass): geolocation capture, capability gating, the
// send paths, live-session management and the receive/render side.
// Sessions live in memory only — a reload ends sharing (fail-safe) —
// and stop clears the timer BEFORE the stopped update goes out.
// The wire helpers the engine reaches through `L`.
const L = { sanitizeLoc, buildLocationPayload, groupTextForLocation };

export function createLocationShare(D) {
    const _liveShares = new Map();
    let selection = new AbortController();
    function _matches(contact, current) {
      return current && !current.blocked && !current.kicked && current.id === contact.id &&
        current.pubB64 === contact.pubB64 && !!current.isGroup === !!contact.isGroup;
    }
    async function _stillAllowed(contact) {
      // Another tab may have blocked or removed this contact during GPS acquisition.
      const stored = await D.dbGet('contacts', contact.id).catch(() => null);
      return !D.isBlocked?.() && _matches(contact, stored);
    }
    function _geoPos() {
      return new Promise((resolve, reject) => {
        if (!navigator.geolocation) { reject(new Error('unsupported')); return; }
        navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: D.MS.SEC * 15, maximumAge: D.MS.SEC * 10 });
      });
    }
    async function _peerLocCap(contact) {
      if (contact.isGroup) return (contact.members || []).filter(m => m.id !== D.myId()).every(m => (m.caps || []).includes(CAPS_LOC));
      const capsById = await D.fetchMemberCapsBatch([contact.id]);
      return (capsById[contact.id] || []).includes(CAPS_LOC);
    }
    async function _sendLocationWire(contact, payload, ts, msgId, canSend) {
      if (!canSend()) return false;
      if (contact.isGroup) {
        const wire = L?.groupTextForLocation(payload);
        return wire ? D.sendGroupTransport(contact, wire, ts, msgId, null, {}, canSend) : false;
      }
      const wire = L?.buildLocationPayload(payload);
      const enc = wire && await D.encryptFor(wire, contact.pubB64);
      if (!enc || !await _stillAllowed(contact) || !canSend()) return false;
      const deposited = await D.relaySend(contact.id, { to: contact.id, from: D.myId(), fromPub: D.myPubB64(), fromName: D.myName(), payload: enc, ts, isLocation: true }, contact.pubB64, undefined, false, canSend);
      // Mesh stage 2: one-shot shares also ride the peer mesh (same
      // ciphertext, deposit stays the guarantee). Live ticks are NOT
      // offered — they supersede each other and would churn the holder's
      // bounded queue; a live session presumes both sides are around.
      if (!await _stillAllowed(contact) || !canSend()) return false;
      let offered = false;
      if (!payload.live && D.offerMesh) {
        try { offered = await D.offerMesh(contact, enc, ts, { isLocation: true }, canSend); }
        catch (e) { D.dbg(e, 'loc-mesh-offer'); }
      }
      if (!canSend()) return false;
      D.fanOut(contact, wire, ts, { isLocation: true }, { isLocation: true, sfFor: contact.id, sfPub: contact.pubB64, sfName: contact.name }, canSend);
      return deposited !== false || offered;
    }
    async function _touchContact(contact, label, ts, alertText, signal) {
      contact.lastMsg = label; contact.lastMsgAt = ts;
      if (D.activeId() !== contact.id) {
        contact.unread = (contact.unread || 0) + 1;
        if (alertText && D.shouldAlert(contact, alertText)) D.playNotif();
      }
      const stored = await D.dbGet('contacts', contact.id).catch(() => null);
      if (signal && (signal.aborted || !_matches(contact, stored))) return;
      if (stored) { stored.lastMsg = label; stored.lastMsgAt = ts; stored.unread = contact.unread; await D.dbPut('contacts', stored, undefined, signal); }
      D.renderContactsThrottled();
    }
    async function _shareLocationOnce(contact, isSelected, signal) {
      let pos;
      try { pos = await _geoPos(); } catch(e) { D.showToast(D.t(e?.code === 1 ? 'locDenied' : 'locUnavailable'), 'error'); return; }
      if (!isSelected()) { D.showToast(D.t('toastSendFail'), 'error'); return; }
      const loc = sanitizeLoc({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy });
      if (!loc) { D.showToast(D.t('locUnavailable'), 'error'); return; }
      let ts = D.correctedNow();
      if (ts <= D.lastSendTs()) ts = D.lastSendTs() + 1;
      D.setLastSendTs(ts);
      const msgId = D.myId() + ':' + ts;
      const capable = await _peerLocCap(contact);
      if (!await _stillAllowed(contact) || !isSelected()) { D.showToast(D.t('toastSendFail'), 'error'); return; }
      if (!capable) { await D.sendTextFallback('📍 ' + osmUrl(loc), isSelected, signal); return; }
      const label = locLabel(loc);
      const saved = await D.dbPut('messages', { msgId, contactId: contact.id, text: label, mine: true, ts, loc, ...(contact.isGroup ? { senderName: D.myName() } : {}) }, undefined, signal);
      if (!isSelected()) return;
      if (saved === false) { D.showToast(D.t('toastSendFail'), 'error'); return; }
      D.appendMsg(label, true, ts, null, null, { msgId, loc, ...(contact.isGroup ? { senderName: D.myName() } : {}) });
      if (!await _sendLocationWire(contact, { loc }, ts, msgId, isSelected)) { D.showToast(D.t('toastSendFail'), 'error'); return; }
      await _touchContact(contact, label, ts, null, signal);
      if (isSelected()) { D.playSendSound(); D.hapticSend(); }
    }
    function _isLive(sess) {
      if (_liveShares.get(sess.contact.id) !== sess) return false;
      if (D.myId() !== sess.senderId || D.myPubB64() !== sess.senderPub || D.isBlocked?.() || !_matches(sess.contact, D.activeContact())) {
        _stopLiveShare(sess.contact.id, 'discard');
        return false;
      }
      return true;
    }
    function _stopAllShares({ blocked = false } = {}) {
      selection.abort();
      selection = new AbortController();
      for (const id of _liveShares.keys()) _stopLiveShare(id, blocked ? 'local' : 'discard');
    }
    async function _liveAllowed(sess) {
      const allowed = await _stillAllowed(sess.contact);
      if (!_isLive(sess)) return false;
      if (!allowed) _stopLiveShare(sess.contact.id, 'local');
      return !!allowed;
    }
    async function _startLiveShare(contact, minutes) {
      if (!L || _liveShares.has(contact.id)) { if (_liveShares.has(contact.id)) D.showToast(D.t('locLiveAlready'), 'info'); return; }
      contact = { ...contact, ...(contact.members ? { members: contact.members.map(m => ({ ...m })) } : {}) };
      const sid = Date.now().toString(36);
      const until = Date.now() + minutes * D.MS.MIN;
      const sess = { sid, until, seq: 0, timer: null, contact, senderId: D.myId(), senderPub: D.myPubB64(), controller: new AbortController(), busy: false };
      const valid = () => _isLive(sess);
      _liveShares.set(contact.id, sess);
      _renderLiveChip();
      try {
      const capable = await _peerLocCap(contact);
      if (!valid()) return;
      if (!capable) { _stopLiveShare(contact.id, 'discard'); D.showToast(D.t(contact.isGroup ? 'locGroupNoCap' : 'locPeerNoCap'), 'error'); return; }
      let pos;
      try { pos = await _geoPos(); } catch(e) { if (valid()) { _stopLiveShare(contact.id, 'discard'); D.showToast(D.t(e?.code === 1 ? 'locDenied' : 'locUnavailable'), 'error'); } return; }
      if (!valid() || !await _liveAllowed(sess)) return;
      const loc = sanitizeLoc({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy });
      if (!loc) { _stopLiveShare(contact.id, 'discard'); D.showToast(D.t('locUnavailable'), 'error'); return; }
      const msgId = liveRecordId(sess.senderId, sid);
      const ts = D.correctedNow();
      await D.dbPut('messages', { msgId, contactId: contact.id, text: locLabel(loc), mine: true, ts, loc, liveUntil: until, ...(contact.isGroup ? { senderName: D.myName() } : {}) }, undefined, sess.controller.signal);
      if (!valid()) return;
      if (D.activeId() === contact.id) D.appendMsg(locLabel(loc), true, ts, null, null, { msgId, loc, liveUntil: until, ...(contact.isGroup ? { senderName: D.myName() } : {}) });
      const sent = await _sendLocationWire(contact, { loc, live: sid, seq: 0, until }, ts, msgId, valid);
      if (!valid()) return;
      if (!sent) { _stopLiveShare(contact.id, 'local'); D.showToast(D.t('toastSendFail'), 'error'); return; }
      sess.timer = setInterval(() => { _liveTick(contact.id).catch(e => D.dbg(e, 'live-tick')); }, LIVE_INTERVAL_MS);
      D.intervals().push(sess.timer);
      _renderLiveChip();
      D.showToast(D.t('locLiveStarted'), 'success');
      } catch(e) { if (valid()) _stopLiveShare(contact.id, 'discard'); D.dbg(e, 'loc-live'); }
    }
    async function _liveTick(contactId) {
      const sess = _liveShares.get(contactId);
      if (!sess || !_isLive(sess) || sess.busy) return;
      if (Date.now() >= sess.until) { _stopLiveShare(contactId); return; }
      sess.busy = true;
      const valid = () => _isLive(sess);
      try {
      if (!await _liveAllowed(sess)) return;
      let pos;
      try { pos = await _geoPos(); } catch(e) { D.dbg(e, 'live-geo'); if (valid()) _stopLiveShare(contactId); return; }
      if (!valid() || !await _liveAllowed(sess)) return;
      const loc = sanitizeLoc({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy });
      if (!loc) return;
      sess.seq++;
      const ts = D.correctedNow();
      const msgId = liveRecordId(sess.senderId, sess.sid);
      const rec = await D.dbGet('messages', msgId).catch(() => null);
      if (!valid()) return;
      if (rec) { const next = { ...rec, loc, ts, text: locLabel(loc) }; await D.dbPut('messages', next, undefined, sess.controller.signal); if (!valid()) return; _rerenderLocBubble(next); }
      await _sendLocationWire(sess.contact, { loc, live: sess.sid, seq: sess.seq, until: sess.until }, ts, msgId, valid);
      } finally { sess.busy = false; }
    }
    function _stopLiveShare(contactId, mode = 'notify') {
      const sess = _liveShares.get(contactId);
      if (!sess) return;
      clearInterval(sess.timer);
      _liveShares.delete(contactId);
      sess.controller.abort();
      _renderLiveChip();
      if (mode === 'discard') return;
      const sameIdentity = () => D.myId() === sess.senderId && D.myPubB64() === sess.senderPub && !D.isBlocked?.();
      (async () => {
        const msgId = liveRecordId(sess.senderId, sess.sid);
        const rec = await D.dbGet('messages', msgId).catch(() => null);
        if (!sameIdentity()) return;
        if (rec) { rec.liveEnded = true; await D.dbPut('messages', rec); _rerenderLocBubble(rec); }
        if (mode === 'notify') {
          await _sendLocationWire(sess.contact, { live: sess.sid, stopped: true }, D.correctedNow(), msgId, sameIdentity);
          D.showToast(D.t('locLiveStopped'), 'info');
        }
      })().catch(e => D.dbg(e, 'live-stop'));
    }
    function _locCardInner(rec) {
      const loc = L?.sanitizeLoc(rec.loc);
      if (!loc) return '';
      const liveLine = rec.liveUntil ? (rec.liveEnded || Date.now() > rec.liveUntil
        ? `<div class="i-tiny-meta">${D.esc(D.t('locLiveEnded'))}</div>`
        : `<div class="i-tiny-meta">🔴 ${D.esc(D.t('locLiveUntil', new Date(rec.liveUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })))}</div>`) : '';
      const accLine = loc.acc ? `<div class="i-tiny-meta">±${loc.acc} m</div>` : '';
      return `<div>📍 <b>${D.esc(locLabel(loc).slice(2))}</b></div>${accLine}${liveLine}<a href="${D.esc(osmUrl(loc))}" target="_blank" rel="noopener noreferrer">${D.esc(D.t('locOpenMap'))} ↗</a>`;
    }
    function _rerenderLocBubble(rec) {
      if (D.activeId() !== rec.contactId) return;
      const card = document.querySelector(`[data-msgid="${rec.msgId}"] .msg-loc`);
      if (card) D.safeSetHTML(card, _locCardInner(rec));
    }
    async function _applyLocation(contactId, senderId, p, ts, senderName, author) {
      if (!L || !p) return;
      const save = rec => author ? author.commit({ ...rec, authorVerified: author.verified }) : D.dbPut('messages', rec);
      const authMeta = author ? { authorVerified: author.verified } : {};
      if (p.live) {
        const msgId = liveRecordId(senderId, p.live);
        const existing = await D.dbGet('messages', msgId).catch(() => null);
        if (p.stopped) {
          if (existing && !existing.liveEnded) { existing.liveEnded = true; await save(existing); _rerenderLocBubble(existing); }
          else if (author) await author.commit(null);
          return;
        }
        if (existing?.liveEnded || (existing && p.seq < (existing.liveSeq || 0))) { if (author) await author.commit(null); return; }
        const rec = { msgId, contactId, text: locLabel(p.loc), mine: false, ts, loc: p.loc, liveUntil: p.until, liveSeq: p.seq, ...(senderName ? { senderName } : {}) };
        await save(rec);
        if (!existing) {
          const contact = await D.dbGet('contacts', contactId).catch(() => null);
          if (contact) await _touchContact(contact, rec.text, ts, rec.text);
          if (D.activeId() === contactId) D.appendMsg(rec.text, false, ts, null, null, { msgId, loc: p.loc, liveUntil: p.until, ...authMeta, ...(senderName ? { senderName } : {}) });
        } else _rerenderLocBubble(rec);
        return;
      }
      const msgId = senderId + ':' + ts;
      if (!author && D.replayCache().has(msgId)) return;
      if (!author) D.replayCache().add(msgId);
      if (await D.dbGet('messages', msgId)) return;
      const label = locLabel(p.loc);
      await save({ msgId, contactId, text: label, mine: false, ts, loc: p.loc, ...(senderName ? { senderName } : {}) });
      const contact = await D.dbGet('contacts', contactId).catch(() => null);
      if (contact) await _touchContact(contact, label, ts, label);
      if (D.activeId() === contactId) D.appendMsg(label, false, ts, null, null, { msgId, loc: p.loc, ...authMeta, ...(senderName ? { senderName } : {}) });
    }
    function _renderLiveChip() {
      document.querySelector('#live-chip')?.remove();
      const sess = D.activeContact() && _liveShares.get(D.activeId());
      if (!sess) return;
      const chip = document.createElement('div');
      chip.id = 'live-chip';
      chip.className = 'live-chip';
      const label = document.createElement('span');
      label.textContent = '📍 ' + D.t('locLiveUntil', new Date(sess.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      const btn = document.createElement('button');
      btn.className = 'btn btn-o btn-sm';
      btn.textContent = D.t('locStop');
      btn.onclick = () => _stopLiveShare(sess.contact.id);
      chip.append(label, btn);
      D.domGet('msg-input-bar')?.before(chip);
    }
    async function _showLocationPanel() {
      const selected = D.activeContact();
      if (!selected || selected.blocked || selected.kicked || D.isBlocked?.()) return;
      const contact = { ...selected }, sender = D.myPubB64(), { signal } = selection;
      const isSelected = () => !signal.aborted && !D.isBlocked?.() && D.myPubB64() === sender && _matches(contact, D.activeContact());
      const [dlg, titleId] = D.makeDialog();
      D.safeSetHTML(dlg, `
        <h3 id="${titleId}" class="i-m-0-12">${D.esc(D.t('locTitle'))}</h3>
        <div class="dlg-btns">
          <button class="btn btn-g btn-sm loc-once">${D.esc(D.t('locSendOnce'))}</button>
          <button class="btn btn-g btn-sm loc-live-15">${D.esc(D.t('locLive15'))}</button>
          <button class="btn btn-g btn-sm loc-live-60">${D.esc(D.t('locLive60'))}</button>
          <button class="btn btn-g btn-sm loc-live-480">${D.esc(D.t('locLive480'))}</button>
          <button class="btn btn-o btn-sm" value="cancel">${D.esc(D.t('cancel'))}</button>
        </div>`);
      D.showDialog(dlg);
      const close = () => { dlg.close(); dlg.remove(); };
      dlg.querySelector('[value="cancel"]').onclick = close;
      D.wireDialogDismiss(dlg, close);
      dlg.querySelector('.loc-once').onclick = () => { close(); if (isSelected()) _shareLocationOnce(contact, isSelected, signal).catch(e => D.dbg(e, 'loc-once')); };
      for (const [cls, min] of [['loc-live-15', 15], ['loc-live-60', 60], ['loc-live-480', 480]]) {
        dlg.querySelector('.' + cls).onclick = () => { close(); if (isSelected()) _startLiveShare(contact, min).catch(e => D.dbg(e, 'loc-live')); };
      }
    }


  return { showPanel: _showLocationPanel, applyLocation: _applyLocation, renderLiveChip: _renderLiveChip, locCardInner: _locCardInner, stopAll: _stopAllShares };
}
