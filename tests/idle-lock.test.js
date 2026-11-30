import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createIdleLock } from '../src/app/idle-lock.js';
import { settingsPanelHtml } from '../src/app/settings-panel.js';

const MS = { SEC: 1000, MIN: 60_000 }, KEY = 'brz-vault-idle-lock';
let hub, controllers, values;
function fixture({ enabled = true, rows = [], floor = 0, aborted = false } = {}) {
  for (const row of rows) values.set(...row);
  const target = new EventTarget(), document = new EventTarget(), ac = new AbortController();
  const bc = { target, onmessage: null, postMessage: data => { for (const peer of hub) if (peer !== bc) peer.onmessage?.({ data }); }, close: vi.fn(() => hub.delete(bc)) };
  hub.add(bc);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => {
    values.set(key, value);
    for (const peer of hub) if (peer !== bc) peer.target.dispatchEvent(Object.assign(new Event('storage'), { key }));
  } };
  let blocked = false;
  const vault = { enabled: () => enabled, isBlocked: () => blocked, assert: () => { if (blocked) throw new Error('blocked'); },
    lock: vi.fn(async () => { blocked = true; }) };
  const dbg = vi.fn();
  if (aborted) ac.abort();
  const idle = createIdleLock({ vault, storage, target, document, signal: ac.signal, MS, channel: bc, powerFloor: () => floor, dbg });
  controllers.push(ac);
  return { idle, vault, storage, target, document, bc, ac, dbg, bump: (type = 'keydown') => target.dispatchEvent(new Event(type)) };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01')); hub = new Set(); controllers = []; values = new Map(); });
afterEach(() => { controllers.forEach(ac => ac.abort()); vi.useRealTimers(); });

