import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createSlashPicker, SLASH_COMMANDS, SLASH_DESCS, SLASH_FEATURED, SLASH_EXAMPLES, slashHelpLines } from '../src/app/slash-picker.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

const COMMANDS_71 = ['/help', '/search', '/searchall', '/pins', '/bookmarks', '/reply', '/poll', '/timer', '/schedule', '/clear', '/export', '/import', '/summarize', '/reactions', '/compact', '/files', '/print', '/rendezvous', '/offlinepair', '/info', '/note', '/pin', '/mute', '/archive', '/unblock', '/members', '/admin', '/add', '/label', '/sort', '/newgroup', '/rename', '/invite', '/qr', '/share', '/contacts', '/card', '/focus', '/settings', '/theme', '/wallpaper', '/lock', '/sound', '/compress', '/alias', '/whoami', '/who', '/debug', '/security', '/verify', '/audit', '/retention', '/backup', '/keywrap', '/vault', '/sessions', '/wipe', '/gdpr', '/panic', '/devices', '/link', '/linkto', '/unlink', '/history', '/migrate', '/profile', '/stickers', '/location', '/retry', '/drop', '/room'];

const EN_DESCS = {
  cmdDescHelp: 'List all commands',
  cmdDescSearch: 'Search this chat',
  cmdDescPoll: 'Start a poll',
  cmdDescTimer: 'Disappearing messages timer',
  cmdDescSchedule: 'Schedule a message',
  cmdDescPin: 'Pin a message',
  cmdDescPins: 'List pinned messages',
  cmdDescMute: 'Mute this conversation',
  cmdDescInvite: 'Invite link for this chat',
  cmdDescQr: 'Show my QR code',
  cmdDescShare: 'Share my contact',
  cmdDescAdd: 'Add a contact',
  cmdDescNewgroup: 'Create a group',
  cmdDescExport: 'Export this chat',
  cmdDescBackup: 'Back up my data',
  cmdDescSettings: 'Open settings',
};

function installHarness() {
  let slashPicker = null;
  function makeElement(tag = 'div') {
    return {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      value: '',
      dataset: {},
      children: [],
      parent: null,
      removed: false,
      innerHTML: '',
      focus: vi.fn(),
      classList: {
        add: vi.fn(),
        remove: vi.fn(),
      },
      setAttribute(name, value) { this.dataset[name === 'role' ? 'role' : name] = value; },
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
        if (child.id === 'slash-picker') slashPicker = child;
      },
      remove() {
        this.removed = true;
        if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
        if (this.id === 'slash-picker' && slashPicker === this) slashPicker = null;
      },
      querySelectorAll(selector) {
        return selector === '.mention-item' ? (this._items || []) : [];
      },
      click() { this.onclick?.(); },
      mouseenter() { this.onmouseenter?.(); },
    };
  }

  const input = makeElement('textarea');
  input.parentElement = makeElement('div');
  const listeners = {};
  input.addEventListener = vi.fn((type, fn) => { listeners[type] = fn; });

  vi.stubGlobal('document', {
    createElement: vi.fn((tag) => makeElement(tag)),
  });

  const safeSetHTML = vi.fn((el, markup) => {
    el.innerHTML = markup;
    el._items = [...markup.matchAll(/<div class="mention-item i-ctx-row" role="option" data-cmd="([^"]+)">([\s\S]*?)<\/div>/g)].map((m) => {
      const item = makeElement('div');
      Object.defineProperty(item, 'isConnected', { get: () => slashPicker === el && el._items.includes(item) });
      item.dataset.cmd = m[1];
      item.innerHTML = m[2];
      return item;
    });
  });

  const deps = {
    input,
    DOM: { get: (id) => (id === 'slash-picker' ? slashPicker : null) },
    t: (key) => EN_DESCS[key] || key,
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    safeSetHTML,
  };

  const type = (value) => {
    input.value = value;
    listeners.input?.({ target: input });
  };
  const picker = () => slashPicker;
  return { input, listeners, deps, type, picker, safeSetHTML };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('slash-picker module wiring', () => {
  it('ships as a deployed module with its own bridge and precache entry', () => {
    const blocks = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const block = blocks.find((b) => b.includes('window.__breezeSlashPicker'));
    expect(block).toBeTruthy();
    expect(block).toContain("import { createSlashPicker, SLASH_COMMANDS, SLASH_DESCS, slashHelpLines } from './src/app/slash-picker.js?composer=1';");
    expect(block).toContain('window.__breezeSlashPicker = { createSlashPicker, SLASH_COMMANDS, SLASH_DESCS, slashHelpLines };');
    expect(block).not.toContain('p2p-stats.js');
    expect(sw).toContain("'/src/app/slash-picker.js?composer=1'");
  });

  it('index.html keeps only the bridge call and reports a missing bridge in the module-failure toast condition', () => {
    expect(html).toContain("globalThis.__breezeSlashPicker?.createSlashPicker({ input: _DOM.get('msg-input'), DOM: _DOM, t, esc, safeSetHTML, signal: _ac.signal });");
    expect(html).not.toContain('const _SLASH_COMMANDS = [');
    expect(html).toContain('if (!globalThis.__breezeOfflinePairing || !globalThis.__breezeDialogs || !globalThis.__breezeLandingLinks || !globalThis.__breezeSlashPicker) showToast');
  });
});

