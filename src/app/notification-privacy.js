export const NOTIFICATION_PREF = 'brz-notification-privacy';
const modes = ['generic', 'name', 'preview'];

export function notificationMode(storage = globalThis.localStorage) {
  try { const value = storage.getItem(NOTIFICATION_PREF); return modes.includes(value) ? value : 'generic'; }
  catch { return 'generic'; }
}

export function saveNotificationMode(value, storage = globalThis.localStorage) {
  storage.setItem(NOTIFICATION_PREF, modes.includes(value) ? value : 'generic');
}

export function createNotificationPrivacy(D) {
  const active = new Set();
  function show(name, preview, options = {}, request = false) {
    let mode = 'generic';
    try { if (!request && D.blocked() === false) mode = notificationMode(); }
    catch (e) { D.dbg(e, 'notification privacy'); }
    try {
      if (globalThis.Notification?.permission !== 'granted') return;
      const notice = new Notification(mode === 'generic' ? 'Breeze' : name || 'Breeze', {
        ...options, body: mode === 'preview' && preview ? preview : D.t('notifGeneric'),
      });
      active.add(notice);
      notice.addEventListener?.('close', () => active.delete(notice), { once: true });
      return notice;
    } catch (e) { D.dbg(e, 'notification'); }
  }
  function clear() {
    for (const notice of active) { try { notice.close(); } catch (e) { D.dbg(e, 'notification close'); } }
    active.clear();
  }
  return { show, clear };
}