describe('vault idle lock', () => {
  it('defaults to ten minutes without any legacy lock records', async () => {
    const a = fixture();
    expect(a.idle.minutes()).toBe(10);
    await vi.advanceTimersByTimeAsync(10 * MS.MIN - 1);
    expect(a.vault.lock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(a.vault.lock).toHaveBeenCalledOnce();
  });
  it.each(['pointerdown', 'keydown', 'touchstart', 'wheel', 'mousemove'])('%s in one tab resets every tab', async type => {
    const a = fixture(), b = fixture();
    await vi.advanceTimersByTimeAsync(9 * MS.MIN);
    a.bump(type);
    await vi.advanceTimersByTimeAsync(10 * MS.MIN - 1);
    expect(a.vault.lock).not.toHaveBeenCalled();
    expect(b.vault.lock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(a.vault.lock).toHaveBeenCalledOnce();
    expect(b.vault.lock).toHaveBeenCalledOnce();
  });
  it('persists policy across account recreation and updates existing tabs via storage events', async () => {
    const a = fixture(), b = fixture();
    a.idle.setMinutes(5);
    expect(values.get(KEY)).toBe('5');
    a.ac.abort();
    expect(fixture().idle.minutes()).toBe(5);
    await vi.advanceTimersByTimeAsync(5 * MS.MIN);
    expect(b.vault.lock).toHaveBeenCalledOnce();
  });
  it('explicit off stops the timer, and re-enabling resumes it in every tab', async () => {
    const a = fixture(), b = fixture();
    a.idle.setMinutes(0);
    await vi.advanceTimersByTimeAsync(120 * MS.MIN);
    expect(a.vault.lock).not.toHaveBeenCalled();
    expect(b.vault.lock).not.toHaveBeenCalled();
    a.bump();
    a.idle.setMinutes(1);
    await vi.advanceTimersByTimeAsync(MS.MIN);
    expect(a.vault.lock).toHaveBeenCalledOnce();
    expect(b.vault.lock).toHaveBeenCalledOnce();
  });
  it.each(['', ' ', 'bad', '-1', '121', '1.5'])('invalid persisted value %j uses the default', value => {
    expect(fixture({ rows: [[KEY, value]] }).idle.minutes()).toBe(10);
  });
  it.each([-1, 121, NaN, 1.5, '5'])('rejects invalid setting %j', value => {
    const a = fixture();
    expect(() => a.idle.setMinutes(value)).toThrow('invalid idle timeout');
    expect(values.has(KEY)).toBe(false);
  });
  it('a failed policy write cannot disable the running timer', async () => {
    const a = fixture();
    a.storage.setItem = () => { throw new Error('disk full'); };
    expect(() => a.idle.setMinutes(0)).toThrow('disk full');
    await vi.advanceTimersByTimeAsync(10 * MS.MIN);
    expect(a.vault.lock).toHaveBeenCalledOnce();
  });
  it('fails closed if the preference cannot be read', async () => {
    const a = fixture();
    a.storage.getItem = () => { throw new Error('unavailable'); };
    await vi.advanceTimersByTimeAsync(10 * MS.MIN);
    expect(a.vault.lock).toHaveBeenCalledOnce();
    expect(a.dbg).toHaveBeenCalledWith(expect.any(Error), 'vault-idle-lock');
  });
  it.each([MS.MIN, 10 * MS.MIN])('obeys the power-mode floor %i', async floor => {
    const a = fixture({ floor, rows: [[KEY, '1']] });
    await vi.advanceTimersByTimeAsync(floor - 1);
    expect(a.vault.lock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(a.vault.lock).toHaveBeenCalledOnce();
  });
  it.each(['focus', 'visibilitychange', 'keydown'])('checks an overdue deadline on resume (%s)', type => {
    const a = fixture({ rows: [[KEY, '1']] });
    vi.setSystemTime(Date.now() + 2 * MS.MIN);
    (type === 'visibilitychange' ? a.document : a.target).dispatchEvent(new Event(type));
    expect(a.vault.lock).toHaveBeenCalledOnce();
  });
  it('cancels timers and listeners on account teardown', async () => {
    const a = fixture(); a.ac.abort();
    a.bump(); a.bc.onmessage({ data: Date.now() });
    await vi.advanceTimersByTimeAsync(11 * MS.MIN);
    expect(a.vault.lock).not.toHaveBeenCalled();
    expect(a.bc.close).toHaveBeenCalledOnce();
  });
  it('ignores malformed broadcasts and clamps future activity', async () => {
    const a = fixture({ rows: [[KEY, '1']] });
    for (const data of [null, {}, 'bad', Infinity, Date.now() + 60 * MS.MIN]) a.bc.onmessage({ data });
    await vi.advanceTimersByTimeAsync(MS.MIN);
    expect(a.vault.lock).toHaveBeenCalledOnce();
  });
  it.each([{ enabled: false }, { aborted: true }])('does not install a tracker for inactive sessions: %j', async options => {
    const a = fixture(options);
    expect(a.idle).toBeNull();
    await vi.advanceTimersByTimeAsync(11 * MS.MIN);
    expect(a.vault.lock).not.toHaveBeenCalled();
  });
  it('shows the setting only for a vault, using existing row classes', () => {
    const v = { t: key => key, esc: String, relays: [] };
    expect(settingsPanelHtml(v)).not.toContain('data-setting="vault-idle-lock"');
    const html = settingsPanelHtml({ ...v, vaultIdleMinutes: 10 });
    expect(html).toContain('<option value="10" selected>');
    expect(html).toContain('settings-row-main i-cur');
  });
});

describe('unchanged legacy idle timer', () => {
  function legacy(rows = []) {
    const target = new EventTarget(), ac = new AbortController(), lock = vi.fn(), storage = new Map(rows);
    controllers.push(ac);
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const source = html.match(/let _idleLockLast = Date.now\(\);[\s\S]*?\}, 15 \* MS.SEC\)\);/)[0];
    runInNewContext(source, { Date, MS, window: target, _ac: ac, _intervals: [], setInterval, localStorage: { getItem: k => storage.get(k) }, _DOM: { get: () => null }, showLockScreen: lock });
    return { target, lock };
  }
  it.each([[], [['brz-lock-hash', 'hash']], [['brz-idle-lock', '1']]].map(rows => ({ rows })))('still requires both legacy records: %j', async ({ rows }) => {
    const a = legacy(rows);
    await vi.advanceTimersByTimeAsync(11 * MS.MIN);
    expect(a.lock).not.toHaveBeenCalled();
  });
  it('still uses its old timeout and resets with local activity', async () => {
    const a = legacy([['brz-lock-hash', 'hash'], ['brz-idle-lock', '1']]);
    await vi.advanceTimersByTimeAsync(30 * MS.SEC);
    a.target.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(45 * MS.SEC);
    expect(a.lock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * MS.SEC);
    expect(a.lock).toHaveBeenCalledOnce();
  });
});