describe('slash-picker behaviour', () => {
  it('typing / lists commands and shows descriptions only for the curated set', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/');
    const items = h.picker().querySelectorAll('.mention-item');
    expect(items.length).toBeGreaterThan(0);
    const help = items.find((item) => item.dataset.cmd === '/help');
    expect(help.innerHTML).toContain('List all commands');
    expect(help.innerHTML).toContain('class="i-small-muted"');

    h.type('/keywrap');
    const keywrapItems = h.picker().querySelectorAll('.mention-item');
    expect(keywrapItems).toHaveLength(1);
    expect(keywrapItems[0].innerHTML).toBe('/keywrap');
    expect(keywrapItems[0].innerHTML).not.toContain('i-small-muted');
  });

  it('filters by prefix and caps suggestions at eight', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/po');
    const commands = h.picker().querySelectorAll('.mention-item').map((item) => item.dataset.cmd);
    expect(commands).toContain('/poll');
    expect(commands).not.toContain('/pin');

    h.type('/');
    const all = h.picker().querySelectorAll('.mention-item').map((item) => item.dataset.cmd);
    expect(all).toHaveLength(8);
    expect(all).toEqual(SLASH_FEATURED);
  });

  it('empty query returns the featured commands in order, each with a description', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/');
    const items = h.picker().querySelectorAll('.mention-item');
    expect(items.map((item) => item.dataset.cmd)).toEqual(SLASH_FEATURED);
    for (const item of items) {
      const descKey = SLASH_DESCS[item.dataset.cmd];
      expect(descKey).toBeTruthy();
      expect(item.innerHTML).toContain('class="i-small-muted"');
      expect(item.innerHTML).toContain(EN_DESCS[descKey]);
    }
  });

  it('shows usage examples for featured commands that have them', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/');
    const items = Object.fromEntries(h.picker().querySelectorAll('.mention-item').map((item) => [item.dataset.cmd, item]));
    expect(items['/poll'].innerHTML).toContain('/poll Lunch? | Yes | No');
    expect(items['/search'].innerHTML).toContain('/search hello');
  });

  it('shows the /schedule usage example when filtering by /sch', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/sch');
    const item = h.picker().querySelectorAll('.mention-item').find((el) => el.dataset.cmd === '/schedule');
    expect(item).toBeTruthy();
    expect(item.innerHTML).toContain('/schedule 5m Hello');
  });

  it('renders a matched command without curated metadata bare', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/keywrap');
    const items = h.picker().querySelectorAll('.mention-item');
    expect(items).toHaveLength(1);
    expect(items[0].innerHTML).toBe('/keywrap');
    expect(items[0].innerHTML).not.toContain('i-small-muted');
  });

  it('clicking an item fills the input, removes the picker, and refocuses the composer', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/he');
    const item = h.picker().querySelectorAll('.mention-item').find((el) => el.dataset.cmd === '/help');
    item.click();
    expect(h.input.value).toBe('/help ');
    expect(h.picker()).toBeNull();
    expect(h.input.focus).toHaveBeenCalledOnce();
  });

  it('ignores a superseded option even if the prefix matches again', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/he');
    const stale = h.picker().querySelectorAll('.mention-item')[0];
    h.type('/h');
    h.type('/he');
    stale.click();
    expect(h.input.value).toBe('/he');
    expect(h.picker()).not.toBeNull();
    expect(h.input.focus).not.toHaveBeenCalled();
  });

  it('dismisses a stale picker without replacing programmatically changed input', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/he');
    h.input.value = 'new draft';
    h.picker().querySelectorAll('.mention-item')[0].click();
    expect(h.input.value).toBe('new draft');
    expect(h.picker()).toBeNull();
    expect(h.input.focus).not.toHaveBeenCalled();
  });

  it('non-slash input and slash prefixes with no matches remove the picker', () => {
    const h = installHarness();
    createSlashPicker(h.deps);
    h.type('/');
    expect(h.picker()).not.toBeNull();
    h.type('hello');
    expect(h.picker()).toBeNull();

    h.type('/');
    expect(h.picker()).not.toBeNull();
    h.type('/zzzzzz');
    expect(h.picker()).toBeNull();
  });
});

