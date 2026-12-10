import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMG_COMPRESS_MODES, storedImgCompress, createSettingsView } from '../src/app/settings-view.js';
import { settingsPanelHtml } from '../src/app/settings-panel.js';

// Image compression default (D2): measured on current main, the send
// path defaulted to 'off' when nothing was stored, and the ONLY way to
// change it was the /compress slash command — no Settings control
// existed. On a slow link an original-size photo then stalls or hits
// the relay size limit. These tests pin the fix: 'auto' is the default
// everywhere the mode is read, a stored choice always wins, the mode is
// re-read on every send, and Settings → Display exposes the choice.

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');

function storageStub(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

describe('storedImgCompress (settings side)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('defaults to auto when nothing is stored', () => {
    vi.stubGlobal('localStorage', storageStub());
    expect(storedImgCompress()).toBe('auto');
  });
  it('honours every stored choice', () => {
    for (const mode of IMG_COMPRESS_MODES) {
      vi.stubGlobal('localStorage', storageStub({ 'brz-img-compress': mode }));
      expect(storedImgCompress()).toBe(mode);
    }
  });
  it('falls back to auto on a corrupt stored value or a throwing store', () => {
    vi.stubGlobal('localStorage', storageStub({ 'brz-img-compress': 'loud' }));
    expect(storedImgCompress()).toBe('auto');
    vi.stubGlobal('localStorage', { getItem() { throw new Error('denied'); } });
    expect(storedImgCompress()).toBe('auto');
  });
});

describe('inline send path (index.html)', () => {
  function loadMode(localStorage) {
    const start = html.indexOf('function _imgCompressMode()');
    expect(start).toBeGreaterThan(-1);
    const src = html.slice(start, html.indexOf('\n  }', start) + 4);
    return new Function('localStorage', src + '\nreturn _imgCompressMode;')(localStorage);
  }
  it('the boot default and the per-send mode both fall back to auto', () => {
    expect(html).toContain("localStorage.getItem('brz-img-compress') || 'auto'");
    expect(loadMode(storageStub())()).toBe('auto');
    expect(loadMode(storageStub({ 'brz-img-compress': 'off' }))()).toBe('off');
    expect(loadMode(storageStub({ 'brz-img-compress': 'lossless' }))()).toBe('lossless');
    expect(loadMode(storageStub({ 'brz-img-compress': 'loud' }))()).toBe('auto');
  });
  it('_compressImage consults the per-send mode (Settings changes apply without reload)', () => {
    const start = html.indexOf('async function _compressImage(file)');
    expect(start).toBeGreaterThan(-1);
    const src = html.slice(start, html.indexOf('\n  }', start));
    expect(src).toContain('const mode = _imgCompressMode();');
    expect(src).toContain("if (mode === 'off') return file;");
  });
});

describe('settings panel + change handler', () => {
  const panelValues = (over = {}) => ({
    t: (k) => k, esc: (x) => String(x), myName: 'Name',
    hideReadReceipts: false, readReceiptDelay: false, hideTyping: false, relayOnly: false, ktBlock: false,
    showPeerName: true, callHistoryLog: true, notifSound: true, sendSound: true,
    focus: false, focusStrict: false, notifPerm: false, autoLock: false, autoBackup: true,
    fanout: 2, powerMode: 'auto', relays: [],
    tabCalls: true, tabContacts: true, tabSelf: true, tabSettings: true, ...over,
  });
  it('renders the img-compress select in Display with auto selected by default', () => {
    const panel = settingsPanelHtml(panelValues());
    const m = panel.match(/<select data-setting="img-compress">([\s\S]*?)<\/select>/);
    expect(m).not.toBeNull();
    expect(m[1]).toContain('<option value="auto" selected>');
    expect(m[1]).toContain('<option value="lossless">');
    expect(m[1]).toContain('<option value="off">');
  });
  it('renders the stored choice as selected', () => {
    const panel = settingsPanelHtml(panelValues({ imgCompress: 'off' }));
    const m = panel.match(/<select data-setting="img-compress">([\s\S]*?)<\/select>/);
    expect(m[1]).toContain('<option value="off" selected>');
    expect(m[1]).not.toContain('<option value="auto" selected>');
  });

  describe('delegated change handler', () => {
    let store, handlers;
    beforeEach(() => {
      store = storageStub();
      handlers = [];
      vi.stubGlobal('localStorage', store);
      vi.stubGlobal('__breezeSettingsPanel', { settingsPanelHtml });
    });
    afterEach(() => { vi.unstubAllGlobals(); delete globalThis.__breezeSettingsPanel; });
    function renderAndChange(value) {
      const deps = {
        t: (k) => k, esc: (x) => String(x), myName: () => 'Me', settings: () => ({}),
        privacyHideReadReceipts: () => false, privacyHideTyping: () => false,
        _focusActive: () => false, idleLock: { minutes: () => 10 }, _fanoutCount: () => 2,
        homeRelays: () => [], _relayBlockedUrls: new Set(), isOriginRelay: () => false,
        _validTabOrder: () => ['chats', 'calls', 'contacts', 'self', 'settings'],
        getAutoBackupStatus: async () => null, _dbg: () => {}, haptic: { tap() {} },
        safeSetHTML: () => {},
      };
      const view = createSettingsView(deps);
      const d = {
        addEventListener: (type, fn) => { handlers.push({ type, fn }); },
        querySelector: () => null, querySelectorAll: () => [],
      };
      view.renderPanel(d);
      const change = handlers.filter(h => h.type === 'change').map(h => h.fn);
      expect(change.length).toBeGreaterThan(0);
      for (const fn of change) fn({ target: { dataset: { setting: 'img-compress' }, value, checked: false } });
    }
    it('persists a valid choice to the shared key', () => {
      renderAndChange('off');
      expect(store.map.get('brz-img-compress')).toBe('off');
      renderAndChange('lossless');
      expect(store.map.get('brz-img-compress')).toBe('lossless');
    });
    it('normalises an invalid choice back to auto', () => {
      renderAndChange('loud');
      expect(store.map.get('brz-img-compress')).toBe('auto');
    });
    it('renderPanel passes the stored mode into the panel values', () => {
      store.setItem('brz-img-compress', 'off');
      let seen = null;
      vi.stubGlobal('__breezeSettingsPanel', { settingsPanelHtml: (v) => { seen = v; return ''; } });
      const deps = {
        t: (k) => k, esc: (x) => String(x), myName: () => 'Me', settings: () => ({}),
        privacyHideReadReceipts: () => false, privacyHideTyping: () => false,
        _focusActive: () => false, idleLock: { minutes: () => 10 }, _fanoutCount: () => 2,
        homeRelays: () => [], _relayBlockedUrls: new Set(), isOriginRelay: () => false,
        _validTabOrder: () => ['chats', 'calls', 'contacts', 'self', 'settings'],
        getAutoBackupStatus: async () => null, _dbg: () => {}, haptic: { tap() {} },
        safeSetHTML: () => {},
      };
      const d = { addEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] };
      createSettingsView(deps).renderPanel(d);
      expect(seen.imgCompress).toBe('off');
    });
  });
});
