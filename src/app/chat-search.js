// ============================================================================
// In-Chat Search Bar (Ctrl+Shift+F)
// Extracted verbatim from index.html to relieve the 16k-line cap without
// changing behavior. Loaded as an ESM bridge (window.__breezeChatSearch);
// if the module is absent, index.html degrades cleanly to an inert stub.
//
// Search scope: when the host provides findMatches, matches come from ALL of
// the conversation's stored messages (on this device only — the host scans
// the local store, the query never leaves the client), and navigating to a
// match older than the rendered page asks the host (ensureRendered) to load
// older pages until the message is in the DOM. Without findMatches the bar
// falls back to scanning the rendered messages only, as it originally did.
// ============================================================================

export function createChatSearch({ DOM, getActiveContact, findMatches, ensureRendered } = {}) {
  // Honor prefers-reduced-motion for JS-driven scrolling, like index.html.
  const _scrollBehavior = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'; } catch { return 'smooth'; } };
  const _searchBar = DOM.get('search-bar');
  const _searchInput = DOM.get('search-chat-input');
  const _searchCount = DOM.get('search-match-count');
  let _searchMatches = []; // fallback (rendered-only) mode: mark elements, in DOM order
  let _matches = [];       // stored mode: [{ msgId, ts }], chronological
  let _matchIdx = 0;
  let _query = '';
  let _seq = 0;            // invalidates a stored-scan whose query was superseded
  let _navSeq = 0;         // invalidates a navigation whose target was superseded

  function clearHighlights() {
    // The marks carry 'highlight-mark' (the second className assignment in
    // highlightRendered wins); selecting only '.search-hl' here never matched
    // anything, so highlights were never actually removed. Both are selected
    // so re-highlighting on navigation cannot nest marks inside marks.
    document.querySelectorAll('.search-hl, .highlight-mark').forEach(el => {
      el.replaceWith(document.createTextNode(el.textContent));
    });
  }

  // Wrap the first occurrence in each rendered text node; returns the marks
  // in DOM order plus the first mark per message id.
  function highlightRendered(q) {
    const spans = [];
    const firstByMsg = new Map();
    const msgs = document.querySelectorAll('.msg');
    msgs.forEach(el => {
      const textNodes = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      for (const node of textNodes) {
        const idx = node.textContent.toLowerCase().indexOf(q);
        if (idx >= 0) {
          const span = document.createElement('mark');
          span.className = 'search-hl';
          span.className = 'highlight-mark';
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + q.length);
          range.surroundContents(span);
          spans.push(span);
          const mid = el.dataset?.msgid;
          if (mid && !firstByMsg.has(mid)) firstByMsg.set(mid, span);
        }
      }
    });
    return { spans, firstByMsg };
  }

  function openSearchBar() {
    if (!_searchBar || !getActiveContact?.()) return;
    _seq++; _navSeq++;
    _searchBar.classList.add('show');
    _searchInput.value = '';
    _searchInput.focus();
    _searchMatches = [];
    _matches = [];
    _matchIdx = 0;
    _query = '';
    _searchCount.textContent = '';
  }

  function closeSearchBar() {
    _seq++; _navSeq++;
    _searchBar?.classList.remove('show');
    if (_searchInput) _searchInput.value = '';
    if (_searchCount) _searchCount.textContent = '';
    _query = '';
    clearHighlights();
    _searchMatches = [];
    _matches = [];
  }

  async function gotoMatch(idx) {
    if (_matches.length === 0) return;
    _matchIdx = ((idx % _matches.length) + _matches.length) % _matches.length;
    const target = _matches[_matchIdx];
    const nav = ++_navSeq;
    const contactId = getActiveContact?.()?.id;
    let el = null;
    if (ensureRendered && contactId && target.msgId) {
      try { el = await ensureRendered(contactId, target.msgId); } catch { el = null; }
      if (nav !== _navSeq) return; // a newer navigation or search superseded this one
    }
    // (Re)highlight: loading older pages may have brought unhighlighted
    // matches into the DOM, and the previous marks must not nest.
    clearHighlights();
    const { firstByMsg } = highlightRendered(_query.toLowerCase());
    let span = (target.msgId && firstByMsg.get(target.msgId)) || el?.querySelector?.('.highlight-mark') || null;
    document.querySelectorAll('.i-search-hl-current').forEach(n => n.classList.remove('i-search-hl-current'));
    if (span) {
      span.classList.add('i-search-hl-current');
      span.scrollIntoView({ block: 'center', behavior: _scrollBehavior() });
    } else if (el) {
      el.scrollIntoView({ block: 'center', behavior: _scrollBehavior() });
    }
    _searchCount.textContent = `${_matchIdx + 1}/${_matches.length}`;
  }

  function searchInChat(query) {
    const seq = ++_seq;
    _navSeq++;
    clearHighlights();
    _searchMatches = [];
    _matches = [];
    _matchIdx = 0;
    _query = query || '';
    if (!_query || _query.length < 2) { _searchCount.textContent = ''; return; }
    const contact = getActiveContact?.();
    if (findMatches && contact) {
      // Stored mode: scan the whole conversation in the local store, then
      // jump to the first match (loading older pages if it is not rendered).
      Promise.resolve(findMatches(contact.id, _query))
        .then(list => {
          if (seq !== _seq) return;
          _matches = Array.isArray(list) ? list : [];
          _matchIdx = 0;
          if (_matches.length === 0) { _searchCount.textContent = '0'; return; }
          gotoMatch(0);
        })
        .catch(() => { if (seq === _seq) _searchCount.textContent = '0'; });
      return;
    }
    // Fallback: rendered messages only (original behavior).
    const { spans } = highlightRendered(_query.toLowerCase());
    _searchMatches = spans;
    _searchCount.textContent = _searchMatches.length > 0 ? `${1}/${_searchMatches.length}` : '0';
    if (_searchMatches.length > 0) _searchMatches[0].scrollIntoView({ block: 'center', behavior: _scrollBehavior() });
  }

  function searchNext(dir) {
    if (_matches.length > 0) { gotoMatch(_matchIdx + dir); return; }
    if (_searchMatches.length === 0) return;
    _searchMatches[_matchIdx].classList.remove('i-search-hl-current');
    _matchIdx = (_matchIdx + dir + _searchMatches.length) % _searchMatches.length;
    _searchMatches[_matchIdx].classList.add('i-search-hl-current');
    _searchMatches[_matchIdx].scrollIntoView({ block: 'center', behavior: _scrollBehavior() });
    _searchCount.textContent = `${_matchIdx + 1}/${_searchMatches.length}`;
  }

  _searchInput?.addEventListener('input', (e) => searchInChat(e.target.value));
  _searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); searchNext(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') closeSearchBar();
  });
  DOM.get('search-chat-next')?.addEventListener('click', () => searchNext(1));
  DOM.get('search-chat-prev')?.addEventListener('click', () => searchNext(-1));
  DOM.get('search-chat-close')?.addEventListener('click', closeSearchBar);

  return { openSearchBar, closeSearchBar, searchInChat, searchNext };
}