describe('slash-help extraction and unknown-command fallback', () => {
  it('slashHelpLines returns the unchanged /help display rows', () => {
    const translations = {
      helpTitle: 'TITLE',
      helpChat: 'CHAT',
      helpContacts: 'CONTACTS',
      helpSettings: 'SETTINGS',
      helpSecurity: 'SECURITY',
      helpDiag: 'DIAGNOSTICS',
      helpDeadDrop: 'DEAD DROP',
      helpFormat: 'FORMATTING',
      helpKeys: 'KEYS',
      helpTableHint: 'TABLE HINT',
      helpKeysHint: 'KEYS HINT',
    };
    const t = (key) => translations[key] || key;
    expect(slashHelpLines(t)).toEqual([
      '<b class="i-g13">TITLE</b>',
      '',
      '<b>CHAT</b>',
      '/search · /searchall · /pins · /bookmarks · /reply · /poll · /timer',
      '/schedule &lt;time&gt; &lt;msg&gt; · /schedule list · /schedule cancel',
      '/clear · /export [json|csv|html|all] · /import · /summarize · /reactions · /compact',
      '/files · /print · /rendezvous · /offlinepair',
      '',
      '<b>CONTACTS</b>',
      '/info · /note · /pin · /mute · /archive · /unblock · /members · /admin',
      '/add · /label · /sort · /newgroup · /rename · /invite · /qr · /share',
      '/contacts export · /contacts import · /card · /card export · /card import · /card export-contact',
      '',
      '<b>SETTINGS</b>',
      '/focus [min] [all]',
      '/settings · /theme · /wallpaper · /lock · /sound · /compress',
      '/alias &lt;name&gt; · /whoami · /who · /debug',
      '',
      '<b>SECURITY</b>',
      '/security · /verify · /audit · /retention · /backup · /vault · /keywrap',
      '/sessions · /wipe · /gdpr · /panic (Ctrl+Shift+Backspace)',
      '/devices · /link [pub] · /linkto &lt;pub&gt; · /unlink &lt;n&gt; · /history · /migrate · /profile · /stickers · /location',
      '',
      '<b>DIAGNOSTICS</b>',
      '/retry',
      '',
      '<b>DEAD DROP</b>',
      '/drop &lt;secret&gt; · /room [name]',
      '',
      '<b>FORMATTING</b>',
      '**bold** *italic* ~~strike~~ `code` ```block``` ||spoiler|| @mention',
      'TABLE HINT',
      '',
      '<b>KEYS</b>',
      'KEYS HINT',
    ]);
  });

  it('the /help branch renders exactly the extracted lines through the bridge', () => {
    expect(html).toContain('const { slashHelpLines } = globalThis.__breezeSlashPicker || {};');
    expect(html).toContain("safeSetHTML(d, slashHelpLines(t).join('<br>'));");
    expect(html).not.toContain("'<b class=\"i-g13\">' + t('helpTitle') + '</b>'");
  });

  it('puts the cmdUnknown fallback after /room and before the dispatch listener closes', () => {
    const start = html.indexOf("  _DOM.get('msg-input')?.addEventListener('keydown', async (e) => {");
    expect(start).toBeGreaterThan(-1);
    const end = html.indexOf('\n\n  // Expose to global scope', start);
    expect(end).toBeGreaterThan(start);
    const listener = html.slice(start, end);
    const fallback = "if (!e.defaultPrevented) { e.preventDefault(); clearInput(); showToast(t('cmdUnknown', val.split(/\\s+/)[0]), 'error'); }";
    const roomAt = listener.indexOf("if (val.startsWith('/room'))");
    const roomBlockEndAt = listener.indexOf('\n    }\n\n    // Unmatched slash input', roomAt);
    const fallbackAt = listener.indexOf(fallback);
    const closeAt = listener.lastIndexOf('\n  }, { signal: _ac.signal });');
    expect(roomAt).toBeGreaterThan(-1);
    expect(roomBlockEndAt).toBeGreaterThan(roomAt);
    expect(fallbackAt).toBeGreaterThan(roomBlockEndAt);
    expect(closeAt).toBeGreaterThan(fallbackAt);
    expect(listener.slice(closeAt)).toBe('\n  }, { signal: _ac.signal });');
  });

  it('defines cmdUnknown in inline English and every locale, with ja translated', () => {
    const enUnknown = 'Unknown command: {0}. Type /help to see all commands.';
    const jaUnknown = '不明なコマンドです: {0}。/help でコマンドの一覧を表示できます';
    const inline = html.match(/\n\s+cmdUnknown: '([^']+)',/);
    expect(inline?.[1]).toBe(enUnknown);
    const files = readdirSync(new URL('../locales/', import.meta.url)).filter((f) => f.endsWith('.json')).sort();
    expect(files).toHaveLength(107);
    for (const file of files) {
      const table = JSON.parse(readFileSync(new URL(`../locales/${file}`, import.meta.url), 'utf8'));
      expect(table.cmdUnknown, `${file}.cmdUnknown`).toBe(file === 'ja.json' ? jaUnknown : enUnknown);
    }
  });
});

