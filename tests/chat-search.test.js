import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createChatSearch } from '../src/app/chat-search.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

it('invalidates a pending history view on replacement, contact removal, lock or account teardown', () => {
  const start = html.indexOf('  let _convPager =');
  const end = html.indexOf('  function _resetHistoryBox()', start);
  const state = {
    activeContact: { id: 'bob' }, _ac: new AbortController(), _chatSearch: null,
    _DOM: { get: () => ({}) }, _vault: { isBlocked: () => false },
  };
  runInNewContext(html.slice(start, end), state);
  const old = state._beginHistoryView();
  const current = state._beginHistoryView();
  expect(old()).toBe(false);
  expect(current()).toBe(true);
  state.activeContact = null;
  expect(current()).toBe(false);
  const globalSearch = state._beginHistoryView();
  expect(globalSearch()).toBe(true);
  state._vault.isBlocked = () => true;
  expect(globalSearch()).toBe(false);
  state._vault.isBlocked = () => false;
  const beforeSwitch = state._beginHistoryView();
  state._ac.abort();
  expect(beforeSwitch()).toBe(false);
});

function makeEl() {
  const classes = new Set();
  const listeners = {};
  const el = {
    className: '',
    value: '',
    textContent: '',
    focused: false,
    scrolled: 0,
    classList: {
      add(...cs) { cs.forEach(c => classes.add(c)); },
      remove(...cs) { cs.forEach(c => classes.delete(c)); },
      contains(c) { return classes.has(c); },
    },
    focus() { el.focused = true; },
    scrollIntoView() { el.scrolled++; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    emit(type, ev = {}) { (listeners[type] || []).forEach(fn => fn(ev)); },
  };
  return el;
}

describe('src/app/chat-search.js — createChatSearch', () => {
  const savedDescriptors = {};
  const setGlobal = (k, value) => {
    if (!(k in savedDescriptors)) {
      savedDescriptors[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    }
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  };

  afterEach(() => {
    for (const [k, desc] of Object.entries(savedDescriptors)) {
      if (desc === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, desc);
      delete savedDescriptors[k];
    }
  });

  function setup(messages = ['hello world', 'say hello again']) {
    const els = {
      'search-bar': makeEl(),
      'search-chat-input': makeEl(),
      'search-match-count': makeEl(),
      'search-chat-next': makeEl(),
      'search-chat-prev': makeEl(),
      'search-chat-close': makeEl(),
    };
    const msgNodes = messages.map((text) => ({ textContent: text }));
    setGlobal('NodeFilter', { SHOW_TEXT: 4 });
    setGlobal('document', {
      createElement: () => makeEl(),
      createTextNode: (t) => ({ textContent: t }),
      createTreeWalker: (el) => {
        let done = false;
        return {
          currentNode: null,
          nextNode() {
            if (done) return false;
            done = true;
            this.currentNode = el;
            return true;
          },
        };
      },
      createRange: () => ({
        setStart() {},
        setEnd() {},
        surroundContents() {},
      }),
      querySelectorAll: (sel) => (sel === '.msg' ? msgNodes : []),
    });
    return { els, DOM: { get: (id) => els[id] || null } };
  }

  it('opens only when an active contact exists, focuses input, and closes cleanly', () => {
    const { els, DOM } = setup();
    let active = null;
    const cs = createChatSearch({ DOM, getActiveContact: () => active });

    cs.openSearchBar();
    expect(els['search-bar'].classList.contains('show')).toBe(false);

    active = { id: 'alice' };
    els['search-chat-input'].value = 'stale';
    cs.openSearchBar();
    expect(els['search-bar'].classList.contains('show')).toBe(true);
    expect(els['search-chat-input'].value).toBe('');
    expect(els['search-chat-input'].focused).toBe(true);

    els['search-chat-close'].emit('click');
    expect(els['search-bar'].classList.contains('show')).toBe(false);
  });

  it('finds matches, updates count, and cycles forward/backward via buttons and keyboard', () => {
    const { els, DOM } = setup(['hello world', 'goodbye', 'hello again']);
    createChatSearch({ DOM, getActiveContact: () => ({ id: 'alice' }) });

    els['search-chat-input'].emit('input', { target: { value: 'h' } });
    expect(els['search-match-count'].textContent).toBe('');

    els['search-chat-input'].emit('input', { target: { value: 'hello' } });
    expect(els['search-match-count'].textContent).toBe('1/2');

    els['search-chat-next'].emit('click');
    expect(els['search-match-count'].textContent).toBe('2/2');

    els['search-chat-prev'].emit('click');
    expect(els['search-match-count'].textContent).toBe('1/2');

    els['search-chat-input'].emit('keydown', { key: 'Enter', shiftKey: false, preventDefault() {} });
    expect(els['search-match-count'].textContent).toBe('2/2');
  });

  it('wiring: index.html exposes window.__breezeChatSearch and delegates openSearchBar via _appModulesReady', () => {
    expect(html).toContain("import { createChatSearch } from './src/app/chat-search.js'; window.__breezeChatSearch = { createChatSearch };");
    expect(html).toContain('globalThis.__breezeChatSearch?.createChatSearch');
  });
});

describe('src/app/chat-search.js — stored mode (findMatches provided)', () => {
  const savedDescriptors = {};
  const setGlobal = (k, value) => {
    if (!(k in savedDescriptors)) {
      savedDescriptors[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    }
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  };

  afterEach(() => {
    for (const [k, desc] of Object.entries(savedDescriptors)) {
      if (desc === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, desc);
      delete savedDescriptors[k];
    }
  });

  const flush = async () => { await new Promise(r => setTimeout(r, 10)); await new Promise(r => setTimeout(r, 10)); };

  function setupStored({ rendered = [], matches = [] } = {}) {
    const els = {
      'search-bar': makeEl(),
      'search-chat-input': makeEl(),
      'search-match-count': makeEl(),
      'search-chat-next': makeEl(),
      'search-chat-prev': makeEl(),
      'search-chat-close': makeEl(),
    };
    const msgNodes = rendered.map((m) => ({ textContent: m.text, dataset: { msgid: m.msgId } }));
    setGlobal('NodeFilter', { SHOW_TEXT: 4 });
    setGlobal('document', {
      createElement: () => makeEl(),
      createTextNode: (t) => ({ textContent: t }),
      createTreeWalker: (el) => {
        let done = false;
        return {
          currentNode: null,
          nextNode() {
            if (done) return false;
            done = true;
            this.currentNode = el;
            return true;
          },
        };
      },
      createRange: () => ({ setStart() {}, setEnd() {}, surroundContents() {} }),
      querySelectorAll: (sel) => (sel === '.msg' ? msgNodes : []),
    });
    const ensureCalls = [];
    const findMatches = async () => matches;
    const ensureRendered = async (contactId, msgId) => {
      ensureCalls.push([contactId, msgId]);
      return makeEl(); // host loaded the older pages; element now exists
    };
    return { els, DOM: { get: (id) => els[id] || null }, ensureCalls, findMatches, ensureRendered };
  }

  it('counts matches from the whole stored conversation, not just the rendered page', async () => {
    // Only the newest match is rendered; the two older ones exist solely in
    // the store. The old rendered-only scan would have reported 1/1.
    const { els, DOM, findMatches, ensureRendered } = setupStored({
      rendered: [{ msgId: 'm3', text: 'hello newest' }],
      matches: [{ msgId: 'm1', ts: 1 }, { msgId: 'm2', ts: 2 }, { msgId: 'm3', ts: 3 }],
    });
    const cs = createChatSearch({ DOM, getActiveContact: () => ({ id: 'alice' }), findMatches, ensureRendered });
    cs.searchInChat('hello');
    await flush();
    expect(els['search-match-count'].textContent).toBe('1/3');
  });

  it('asks the host to render the target before jumping, and cycles through all stored matches', async () => {
    const { els, DOM, findMatches, ensureRendered, ensureCalls } = setupStored({
      rendered: [{ msgId: 'm3', text: 'hello newest' }],
      matches: [{ msgId: 'm1', ts: 1 }, { msgId: 'm2', ts: 2 }, { msgId: 'm3', ts: 3 }],
    });
    const cs = createChatSearch({ DOM, getActiveContact: () => ({ id: 'alice' }), findMatches, ensureRendered });
    cs.searchInChat('hello');
    await flush();
    expect(ensureCalls).toEqual([['alice', 'm1']]);

    cs.searchNext(1);
    await flush();
    expect(els['search-match-count'].textContent).toBe('2/3');
    expect(ensureCalls.at(-1)).toEqual(['alice', 'm2']);

    els['search-chat-next'].emit('click');
    await flush();
    expect(els['search-match-count'].textContent).toBe('3/3');

    cs.searchNext(1); // wraps to the oldest match
    await flush();
    expect(els['search-match-count'].textContent).toBe('1/3');

    els['search-chat-prev'].emit('click');
    await flush();
    expect(els['search-match-count'].textContent).toBe('3/3');
  });

  it('reports 0 and never asks the host to render when the store has no match', async () => {
    const { els, DOM, findMatches, ensureRendered, ensureCalls } = setupStored({ rendered: [], matches: [] });
    const cs = createChatSearch({ DOM, getActiveContact: () => ({ id: 'alice' }), findMatches, ensureRendered });
    cs.searchInChat('hello');
    await flush();
    expect(els['search-match-count'].textContent).toBe('0');
    expect(ensureCalls).toEqual([]);
  });

  it('a superseded query cannot overwrite the newer result', async () => {
    const { els, DOM, ensureRendered } = setupStored({ rendered: [] });
    let resolveStale;
    const findMatches = (contactId, query) => (query === 'hello'
      ? new Promise(r => { resolveStale = () => r([{ msgId: 'm1', ts: 1 }, { msgId: 'm2', ts: 2 }, { msgId: 'm3', ts: 3 }]); })
      : Promise.resolve([{ msgId: 'm9', ts: 9 }]));
    const cs = createChatSearch({ DOM, getActiveContact: () => ({ id: 'alice' }), findMatches, ensureRendered });
    cs.searchInChat('hello');
    cs.searchInChat('goodbye');
    await flush();
    expect(els['search-match-count'].textContent).toBe('1/1');
    resolveStale();
    await flush();
    expect(els['search-match-count'].textContent).toBe('1/1');
  });

  it('wiring: the host scan and pager are exposed and passed into createChatSearch', () => {
    expect(html).toContain("dbGetByIndex('messages', 'contact', contactId)");
    expect(html).toContain('window._findConvMatches');
    expect(html).toContain('window._ensureMsgRendered');
    expect(html).toContain('findMatches: (contactId, query) => window._findConvMatches?.(contactId, query)');
    expect(html).toContain('ensureRendered: (contactId, msgId) => window._ensureMsgRendered?.(contactId, msgId)');
    expect(html).toContain('const loadOlderBatch = () => {');
    expect(html).toContain('_convPager = {');
  });
});
