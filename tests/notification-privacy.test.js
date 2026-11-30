import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createNotificationPrivacy, notificationMode, NOTIFICATION_PREF, saveNotificationMode } from '../src/app/notification-privacy.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const contactListSrc = readFileSync(new URL('../src/app/contact-list.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const sites = [...html.matchAll(/_notificationPrivacy\?\.show\(([\s\S]*?)\);/g)].map(m => m[0]);
const t = key => key === 'notifGeneric' ? 'New message' : key;
afterEach(() => vi.unstubAllGlobals());

function harness(mode, locked = false) {
  const rows = new Map(mode === undefined ? [] : [[NOTIFICATION_PREF, mode]]), notices = [], dbg = vi.fn();
  vi.stubGlobal('localStorage', { getItem: k => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v) });
  vi.stubGlobal('Notification', class {
    static permission = 'granted';
    close = vi.fn();
    constructor(title, options) { this.title = title; this.options = options; notices.push(this); }
  });
  return { rows, notices, dbg, privacy: createNotificationPrivacy({ t, blocked: () => locked, dbg }) };
}

describe('every deployed notification site', () => {
  it('routes requests, calls, group mentions and direct messages through the deployed policy', () => {
    expect(sites).toHaveLength(4);
    expect(html).not.toMatch(/new Notification\s*\(|\.showNotification\s*\(/);
    expect(html).toContain("import { createNotificationPrivacy } from './src/app/notification-privacy.js'");
    expect(sw).toContain("'/src/app/notification-privacy.js'");
    expect(html).toContain('blocked: () => _vault.isBlocked()');
    expect(html).toContain('_notificationPrivacy?.clear(); _messengerCleanup');
    expect(html).toContain("_ac.signal.addEventListener('abort', () => _notificationPrivacy?.clear(), { once: true })");
  });
  it.each(['generic', 'name', 'preview'])('%s respects normal, locked and request cases at every call site', mode => {
    for (const locked of [false, true]) {
      const h = harness(mode, locked);
      for (const site of sites) {
        runInNewContext(site, { _notificationPrivacy: h.privacy, t, contactDisplayName: c => c.name,
          contact: { name: 'Private contact' }, group: { name: 'Private group' }, msg: { groupId: 'group-id' },
          senderName: 'Private sender', text: 'Secret preview', body: 'Secret preview', contactId: 'opaque-id' });
        const notice = h.notices.at(-1), generic = locked || mode === 'generic' || site.includes('breeze-requests');
        expect(notice.title).toBe(generic ? 'Breeze' : site.includes('contactDisplayName(group)') ? 'Private group' : 'Private contact');
        if (generic || mode === 'name') expect(notice.options.body).toBe('New message');
        else expect(notice.options.body).toBe(site.includes('isVideoCall') ? 'voiceCall' : site.includes('senderName') ? '@Private sender: Secret preview' : 'Secret preview');
      }
    }
  });
  it('keeps background push generic even with hostile payload metadata', async () => {
    let push; const showNotification = vi.fn(async () => {});
    const source = sw.slice(sw.indexOf("self.addEventListener('push'"), sw.indexOf('// Resolve a notification'));
    runInNewContext(source, { self: { registration: { showNotification }, addEventListener: (_event, handler) => { push = handler; } }, navigator: { language: 'en' } });
    for (const mode of ['generic', 'name', 'preview']) {
      harness(mode, true);
      await push({ data: { json: () => ({ title: 'Private sender', body: 'Secret text' }) }, waitUntil: p => p });
      expect(showNotification).toHaveBeenLastCalledWith('Breeze', expect.objectContaining({ body: 'New message or request' }));
      expect(JSON.stringify(showNotification.mock.calls)).not.toMatch(/Private sender|Secret text/);
    }
  });
});

describe('preference safety and vault transition', () => {
  it('the delegated settings change saves the select and restores its value on storage failure', () => {
    const src = readFileSync(new URL('../src/app/settings-view.js', import.meta.url), 'utf8');
    const start = src.indexOf("d.addEventListener('change'");
    const source = src.slice(start, src.indexOf('\n    });', start) + '\n    });'.length);
    const h = harness(); let change;
    runInNewContext(source, { d: { addEventListener: (_event, handler) => { change = handler; } }, notificationMode, saveNotificationMode, deps: { _dbg: h.dbg } });
    const target = { dataset: { setting: 'notification-privacy' }, value: 'preview' };
    change({ target }); expect(notificationMode()).toBe('preview');
    globalThis.localStorage.setItem = () => { throw Error('denied'); };
    target.value = 'name'; change({ target });
    expect(target.value).toBe('preview'); expect(h.dbg).toHaveBeenCalled();
  });
  it('defaults to generic for missing, invalid or unreadable preferences, including empty previews', () => {
    for (const mode of [undefined, '', 'invalid', 'generic']) {
      const h = harness(mode); expect(notificationMode()).toBe('generic');
      h.privacy.show('Private', 'secret'); expect(h.notices[0].title).toBe('Breeze');
    }
    const h = harness('preview'); h.privacy.show('', '');
    expect(h.notices[0]).toMatchObject({ title: 'Breeze', options: { body: 'New message' } });
    expect(notificationMode({ getItem() { throw Error('denied'); } })).toBe('generic');
  });
  it('reads the live shared preference and never substitutes a per-account setting', () => {
    const h = harness(); saveNotificationMode('name'); h.privacy.show('Private', 'secret');
    expect(h.rows.get(NOTIFICATION_PREF)).toBe('name'); expect(h.notices[0].options.body).toBe('New message');
    saveNotificationMode('preview'); h.privacy.show('Private', 'secret'); expect(h.notices[1].options.body).toBe('secret');
    saveNotificationMode('invalid'); expect(notificationMode()).toBe('generic');
    expect(() => saveNotificationMode('preview', { setItem() { throw Error('denied'); } })).toThrow('denied');
  });
  it('closes posted notices when quiescing and fails generic on a lock-state error', () => {
    const h = harness('preview'); h.privacy.show('Private', 'secret'); h.privacy.clear();
    expect(h.notices[0].close).toHaveBeenCalledOnce(); h.privacy.clear(); expect(h.notices[0].close).toHaveBeenCalledOnce();
    createNotificationPrivacy({ t, dbg: h.dbg, blocked() { throw Error('unavailable'); } }).show('Private', 'secret');
    expect(h.notices[1].title).toBe('Breeze'); expect(h.dbg).toHaveBeenCalled();
    globalThis.Notification.permission = 'denied'; h.privacy.show('Private', 'secret'); expect(h.notices).toHaveLength(2);
  });
  it('never puts account or contact names in the tab title or badge', () => {
    const source = html.slice(html.indexOf('function _updateTitle('), html.indexOf('// v3.5: SECURITY — Validate URL scheme'));
    const document = {};
    runInNewContext(source + '; _updateTitle(3);', { document });
    expect(document.title).toBe('(3) Breeze');
    expect(contactListSrc).toContain('navigator.setAppBadge(totalUnread)');
    expect(contactListSrc).toContain('window.breeze.setBadge(totalUnread)');
  });
});
