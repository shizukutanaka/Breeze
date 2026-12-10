// Text-size setting (usage-gap item 2): a three-step font scale in
// Settings → Display. The scale is applied purely by overriding the six
// --fs-* tokens under html[data-font-scale="..."], persists in
// localStorage ('brz-font-size', the plain-preference pattern used by
// brz-notif-sound), and is re-applied at boot through the settings-view
// bridge. These tests pin the module behaviour, the panel row, the CSS
// overrides, the boot wiring and the locale coverage of the new keys.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const viewSrc = readFileSync(join(root, 'src/app/settings-view.js'), 'utf8');
const panelSrc = readFileSync(join(root, 'src/app/settings-panel.js'), 'utf8');

const KEYS = ['settingsDisplay', 'fontSizeLabel', 'fontSizeStandard', 'fontSizeLarge', 'fontSizeXLarge'];
const EN = { settingsDisplay: 'Display', fontSizeLabel: 'Text size', fontSizeStandard: 'Standard', fontSizeLarge: 'Large', fontSizeXLarge: 'Extra large' };
const JA = { settingsDisplay: '表示', fontSizeLabel: '文字の大きさ', fontSizeStandard: '標準', fontSizeLarge: '大', fontSizeXLarge: '特大' };

describe('font scale module behaviour', () => {
  let mod;
  let store;
  beforeEach(async () => {
    mod = await import('../src/app/settings-view.js');
    store = new Map();
    globalThis.document = { documentElement: { dataset: {} } };
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    };
  });
  afterEach(() => { delete globalThis.document; delete globalThis.localStorage; });

  it('applyFontScale sets data-font-scale only for large/xlarge', () => {
    mod.applyFontScale('large');
    expect(document.documentElement.dataset.fontScale).toBe('large');
    mod.applyFontScale('xlarge');
    expect(document.documentElement.dataset.fontScale).toBe('xlarge');
    mod.applyFontScale('standard');
    expect('fontScale' in document.documentElement.dataset).toBe(false);
    mod.applyFontScale('bogus');
    expect('fontScale' in document.documentElement.dataset).toBe(false);
    mod.applyFontScale(undefined);
    expect('fontScale' in document.documentElement.dataset).toBe(false);
  });

  it('storedFontScale reads brz-font-size and falls back to standard', () => {
    expect(mod.storedFontScale()).toBe('standard');
    store.set('brz-font-size', 'xlarge');
    expect(mod.storedFontScale()).toBe('xlarge');
    store.set('brz-font-size', 'huge');
    expect(mod.storedFontScale()).toBe('standard');
  });

  it('the change handler persists brz-font-size and applies the scale', () => {
    expect(viewSrc).toContain("if (s === 'font-size')");
    expect(viewSrc).toContain("localStorage.setItem('brz-font-size', v)");
    expect(viewSrc).toContain('applyFontScale(v)');
    expect(viewSrc).toContain('fontSize: storedFontScale()');
  });

  it('the settings help map covers the font-size control', () => {
    const helpSrc = readFileSync(join(root, 'src/app/settings-help.js'), 'utf8');
    expect(helpSrc).toContain("'font-size': 'helpSetFontSize'");
    expect(html).toContain('helpSetFontSize:');
  });
});

describe('font scale panel + CSS + boot wiring', () => {
  it('the panel emits a font-size select inside a Display section', () => {
    expect(panelSrc).toContain("section(t('settingsDisplay')");
    expect(panelSrc).toContain("selectRow('font-size', 'message', t('fontSizeLabel')");
    expect(panelSrc).toContain("['standard', 'fontSizeStandard'], ['large', 'fontSizeLarge'], ['xlarge', 'fontSizeXLarge']");
    expect(panelSrc).toContain("v.fontSize || 'standard'");
  });

  it('index.html overrides exactly the six --fs-* tokens per step', () => {
    const large = html.match(/html\[data-font-scale="large"\] \{([^}]*)\}/);
    const xlarge = html.match(/html\[data-font-scale="xlarge"\] \{([^}]*)\}/);
    expect(large, 'large override block').not.toBeNull();
    expect(xlarge, 'xlarge override block').not.toBeNull();
    for (const block of [large[1], xlarge[1]]) {
      for (const v of ['--fs-caption', '--fs-sub', '--fs-body', '--fs-name', '--fs-title', '--fs-display']) {
        expect(block).toContain(v + ':');
      }
    }
    expect(large[1]).toContain('--fs-body: 17px');
    expect(xlarge[1]).toContain('--fs-body: 20px');
    // The overrides must not touch layout dimensions.
    for (const block of [large[1], xlarge[1]]) {
      expect(block).not.toContain('--sp-');
      expect(block).not.toContain('--touch');
    }
  });

  it('the boot path applies the stored scale through the bridge', () => {
    expect(html).toContain('applyFontScale(storedFontScale())');
    expect(html).toContain("import { createSettingsView, applyFontScale, storedFontScale } from './src/app/settings-view.js';");
  });
});

describe('font scale i18n coverage', () => {
  it('defines the exact EN copy inline', () => {
    for (const [k, v] of Object.entries(EN)) expect(html).toContain(`${k}: '${v}'`);
  });

  it('ships all five keys, non-empty, in every locale file', () => {
    const files = readdirSync(join(root, 'locales')).filter(f => f.endsWith('.json')).sort();
    expect(files).toHaveLength(107);
    for (const file of files) {
      const table = JSON.parse(readFileSync(join(root, 'locales', file), 'utf8'));
      for (const key of KEYS) {
        expect(typeof table[key], `${file}.${key}`).toBe('string');
        expect(table[key].trim().length, `${file}.${key} non-empty`).toBeGreaterThan(0);
      }
      if (file === 'ja.json') for (const [k, v] of Object.entries(JA)) expect(table[k], `ja.${k}`).toBe(v);
    }
  });
});
