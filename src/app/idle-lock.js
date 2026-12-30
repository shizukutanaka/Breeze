const KEY = 'brz-vault-idle-lock';
const validMinutes = value => Number.isInteger(value) && value >= 0 && value <= 120;

export function createIdleLock({ vault, storage, target, document, signal, MS, powerFloor, dbg, channel }) {
  if (!vault.enabled() || signal.aborted) return null;
  channel = channel === undefined ? new BroadcastChannel('breeze-vault-idle-v1') : channel;
  let last = Date.now(), sent = -Infinity, timer, stopped = false;
  const active = () => !stopped && !vault.isBlocked();
  const minutes = () => {
    const raw = storage.getItem(KEY), value = raw !== null && /^\d+$/.test(raw) ? Number(raw) : 10;
    return validMinutes(value) ? value : 10;
  };
  const lock = () => {
    stopped = true; clearTimeout(timer);
    Promise.resolve(vault.lock()).catch(e => dbg(e, 'vault-idle-lock'));
  };
  const fail = e => { dbg(e, 'vault-idle-lock'); if (active()) lock(); };
  function arm() {
    clearTimeout(timer);
    if (!active()) return;
    const duration = minutes() * MS.MIN;
    if (duration) timer = setTimeout(check, Math.max(MS.SEC, last + duration - Date.now(), powerFloor()));
  }
  function check() {
    if (!active()) return;
    try {
      const duration = minutes() * MS.MIN;
      if (duration && Date.now() - last >= duration) lock();
      else arm();
    } catch (e) { fail(e); }
  }
  function activity() {
    if (!active()) return;
    try {
      const duration = minutes() * MS.MIN;
      if (duration && Date.now() - last >= duration) { lock(); return; }
      last = Date.now();
      if (last - sent >= MS.SEC) { channel?.postMessage(last); sent = last; }
    } catch (e) { fail(e); }
  }
  if (channel) channel.onmessage = ({ data }) => {
    if (active() && Number.isFinite(data)) last = Math.max(last, Math.min(Date.now(), data));
  };
  for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel', 'mousemove']) target.addEventListener(type, activity, { passive: true, signal });
  target.addEventListener('storage', e => { if (e.key === KEY || e.key === null) check(); }, { signal });
  target.addEventListener('focus', check, { signal });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); }, { signal });
  signal.addEventListener('abort', () => { stopped = true; clearTimeout(timer); channel?.close(); }, { once: true });
  try { activity(); arm(); } catch (e) { fail(e); }
  return {
    minutes,
    setMinutes(value) {
      if (!validMinutes(value)) throw new Error('invalid idle timeout');
      vault.assert(); storage.setItem(KEY, String(value)); arm();
    },
    powerModeChanged() {
      try { if (active()) arm(); } catch (e) { fail(e); }
    },
  };
}