describe('slash-picker exported data', () => {
  it('keeps the 71 commands in the original order', () => {
    expect(SLASH_COMMANDS).toEqual(COMMANDS_71);
    expect(SLASH_COMMANDS).toHaveLength(71);
  });

  it('keeps featured commands valid and examples within the command inventory', () => {
    expect(SLASH_FEATURED).toHaveLength(8);
    expect(new Set(SLASH_FEATURED).size).toBe(8);
    for (const command of SLASH_FEATURED) {
      expect(SLASH_COMMANDS).toContain(command);
      expect(SLASH_DESCS).toHaveProperty(command);
    }
    for (const command of Object.keys(SLASH_EXAMPLES)) {
      expect(SLASH_COMMANDS).toContain(command);
    }
  });

  it('pins the /schedule example to the accepted relative-time syntax', () => {
    expect(SLASH_EXAMPLES).toHaveProperty('/schedule');
    const example = SLASH_EXAMPLES['/schedule'];
    expect(example.startsWith('/schedule')).toBe(true);
    expect(example).toMatch(/^\/schedule \d+[smhd]\s+\S+/i);
  });

  it('does not include /online, a dead command with no dispatch handler', () => {
    expect(SLASH_COMMANDS).not.toContain('/online');
  });

  it('pins the /contacts example to a form the command dispatch actually accepts', () => {
    expect(SLASH_EXAMPLES).toHaveProperty('/contacts');
    const example = SLASH_EXAMPLES['/contacts'];
    expect(example.startsWith('/contacts')).toBe(true);
    const escaped = example.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(html).toMatch(new RegExp("val === '" + escaped + "'"));
  });

  it('describes exactly the curated first-success and everyday commands', () => {
    expect(SLASH_DESCS).toEqual({
      '/help': 'cmdDescHelp',
      '/search': 'cmdDescSearch',
      '/poll': 'cmdDescPoll',
      '/timer': 'cmdDescTimer',
      '/schedule': 'cmdDescSchedule',
      '/pin': 'cmdDescPin',
      '/pins': 'cmdDescPins',
      '/mute': 'cmdDescMute',
      '/invite': 'cmdDescInvite',
      '/qr': 'cmdDescQr',
      '/share': 'cmdDescShare',
      '/add': 'cmdDescAdd',
      '/newgroup': 'cmdDescNewgroup',
      '/export': 'cmdDescExport',
      '/backup': 'cmdDescBackup',
      '/settings': 'cmdDescSettings',
    });
  });
});
