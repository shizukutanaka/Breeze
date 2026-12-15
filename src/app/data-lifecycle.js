// Local storage, retention, remote wipe and quota recovery.

// db may be the Vault's IndexedDB adapter. Let it seal both records and
// update its inventory in the same transaction as the native writes.
function commitIncoming(db, record, key, previous, next, signal, valid) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['messages', 'identity'], 'readwrite');
    let failure;
    const cancel = () => {
      try { tx.abort(); } catch (err) { if (err.name !== 'InvalidStateError') throw err; }
    };
    const finish = saved => {
      signal.removeEventListener('abort', cancel);
      if (failure || tx.error) reject(failure || tx.error);
      else resolve(saved);
    };
    tx.oncomplete = () => finish(true);
    tx.onabort = () => finish(false);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const identity = tx.objectStore('identity');
      const messages = tx.objectStore('messages');
      const existing = messages.getKey(record.msgId);
      const state = identity.get(key);
      state.onsuccess = () => {
        try {
          // Older sessions predate writeId. Distinguish those from first contact.
          if (existing.result !== undefined || !valid() || (state.result?.writeId ?? !!state.result) !== previous) {
            cancel();
            return;
          }
          messages.put(record);
          identity.put(next, key);
        } catch (error) {
          failure = error;
          cancel();
        }
      };
    } catch (error) {
      failure = error;
      cancel();
    }
  });
}

export function createDataLifecycle(D) {
  // Keep the peer lock until the receiver's history and ratchet both commit.
  // A new copy can then use the same counter if the transaction rolls back.
  async function receiveTransaction(payload, pub, frank, decode) {
    const peer = pub.slice(0, 12);
    return D.exclusive(peer, async () => {
      if (D.signal.aborted || await D.devices.allowed(pub) === false) return;
      let staged;
      const stage = (id, session, previous) => { staged = { id, session, previous }; };
      const body = await D.decryptRaw(payload, pub, frank, null, stage);
      if (!body) return;
      const text = await D.devices.unwrap(body, pub);
      let attempted = false;
      const commit = async record => {
        attempted = true;
        if (!staged) return D.putMessage(record); // legacy messages without a session
        const valid = () => !D.signal.aborted && !D.expired(record);
        if (!valid()) return false;
        try {
          const sealed = await D.seal(record);
          const next = await D.serialize(staged.session);
          const key = 'sess:' + staged.id;
          const saved = await commitIncoming(D.db(), sealed, key, staged.previous, next, D.signal, valid);
          if (saved) D.dirty('messages');
          return saved;
        } catch (err) {
          D.dbg(err, 'receive-commit');
          if (err.name === 'QuotaExceededError') await cleanupOldMessages();
          return false;
        }
      };
      const result = await decode(text, commit);
      // A manifest or deliberately discarded body has no history row.
      if (!attempted && staged && !D.signal.aborted) await D.saveSession(peer, staged.session);
      return result;
    });
  }

  // v3.3: ENTERPRISE — MESSAGE RETENTION POLICY
  // Auto-delete messages older than N days (compliance)
  async function enforceRetentionPolicy() {
    const settings = D.settings();
    if (!settings.retentionDays || settings.retentionDays <= 0) return;
    try {
      const cutoff = Date.now() - (settings.retentionDays * D.MS.DAY);
      const allMsgs = await D.dbGetAll('messages');
      const toDelete = allMsgs.filter(m => m.ts < cutoff && !m.pinned);
      if (toDelete.length === 0) return;
      // v3.3: PERFORMANCE — Batch delete in single transaction
      await new Promise((resolve) => {
        try {
          const tx = D.db().transaction('messages', 'readwrite');
          const os = tx.objectStore('messages');
          for (const m of toDelete) { os.delete(m.msgId); D.replayCache.delete(m.msgId); }
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch(e) { D.dbg(e, 'retention-batch'); resolve(false); }
      });
      D.auditLog('settings', `Retention policy: deleted ${toDelete.length} messages older than ${settings.retentionDays} days`);
    } catch(e) { D.dbg(e, 'retention'); }
  }

  // v3.3: ENTERPRISE — REMOTE WIPE
  // Check server for wipe signal; if found, destroy all local data
  async function checkRemoteWipe() {
    if (!D.api() || !D.myId()) return;
    try {
      const resp = await D.postAPIRaw('/msg/poll', { id: D.myId(), lastTs: 0, ...(await D.queueAuth('msg-poll')) });
      if (!resp.ok) return;
      const data = await resp.json();
      for (const msg of (data.messages || [])) {
        if (msg.type === 'remote_wipe' && msg.from === D.myId()) {
          D.auditLog('security', 'Remote wipe signal received', 'critical');
          // Destroy all data
          const db = D.db();
          const stores = [...db.objectStoreNames];
          for (const store of stores) {
            const tx = db.transaction(store, 'readwrite');
            tx.objectStore(store).clear();
          }
          localStorage.clear();
          sessionStorage.clear();
          D.showToast(D.t('toastWiped'), 'error');
          setTimeout(() => D.reload(), D.CONFIG.TOAST_DURATION_MS);
          return;
        }
      }
    } catch(e) { D.dbg(e, 'remote-wipe-check'); }
  }

  async function cleanupOldMessages() {
    try {
      const allMsgs = await D.dbGetAll('messages');
      if (allMsgs.length < 200) return; // Not enough to clean
      // Sort by timestamp, keep newest 80%
      allMsgs.sort((a, b) => a.ts - b.ts);
      const deleteCount = Math.floor(allMsgs.length * 0.2);
      const toDelete = allMsgs.slice(0, deleteCount).filter(m => !m.pinned && !m.bookmarked);
      // Await the transaction so callers can retry saves after space is freed
      await new Promise((resolve) => {
        const tx = D.db().transaction('messages', 'readwrite');
        const store = tx.objectStore('messages');
        for (const m of toDelete) store.delete(m.msgId);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
      D.dbg(null, 'Cleaned ' + toDelete.length + ' old messages (quota recovery)');
    } catch(e) { D.dbg(e, 'cleanup'); }
  }

  return { enforceRetentionPolicy, checkRemoteWipe, cleanupOldMessages, receiveTransaction };
}
