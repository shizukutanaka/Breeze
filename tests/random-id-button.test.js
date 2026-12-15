// One-tap start (2026-11-25 random-ID start; 2026-12-09 friction pass)
// — the first screen's primary action.
//
// What is pinned here:
//   1. The setup screen leads with ONE primary CTA, "Get started", with
//      a display-name field in front of it (labelled yourDisplayName)
//      that boot prefills with a generated name. There is NO alias
//      field on the first screen (the handle is set later via /alias);
//      the phrase-mode creation lives inside the restore expander; the
//      disposable entry is gone (see recovery-disposable.test.js).
//   2. The button is wired to _runSetupCreate('random'), which reads
//      the one name field (empty → the existing 'Anonymous' default),
//      claims no alias in any mode, and creates through createIdentity's
//      existing random generation path (executed for real in
//      recovery-disposable.test.js).
//   3. The setup copy is plain language: no "Identity = crypto key", no
//      "ECDH + AES-256" — in EN, JA, and every shipped locale.
//   4. The display name can also be changed from the settings view, and
//      it writes through the profile module's own save path
//      (_profileUI.setDisplayName → _saveProfile — the same function the
//      /profile panel's OK button uses). The behavioural half executes
//      the real src/app/profile.js against mock deps.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProfileUI } from '../src/app/profile.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(HERE, '..', 'index.html'), 'utf8');
const profileSrc = readFileSync(join(HERE, '..', 'src', 'app', 'profile.js'), 'utf8');
const settingsPanelSrc = readFileSync(join(HERE, '..', 'src', 'app', 'settings-panel.js'), 'utf8');
const settingsViewSrc = readFileSync(join(HERE, '..', 'src', 'app', 'settings-view.js'), 'utf8');
const ja = JSON.parse(readFileSync(join(HERE, '..', 'locales', 'ja.json'), 'utf8'));
const LOCALES = readdirSync(join(HERE, '..', 'locales')).filter(x => x.endsWith('.json'));
const locale = (f) => JSON.parse(readFileSync(join(HERE, '..', 'locales', f), 'utf8'));

function sliceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  expect(start, startMarker).toBeGreaterThan(-1);
  expect(end, endMarker).toBeGreaterThan(start);
  return html.slice(start, end);
}
const setup = sliceBetween('<div id="msg-setup"', '<!-- Main UI -->');

// ── (1) the setup screen ────────────────────────────────────────────
describe('setup screen — the one-tap start is the primary action', () => {
  it('the start button is the one big CTA, with its name field in front of it', () => {
    expect(setup).toContain('id="msg-name-random"');
    expect(setup).toContain('data-i18n-ph="yourDisplayName"');
    expect(setup).toContain('class="btn btn-g setup-cta" id="b-msg-setup-random"');
    expect(setup).toContain('data-i18n="setupStart"');
    // The name field precedes the button; the phrase-mode creation is
    // folded into the restore expander, after the primary action.
    expect(setup.indexOf('id="msg-name-random"')).toBeLessThan(setup.indexOf('id="b-msg-setup-random"'));
    expect(setup.indexOf('id="b-msg-setup-random"')).toBeLessThan(setup.indexOf('id="setup-restore-more"'));
    expect(setup.indexOf('id="setup-restore-more"')).toBeLessThan(setup.indexOf('id="b-msg-setup"'));
    // Exactly one primary CTA on the screen.
    expect(setup.split('setup-cta')).toHaveLength(2);
    expect(setup).toContain('class="btn btn-o setup-restore" id="b-msg-setup"');
    // No alias field and no second name field on the first screen.
    expect(setup).not.toContain('id="msg-alias"');
    expect(setup).not.toContain('id="msg-name" class');
  });

  it('the disposable creation entry is not offered', () => {
    expect(setup).not.toContain('b-msg-setup-none');
    expect(setup).not.toContain('setupDisposable');
  });
});

// ── (2) wiring ──────────────────────────────────────────────────────
describe('random start — wiring', () => {
  it('the button runs the shared create flow in random mode', () => {
    expect(html).toContain("_DOM.get('b-msg-setup-random')?.addEventListener('click', () => { _runSetupCreate('random'); }, { signal: _ac.signal });");
    // Enter in the name field starts too (enterkeyhint="done").
    const key = sliceBetween("_DOM.get('msg-name-random')?.addEventListener('keydown'", '// ===== Contacts =====');
    expect(key).toContain("_DOM.get('b-msg-setup-random')?.click()");
  });

  it('every mode reads the one name field, defaults like the form, and claims no alias', () => {
    const fn = sliceBetween('async function _runSetupCreate(disposable', 'if (!await createIdentity(name, alias, disposable)) return;');
    expect(fn).toContain("sliceNoSplit(_DOM.get('msg-name-random')?.value.trim() || '', 64) || 'Anonymous'");
    expect(fn).toContain("const alias = '';");
    expect(fn).not.toContain('msg-alias');
    // (The slice ends AT the shared `await createIdentity(name, alias,
    // disposable)` call — every mode funnels into it.)
  });
});

