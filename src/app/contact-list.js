// Contact-list rendering and row actions, extracted from initMessenger.
// Dependencies are live accessors: account and list state can change across awaits.
export function createContactList(D) {
  const typingTimers = new Map();
  // The tab cancelling delivery may have an older snapshot than the tab that sent.
  // Remove just this recipient from the current stored outbox and mesh snapshot.
  function dropStoredPeer(id) {
    return new Promise((resolve, reject) => {
      const tx = D.db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      const mesh = store.get('mesh-relay:v1');
      mesh.onsuccess = () => {
        if (!mesh.result?.targets?.[id] || D.signal.aborted) return;
        delete mesh.result.targets[id];
        store.put(mesh.result, 'mesh-relay:v1');
      };
      const request = store.get('outbox');
      request.onsuccess = () => {
        const outbox = request.result;
        if (!outbox || D.signal.aborted) return;
        for (const pub of Object.keys(outbox)) if (pub.slice(0, 12) === id) delete outbox[pub];
        store.put(outbox, 'outbox');
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }

  function closeDeleted(id) {
    D.discardDraft?.(id);
    for (const pub of Object.keys(D.peers)) {
      if (pub.slice(0, 12) !== id) continue;
      D.peers[pub].transition('CLOSED');
      D.peers[pub].pc?.close();
      delete D.peers[pub];
    }
    if (D.activeContact?.id !== id) return;
    D.activeContact = null;
    D._DOM.get('msg-messages').replaceChildren();
    D._DOM.get('msg-conv-name').textContent = D.t('uiSelectContact');
    D._DOM.get('msg-input-bar').classList.add('hidden');
  }

  function cancelPending(id, persist, deleted = false) {
    D.cancelFile?.(id);
    D.dropPeerRelay?.(id);
    const cleanup = D.retryStore.cancelRecipient(id, persist, deleted);
    const schedules = D.cancelScheduled(id, persist);
    for (const pub of D._outbox.keys()) if (pub.slice(0, 12) === id) D._outbox.delete(pub);
    D.refreshOutbox();
    if (deleted) closeDeleted(id);
    if (!persist) return;
    D.broadcast(deleted ? 'contact-deleting' : 'contact-blocked', { account: D.myId, id });
    return Promise.all([cleanup, schedules, dropStoredPeer(id)]).then(() => true, e => {
      D._dbg(e, 'contact-cleanup');
      if (!D.signal.aborted) D.showToast(D.t('errUnknown'), 'error');
      return false;
    });
  }
  function onContactChange({ data: event }) {
    if (!event?.data?.id || event.data.account !== D.myId || D.signal.aborted) return;
    if (event.type === 'history-cleared' && event.data.ids instanceof Set) applyClear(event.data.id, event.data.ids, false);
    if (event.type === 'contact-blocked' || event.type === 'contact-deleting') cancelPending(event.data.id, false, event.type === 'contact-deleting');
    if (event.type === 'contact-deleted') D.refresh();
  }

  const clearedPreview = { lastMsg: '', lastMsgSender: '', lastMsgAt: 0, unread: 0 };
  function resetPreview(contact) {
    Object.assign(contact, clearedPreview);
    delete contact.lastMsgRef;
    delete contact.lastDisappearAt;
  }

  const messageId = item => item.meta?.msgId || D.myId + ':' + item.ts;
  function applyClear(id, ids, persist) {
    if (D.signal.aborted || D.blocked()) return;
    for (const [pub, items] of D._outbox) {
      if (pub.slice(0, 12) !== id) continue;
      const keep = items.filter(item => !ids.has(messageId(item)));
      if (keep.length) D._outbox.set(pub, keep);
      else D._outbox.delete(pub);
    }
    const cleanup = D.retryStore.cancelHistory(id, ids, persist);
    D.refreshOutbox();
    const active = D.activeContact;
    if (active?.id === id && (!active.lastMsgRef || ids.has(active.lastMsgRef.id))) resetPreview(active);
    D.clearHistoryView(id, ids);
    D.refresh();
    return cleanup;
  }

  function clearStoredOutbox(tx, id, pub, ids) {
    const settings = tx.objectStore('settings'), identity = tx.objectStore('identity');
    const pending = settings.get('outbox');
    pending.onsuccess = () => {
      const outbox = pending.result, items = outbox?.[pub];
      if (!items?.length) return;
      const removed = items.filter(item => ids.has(messageId(item)));
      if (!removed.length) return;
      outbox[pub] = items.filter(item => !ids.has(messageId(item)));
      if (!outbox[pub].length) delete outbox[pub];
      settings.put(outbox, 'outbox');
      const session = identity.get('sess:' + id);
      session.onsuccess = () => {
        const header = D.pendingHeader(session.result, removed);
        if (header) identity.put({ ...session.result, _pkm: header }, 'sess:' + id);
      };
    };
  }

  // One vault-aware transaction, including expired rows hidden by the UI.
  // Read the current contact and queue, not snapshots captured when the tab opened.
  function clearStoredHistory(id, pub) {
    return new Promise((resolve, reject) => {
      const tx = D.db.transaction(['contacts', 'messages', 'settings', 'identity'], 'readwrite');
      const contacts = tx.objectStore('contacts'), messages = tx.objectStore('messages');
      const cancel = () => tx.abort();
      D.signal.addEventListener('abort', cancel, { once: true });
      let ids;
      tx.onabort = tx.oncomplete = event => {
        D.signal.removeEventListener('abort', cancel);
        if (event.type === 'abort') reject(tx.error || new Error('History clear aborted'));
        else resolve(ids);
      };
      const contact = contacts.get(id);
      contact.onsuccess = () => {
        if (!contact.result || contact.result.pubB64 !== pub) return cancel();
        resetPreview(contact.result);
        contacts.put(contact.result);
      };
      const keys = messages.index('contact').getAllKeys(id);
      keys.onsuccess = () => {
        ids = new Set(keys.result);
        for (const key of ids) messages.delete(key);
        if (pub) clearStoredOutbox(tx, id, pub, ids);
      };
    });
  }

  async function clearHistory(contact, current) {
    const { id, pubB64 } = contact;
    try {
      // The peer lock retries a rejected callback without Web Locks. Never
      // run a destructive transaction twice against a potentially newer chat.
      const result = await D.withPeerLock(id, async () => {
        if (!current()) return {};
        try { return { ids: await clearStoredHistory(id, pubB64) }; }
        catch (error) { return { error }; }
      });
      if (result.error) throw result.error;
      const { ids } = result;
      if (!ids || D.signal.aborted || D.blocked()) return;
      D.dirty('messages');
      D.dirty('contacts');
      D.broadcast('history-cleared', { account: D.myId, id, ids });
      await applyClear(id, ids, true);
    } catch (e) {
      D._dbg(e, 'clear-history');
      if (!D.signal.aborted && !D.blocked()) D.showToast(D.t('errUnknown'), 'error');
    }
  }

  function deleteConversation(id) {
    return new Promise((resolve, reject) => {
      const tx = D.db.transaction(['contacts', 'messages', 'identity'], 'readwrite');
      const messages = tx.objectStore('messages');
      const keys = messages.index('contact').getAllKeys(id);
      keys.onsuccess = () => {
        for (const key of keys.result) messages.delete(key);
      };
      tx.objectStore('identity').delete('sess:' + id);
      tx.objectStore('contacts').delete(id);
      tx.oncomplete = () => resolve(keys.result.length);
      tx.onabort = () => reject(tx.error);
    });
  }
  function showTyping(contactId) {
    clearTimeout(typingTimers.get(contactId));
    D._typingContacts[contactId] = Date.now();
    D.refresh();
    typingTimers.set(contactId, setTimeout(() => {
      typingTimers.delete(contactId);
      delete D._typingContacts[contactId];
      if (!D.signal.aborted) D.refresh();
    }, D.CONFIG.TYPING_TIMEOUT_MS));
  }

  // Read and patch in the same vault-aware transaction: a newer message or a
  // changed unread count must not be overwritten by an old contact snapshot.
  function messageChanged(message, write) {
    if (D.signal.aborted) return;
    const { contactId, msgId, ts, deleted } = message;
    try {
      const tx = D.db.transaction('contacts', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('contacts');
      const request = store.get(contactId);
      const cancel = () => tx.abort();
      D.signal.addEventListener('abort', cancel, { once: true });
      let preview;
      request.onsuccess = () => {
        const contact = request.result;
        if (!contact || contact.lastMsgAt !== ts || contact.lastDisappearAt <= Date.now()) return;
        // Legacy previews only have a timestamp. New ones disambiguate two
        // group members posting in the same millisecond.
        if (contact.lastMsgRef?.ts === ts && contact.lastMsgRef.id !== msgId) return;
        preview = {
          lastMsg: deleted ? D.t('deleted') : D.sliceNoSplit(message.text, contact.isGroup && !message.mine ? 30 : 40),
          lastMsgAt: ts, lastMsgRef: { id: msgId, ts }, lastDisappearAt: contact.lastDisappearAt,
          lastMsgSender: !deleted && contact.isGroup && !message.mine ? message.senderName || contact.lastMsgSender : '',
        };
        if (write) store.put({ ...contact, ...preview });
      };
      tx.onabort = tx.oncomplete = event => {
        D.signal.removeEventListener('abort', cancel);
        if (D.signal.aborted) return;
        if (event.type === 'abort') { D._dbg(tx.error, 'contact-preview'); return; }
        if (!preview) return;
        if (write) D.dirty('contacts');
        const active = D.activeContact;
        if (active?.id === contactId && !(active.lastMsgAt > ts)) Object.assign(active, preview);
        D.refresh();
      };
    } catch (e) { D._dbg(e, 'contact-preview'); }
  }

  async function renderContacts() {
    D._requests?.refresh().catch(e => D._dbg(e, 'requests-refresh'));
    D.renderSelfCard().catch(e => D._dbg(e, 'self-card-render')); if (D._listTab === 'calls') { await globalThis.__breezeCallHistoryUI?.render(); return; } // Calls mode: the history module owns the list surface
    const contacts = await D.dbGetAll('contacts'); D._nameTools?.setContacts(contacts);
    const el = D._DOM.get('msg-contacts');
    // v3.3: PERFORMANCE — Use DocumentFragment for batch DOM insertion
    const frag = document.createDocumentFragment();
    // v3.1: Sort by selected mode (the Contacts tab forces name order)
    const _effSort = D._listTab === 'contacts' ? 'name' : D._contactSort;
    if (_effSort === 'name') contacts.sort((a, b) => D._collator.compare(D.contactDisplayName(a), D.contactDisplayName(b)));
    else if (_effSort === 'unread') contacts.sort((a, b) => (b.unread || 0) - (a.unread || 0) || (b.lastMsgAt || 0) - (a.lastMsgAt || 0));
    else contacts.sort((a, b) => (b.lastMsgAt || b.addedAt) - (a.lastMsgAt || a.addedAt));
    // Pinned contacts always on top
    contacts.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    // v3.1: Apply folder filter
    let filtered = contacts.filter(c => {
      if (D._listTab === 'contacts') return !c.archived && !c.isGroup; // Contacts tab: friends only, the folder filter belongs to Chats
      if (c.archived && D._activeFolder !== 'all') return false;
      if (D._activeFolder === 'unread') return c.unread > 0;
      if (D._activeFolder === 'groups') return c.isGroup;
      if (D._activeFolder === 'labels') {
        if (D._activeLabel) return (c.labels || []).includes(D._activeLabel);
        return (c.labels || []).length > 0;
      }
      return !c.archived;
    });
    // v3.2: Apply text search filter
    if (D._contactFilter) {
      const words = D._contactFilter.split(/\s+/).filter(Boolean);
      filtered = filtered.filter(c => {
        // v3.6: Search includes @alias, notes, and Breeze ID
        const haystack = [(c.name || ''), (c.profileName || ''), (c.alias ? '@' + c.alias : ''), (c.id || ''), (c.notes || ''), (c.lastMsg || ''), (D._drafts[c.id] || ''), ...(c.labels || [])].join(' ').toLowerCase();
        return words.every(w => haystack.includes(w));
      });
    }
    // Update folder tab counts
    const counts = { all: contacts.filter(c => !c.archived).length, unread: contacts.filter(c => c.unread > 0).length, groups: contacts.filter(c => c.isGroup).length, labels: contacts.filter(c => (c.labels || []).length > 0).length };
    document.querySelectorAll('.folder-tab').forEach(tab => {
      const f = tab.dataset.folder;
      const cnt = counts[f] || 0;
      const existing = tab.querySelector('.bdg-count');
      if (cnt > 0 && f !== 'all') {
        if (existing) existing.textContent = cnt; else { const s = document.createElement('span'); s.className = 'bdg bdg-count'; s.textContent = cnt; tab.appendChild(s); }
      } else if (existing) existing.remove();
    });
    // v3.4: Section headers (Gmail-style time grouping) for "All" tab
    let _lastSection = '';
    let _contactIdx = 0;
    for (let ci = 0; ci < filtered.length; ci++) {
      const c = filtered[ci];
      // Section header — only in All/Labels view, when sorted by recent
      if ((D._activeFolder === 'all' || D._activeFolder === 'labels') && _effSort === 'recent' && !D._contactFilter) {
        const section = c.pinned ? D.t('infoPinned') : D.getTimeSection(c.lastMsgAt || c.addedAt);
        if (section !== _lastSection) {
          _lastSection = section;
          const hdr = document.createElement('div');
          hdr.className = 'section-header';
          hdr.textContent = section;
          frag.appendChild(hdr);
        }
      }
      const isOnline = !c.isGroup && (D.peers[c.pubB64]?.connected || D._presenceCache[c.id] || false);
      const div = document.createElement('div');
      div.className = 'contact' + (D.activeContact?.id === c.id ? ' active' : '') + (c.blocked ? ' contact-blocked' : '') + (c.unread > 0 ? ' unread' : ''); if (D.activeContact?.id === c.id) div.setAttribute('aria-current', 'true');
      // v3.3: Roving tabindex (WCAG 2.1.1 keyboard navigation)
      div.tabIndex = (D.activeContact?.id === c.id || (!D.activeContact && ci === 0)) ? 0 : -1;
      div.setAttribute('role', 'listitem');
      div.setAttribute('aria-label', D.contactDisplayName(c) + (c.unread ? ', ' + D.t('ariaUnread', c.unread) : '') + (c.isGroup ? '' : isOnline ? ', ' + D.t('statusOnline') : ', ' + D.t('statusOffline')));
      // v3.5: Presence dot (online/away/offline)
      // v3.6: Enhanced presence dot — shows P2P quality when connected
      const initial = c.isGroup ? D._iconSlot('users') : (c.avatarImg ? `<img class="avatar-img" src="${D.esc(c.avatarImg)}" alt="">` : D.esc((D.contactDisplayName(c) || '?')[0].toUpperCase()));
      const avatarBg = c.isGroup ? 'var(--gd)' : `hsl(${(c.name||'').charCodeAt(0) * 37 % 360}, 40%, 30%)`;
      let presenceClass = '';
      let presenceTitle = '';
      if (!c.isGroup) {
        const peer = D.peers[c.pubB64];
        if (peer?.connected) {
          presenceClass = 'p2p';
          presenceTitle = D.t('connP2P');
        } else if (isOnline) {
          presenceClass = 'online';
          presenceTitle = D.t('connRelay');
        } else {
          presenceClass = 'offline';
          presenceTitle = D.t('statusOffline');
        }
      }
      const presenceDot = presenceClass ? `<span class="presence-dot ${presenceClass}" role="img" aria-label="${presenceTitle}" title="${presenceTitle}"></span>` : '';
      const pinLabel = c.pinned ? D.t('unpin') : D.t('pin');
      const prefix = (c.blocked ? D._statusIcon('block', 'infoBlocked') : '') + (c.pinned ? D._statusIcon('pin', 'infoPinned') : '') + (c.muted ? D._statusIcon('mute', 'infoMuted') : '');
      // v3.4: Label chips for contact
      const labelHtml = (c.labels || []).map((l, i) => `<span class="contact-label" data-color="${D.LABEL_COLORS[i % D.LABEL_COLORS.length]}">${D.esc(l)}</span>`).join('');
      // LINE-style calendar time for last activity (see D.listTime)
      const lastTime = c.lastMsgAt ? D.listTime(c.lastMsgAt) : '';
      const draftText = D._drafts[c.id];
      let previewText;
      // v3.6: Typing indicator in contact list (highest priority preview)
      const isTyping = D._typingContacts[c.id] && (Date.now() - D._typingContacts[c.id]) < 5000;
      if (isTyping) previewText = `<span class="color-g"><em>${D.t('typing')}</em></span>`;
      else if (draftText) previewText = `<span class="color-r">${D.t('draftLabel')}:</span> ${D.esc(draftText.slice(0, 30))}`;
      else if (c.isGroup && c.lastMsgSender && c.lastMsg) previewText = `<span class="color-t2">${D.esc(D.contactDisplayName({ name: c.lastMsgSender }))}:</span> ${D.esc(c.lastMsg)}`;
      else previewText = D.esc(c.lastMsg || '');
      D.safeSetHTML(div, `<div class="avatar" style="background:${avatarBg}">${initial}${presenceDot}</div><div class="info"><div class="name">${typeof D._contactVerify !== 'undefined' && D._contactVerify ? await D._contactVerify.label(c, true) : ''}${prefix}${D.esc(D.contactDisplayName(c))}${D.contactPeerNameHtml(c)}${D._nameTools?.warningHtml(c) || ''}${labelHtml}${D.safetyMarker ? D.safetyMarker(c) : ''}</div><div class="preview">${previewText}</div></div><div class="meta">${lastTime ? `<div class="time">${lastTime}</div>` : ''}${c.unread > 0 ? `<span class="bdg bdg-row">${c.unread}</span>` : ''}</div>`);
      div.onclick = () => D.openConversation(c);
      // v3.6: Swipe-left-to-archive on contact (iOS Mail/WhatsApp pattern)
      if (D.IS_TOUCH) {
        let _cx = 0, _cdx = 0, _cswiping = false;
        div.addEventListener('touchstart', (e) => { _cx = e.touches[0].clientX; _cdx = 0; _cswiping = false; }, { passive: true });
        div.addEventListener('touchmove', (e) => {
          _cdx = e.touches[0].clientX - _cx;
          if (_cdx < -15) _cswiping = true;
          if (_cswiping) {
            const dx = Math.max(_cdx, -100);
            div.classList.add('swiping');
            div.style.transform = `translateX(${dx}px)`;
          }
        }, { passive: true });
        div.addEventListener('touchend', () => {
          if (_cswiping && _cdx < -60) {
            D.haptic.tap();
            c.archived = !c.archived;
            D.dbPut('contacts', c).then(() => renderContacts()).catch(err => D._dbg(err, 'archive-swipe'));
            D.showToast(c.archived ? (D.t('archived')) : (D.t('unarchived')), 'info');
          }
          div.classList.remove('swiping');
          div.classList.add('swipe-back');
          // Same reassert-on-mask-removal bug as the message swipe-to-reply handler
          // above: .swipe-back's !important only hides the inline translateX(dx) set
          // during the drag, it never clears it, so the row snaps back OUT once the
          // class comes off. Worse here than for messages: crossing the archive
          // threshold re-renders the list (renderContacts()), which happens to paper
          // over the bug — a swipe released BELOW threshold never re-renders, so that
          // row is permanently offset with no other code path that would ever fix it.
          div.style.transform = '';
          setTimeout(() => div.classList.remove('swipe-back'), D.CONFIG.SWIPE_BACK_MS);
          _cswiping = false;
        }, { passive: true });
      }
      div.onkeydown = (e) => {
        if (e.key === 'Enter') D.openConversation(c);
        // v3.3: Roving tabindex arrow navigation
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const items = [...el.querySelectorAll('.contact')];
          const idx = items.indexOf(div);
          const next = e.key === 'ArrowDown' ? items[idx + 1] : items[idx - 1];
          if (next) { div.tabIndex = -1; next.tabIndex = 0; next.focus(); }
        }
      };
      div.oncontextmenu = async (e) => {
        e.preventDefault();
        const blockLabel = c.blocked ? D.t('unblockContact') : D.t('blockContact');
        const muteLabel = c.muted ? D.t('unmuteContact') : D.t('muteContact');
        const archiveLabel = c.archived ? D.t('unarchived') : D.t('archived');
        // VIP = "this person still reaches me in focus mode". The inverse of mute, and the
        // only input the local importance rule takes from the user.
        const vipLabel = c.vip ? D.t('vipOff') : D.t('vipOn');
        const menuItems = c.isGroup ? [
          { label: D.t('rename'), action: 'rename' },
          { label: pinLabel, action: 'pin' },
          { label: muteLabel, action: 'mute' },
          { label: vipLabel, action: 'vip' },
          { label: archiveLabel, action: 'archive' },
          { label: D.t('labelContact'), action: 'label' },
          ...(c.unread > 0 ? [{ label: D.t('markRead'), action: 'markread' }] : []),
          '---',
          { label: D.t('delete'), action: 'delete', danger: true },
        ] : [
          { label: D.t('rename'), action: 'rename' },
          { label: D.t('contactInfo'), action: 'info' },
          { label: D.t('safetyNumber'), action: 'safety' },
          { label: D.t('contactHomeBtn'), action: 'home' },
          { label: pinLabel, action: 'pin' },
          { label: muteLabel, action: 'mute' },
          { label: vipLabel, action: 'vip' },
          { label: archiveLabel, action: 'archive' },
          { label: blockLabel, action: 'block' },
          { label: D.t('labelContact'), action: 'label' },
          ...(c.unread > 0 ? [{ label: D.t('markRead'), action: 'markread' }] : []),
          '---',
          { label: D.t('delete'), action: 'delete', danger: true },
        ];
        const action = await D.showContextMenu(e.clientX, e.clientY, menuItems);
        if (action === 'rename') {
          const newName = await D.showPrompt(D.t('newNamePrompt'), c.name);
          if (newName && newName.trim()) await D.setContactNickname(c, newName);
        } else if (action === 'info') {
          D.showContactInfo(c);
        } else if (action === 'delete') {
          if (!await D.showConfirm(D.t('confirmDeleteContact', c.name), { danger: true, okText: D.t('delete') })) return;
          if (D.signal.aborted) return;
          if (!await cancelPending(c.id, true, true) || D.signal.aborted) return;
          // Server-backed groups must leave/delete server-side too, or member id/pub/name stay readable in KV for the full 30-day TTL to anyone holding the invite token.
          if (c.isGroup && c.joinToken && (globalThis.__brzApiReady?.() ?? !!D.API)) {
            try {
              const isCreator = c.createdBy === D.myId;
              const gTs = Date.now();
              const gAction = isCreator ? 'delete' : 'leave';
              const gSig = await D.signMessage(`breeze-group-${gAction}:${c.joinToken}:${D.myId}:${gTs}:`);
              const gBody = isCreator ? { token: c.joinToken, adminId: D.myId, ts: gTs } : { token: c.joinToken, memberId: D.myId, ts: gTs };
              if (gSig) gBody.sig = gSig;
              const gResp = await D.postAPIRaw('/group/' + gAction, gBody);
              D.showToast(D.t(gResp.ok ? (isCreator ? 'toastGroupDeleted' : 'toastGroupLeft') : (isCreator ? 'toastGroupDeleteFail' : 'toastGroupLeaveFail')), gResp.ok ? 'info' : 'error');
            } catch(e) { D._dbg(e, 'group-leave-delete'); D.showToast(D.t(c.createdBy === D.myId ? 'toastGroupDeleteFail' : 'toastGroupLeaveFail'), 'error'); }
          }
          if (D.signal.aborted) return;
          let count;
          try { count = await deleteConversation(c.id); }
          catch(e) { D._dbg(e, 'contact-delete'); D.showToast(D.t('errUnknown'), 'error'); return; }
          if (D.signal.aborted) return;
          D.broadcast('contact-deleted', { account: D.myId, id: c.id });
          D.showToast(D.t('contactDeleted'), 'info');
          D.auditLog('contact', 'Deleted contact: ' + c.name + ' (' + count + ' messages removed)', 'warn');
          renderContacts();
        } else if (action === 'safety') {
          D.showSafetyNumber(c);
        } else if (action === 'home') {
          await D._setContactHomeFlow(c);
        } else if (action === 'pin') {
          c.pinned = !c.pinned;
          await D.dbPut('contacts', c);
          renderContacts();
        } else if (action === 'block') {
          c.blocked = !c.blocked;
          const cleanup = c.blocked && cancelPending(c.id, true);
          if (D.activeContact?.id === c.id) D.activeContact.blocked = c.blocked;
          await D.dbPut('contacts', c);
          D.auditLog('contact', (c.blocked ? 'Blocked' : 'Unblocked') + ' ' + c.name, c.blocked ? 'warn' : 'info');
          if (c.blocked && D.peers[c.pubB64]) { D.peers[c.pubB64].transition('CLOSED'); D.peers[c.pubB64].pc?.close(); delete D.peers[c.pubB64]; }
          await cleanup;
          renderContacts();
        } else if (action === 'vip') {
          c.vip = !c.vip;
          if (c.vip) c.muted = false; // VIP and mute are opposites — holding both is incoherent
          await D.dbPut('contacts', c);
          D.showToast(D.t(c.vip ? 'vipSet' : 'vipCleared', c.name), 'info');
          renderContacts();
        } else if (action === 'mute') {
          c.muted = !c.muted;
          if (c.muted) c.vip = false;
          await D.dbPut('contacts', c);
          renderContacts();
        } else if (action === 'label') {
          const current = (c.labels || []).join(', ');
          const val = await D.showPrompt(D.t('labelPrompt') + ' — ' + D.esc(D.contactDisplayName(c)) + ':', current, { placeholder: D.t('labelPrompt') });
          if (val !== null) {
            c.labels = val.split(',').map(s => s.trim()).filter(Boolean);
            await D.dbPut('contacts', c);
            D.auditLog('contact', 'Labels updated for ' + c.name + ': ' + (c.labels.join(', ') || 'none'));
            renderContacts();
            if (D._activeFolder === 'labels') D.renderLabelFilter();
          }
        } else if (action === 'archive') {
          c.archived = !c.archived;
          await D.dbPut('contacts', c);
          renderContacts();
          D.showToast(c.archived ? D.t('archived') : D.t('unarchived'), 'info');
        } else if (action === 'markread') {
          c.unread = 0;
          await D.dbPut('contacts', c);
          renderContacts();
        }
      };
      frag.appendChild(div);
    }
    // v3.3: Empty state when no contacts in current filter/folder
    if (filtered.length === 0) {
      const folder = D._activeFolder;
      const showAllAction = { label: D.t('emptyShowAllChats'), primary: true, onClick: () => document.querySelector('.folder-tab[data-folder="all"]')?.click() };
      let text, actions = [];
      if (D._contactFilter) {
        text = D.t('uiNoMatches', '"' + D._contactFilter + '"');
        const input = D._DOM.get('contact-filter');
        actions = [{ label: D.t('emptyClearSearch'), primary: true, onClick: () => { input.value = ''; D._contactFilter = ''; renderContacts(); input.focus(); } }];
      } else if (folder === 'unread') { text = D.t('uiAllCaughtUp'); actions = [showAllAction]; }
      else if (folder === 'groups') { text = D.t('uiNoGroups'); actions = [{ label: D.t('addOptionGroup'), primary: true, onClick: () => D._showAddContactPanel('group') }]; }
      else if (folder === 'labels') { text = D._activeLabel ? D.t('labelFilterEmpty', D._activeLabel) : D.t('labelNoneContacts'); actions = [showAllAction]; }
      else {
        text = contacts.length === 0 ? D.t('emptyOnboard') : D.t('uiAddFirst');
        if (contacts.length === 0) actions = [
          { label: D.t('shareMyContact'), primary: true, onClick: () => D.shareInvite() },
        ];
      }
      frag.appendChild(D._emptyState(text, actions));
    }
    // The self card lives INSIDE the list (first child) so it scrolls with
    // it; move it into the fragment so replaceChildren keeps it on top.
    const selfCard = D._DOM.get('msg-self-card');
    if (selfCard) frag.insertBefore(selfCard, frag.firstChild);
    // v3.3: PERFORMANCE — Single DOM mutation (replaceChildren flushes layout once)
    el.replaceChildren(frag);
    // v3.5: Update folder tab badges
    const totalUnread = contacts.reduce((s, c) => s + (c.unread || 0), 0);
    const unreadContacts = contacts.filter(c => c.unread > 0).length;
    const groupUnread = contacts.filter(c => c.isGroup && c.unread > 0).length;
    const b1 = D._DOM.get('badge-all');
    const b2 = D._DOM.get('badge-unread');
    const b3 = D._DOM.get('badge-groups'); const b4 = D._DOM.get('tab-badge-chats');
    if (b1) b1.textContent = totalUnread > 0 ? totalUnread : '';
    if (b2) b2.textContent = unreadContacts > 0 ? unreadContacts : '';
    if (b3) b3.textContent = groupUnread > 0 ? groupUnread : ''; if (b4) b4.textContent = totalUnread > 0 ? totalUnread : ''; // Chats bottom tab rides the same total
    // v3.1: Update page title + favicon with unread count
    D._updateTitle(totalUnread);
    D.updateFaviconBadge(totalUnread);
    // v3.1: Update P2P connection count
    const peerCount = Object.values(D.peers).filter(p => p.connected).length;
    const pcEl = D._DOM.get('peer-count');
    if (pcEl) pcEl.textContent = peerCount > 0 ? '🟢' + peerCount : '';
    // v3.2: Update app badge (PWA)
    if (navigator.setAppBadge) {
      try { totalUnread > 0 ? navigator.setAppBadge(totalUnread) : navigator.clearAppBadge(); } catch(e) {}
    }
    if (window.breeze?.setBadge) {
      try { window.breeze.setBadge(totalUnread); } catch(e) {}
    }
  }
  return { renderContacts, messageChanged, showTyping, onContactChange, clearHistory };
}