// ── (3) plain-language copy ─────────────────────────────────────────
describe('setup copy — plain language, no key jargon', () => {
  it('EN says the app makes the ID; the jargon strings are gone', () => {
    expect(html).toContain("featNoRegSub: 'The app creates your ID automatically'");
    expect(html).toContain("featEncryptSub: 'No one else can read your messages'");
    expect(html).toContain("setupStart: 'Get started'");
    expect(html).toContain("yourDisplayName: 'Your name (display name)'");
    expect(html).not.toContain('Identity = crypto key');
    expect(html).not.toContain('ECDH + AES-256');
  });

  it('JA carries the real plain-language translations', () => {
    expect(ja.setupStart).toBe('はじめる');
    expect(ja.yourDisplayName).toBe('あなたの名前（表示名）');
    expect(ja.featNoRegSub).toBe('アプリが自動でIDを作ります');
    expect(ja.featEncryptSub).toBe('ほかの誰にも読まれません');
    expect(ja.noCreditCard).toBe('クレジットカード不要。メール不要。登録も不要。');
    // The keywrap card no longer talks about an "IDキー".
    expect(ja.keywrapSuggestion).not.toContain('IDキー');
    expect(ja.keywrapSuggestion).toContain('パスフレーズ');
  });

  it('every locale carries the new keys and the de-jargoned feature lines', () => {
    expect(LOCALES.length).toBe(107);
    for (const f of LOCALES) {
      const loc = locale(f);
      expect(typeof loc.setupStart, `${f} setupStart`).toBe('string');
      expect(typeof loc.yourDisplayName, `${f} yourDisplayName`).toBe('string');
      expect(loc.featNoRegSub, `${f} featNoRegSub`).not.toContain('= ');
      expect(loc.featEncryptSub, `${f} featEncryptSub`).not.toContain('ECDH');
    }
    // Spot-check two real translations of the rewritten lines.
    expect(locale('de.json').featNoRegSub).toBe('Die App erstellt deine ID automatisch');
    expect(locale('ko.json').featEncryptSub).toBe('다른 누구도 내 메시지를 읽을 수 없습니다');
  });
});

// ── (4) display name from the settings view ─────────────────────────
describe('settings view — display name editing shares the profile save path', () => {
  it('the settings panel renders a name field and a save button', () => {
    expect(settingsPanelSrc).toContain('class="field settings-name-input"');
    expect(settingsPanelSrc).toContain('data-action="save-display-name"');
    expect(settingsPanelSrc).toContain("t('yourDisplayName')");
    expect(settingsPanelSrc).toContain('value="${esc(v.myName)}"');
  });

  it('the save button delegates to the profile module — no second store', () => {
    const start = settingsViewSrc.indexOf('function renderPanel(d)');
    const panel = settingsViewSrc.slice(start, settingsViewSrc.indexOf('function open()', start));
    expect(panel).toContain("deps._profileUI?.setDisplayName(name)");
    expect(panel).toContain("deps.showToast(deps.t('profileSaved'), 'success')");
    expect(profileSrc).toContain('setDisplayName: _setDisplayName');
    // One save path: the panel OK handler and setDisplayName both land
    // in _saveProfile, which is the only writer of the profile record.
    expect(profileSrc).toContain('await _saveProfile(clean);');
    expect(profileSrc.split("D.dbPut('settings', { ...clean, pv: Date.now() }, 'profile')")).toHaveLength(2);
  });

  it('setDisplayName writes the same places the profile panel writes', async () => {
    const stores = {
      settings: new Map([['profile', { name: 'Old Name', emoji: '🌊', img: '', pv: 5 }]]),
      identity: new Map([['keys', { pubB64: 'XXXX', name: 'Old Name' }]]),
      contacts: new Map(),
    };
    let currentName = 'Old Name';
    let refreshed = 0;
    const headerEl = { textContent: 'Old Name' };
    const D = {
      dbGet: async (s, k) => stores[s].get(k) ?? null,
      dbPut: async (s, v, k) => { stores[s].set(k, v); return true; },
      dbGetAll: async () => [],
      myName: () => currentName,
      setMyName: (v) => { currentName = v; },
      myId: () => 'testid00000',
      myPubB64: () => 'XXXX',
      domGet: () => headerEl,
      t: (k) => k, esc: (s) => s, dbg: () => {}, showToast: () => {},
      refreshSelfCard: () => { refreshed++; },
    };
    const ui = createProfileUI(D);
    expect(await ui.setDisplayName('New Name')).toBe(true);
    // The profile record: name changed, emoji/photo preserved, pv bumped.
    const prof = stores.settings.get('profile');
    expect(prof.name).toBe('New Name');
    expect(prof.emoji).toBe('🌊');
    expect(prof.pv).toBeGreaterThan(5);
    // The identity record and the live/header name follow, as the panel's
    // save has always done.
    expect(stores.identity.get('keys').name).toBe('New Name');
    expect(currentName).toBe('New Name');
    expect(headerEl.textContent).toBe('New Name');
    expect(refreshed).toBe(1);
    // An empty name is refused and writes nothing.
    expect(await ui.setDisplayName('   ')).toBe(false);
    expect(stores.settings.get('profile').name).toBe('New Name');
  });
});
