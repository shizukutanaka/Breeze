// First-run friction removal (2026-12-09 spec): a generated display
// name prefilled on the setup screen, and the one-field add-server
// dialog. The pure pieces (name generation, connection-string parsing,
// the check state machine) are exported separately from the DOM
// builder so tests can drive them without a browser.
//
// Connection-string contract: a server operator hands the user ONE
// string carrying everything the add flow needs —
//   - a bare relay URL (the legacy form, still accepted), or
//   - a URL whose query/fragment carries pin= / fp= (or fingerprint=)
//     and pass= (or token=), or
//   - a JSON object: {"url": "...", "pin": "...", "fingerprint": "...",
//     "pass": "bzpass_..."}
// The pin/fingerprint in the string are EXPECTATIONS, never the stored
// value: the add flow attests the relay live and stores only the key
// the relay itself proved (see _attestConnect in index.html). A
// mismatch refuses the add — fail-closed, never a silent re-pin.

const NAME_ADJECTIVES = [
  'Amber', 'Brave', 'Bright', 'Calm', 'Clever', 'Coral', 'Cozy', 'Daring',
  'Eager', 'Gentle', 'Golden', 'Happy', 'Jolly', 'Kind', 'Lively', 'Lucky',
  'Mellow', 'Noble', 'Quiet', 'Rapid', 'Silver', 'Sunny', 'Swift', 'Warm',
];
const NAME_NOUNS = [
  'Badger', 'Breeze', 'Cedar', 'Comet', 'Falcon', 'Harbor', 'Heron', 'Island',
  'Lantern', 'Maple', 'Meadow', 'Otter', 'Panda', 'Pebble', 'Pine', 'River',
  'Robin', 'Sparrow', 'Stone', 'Summit', 'Tiger', 'Valley', 'Wave', 'Willow',
];

// A friendly two-word display name ("Swift Otter"). The setup screen
// prefills this so starting takes one tap; the field stays editable
// and the name can be changed later in the profile.
export function generateDisplayName(rand = Math.random) {
  const pick = (list) => list[Math.min(list.length - 1, Math.max(0, Math.floor(rand() * list.length)))];
  return pick(NAME_ADJECTIVES) + ' ' + pick(NAME_NOUNS);
}

const MAX_CONNECT_LEN = 4096;
const MAX_FIELD_LEN = 512;
const MAX_FINGERPRINT_LEN = 256;
const CREDENTIAL_PARAMS = ['pin', 'fp', 'fingerprint', 'pass', 'token'];

function bounded(value, max) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v.length <= max ? v : null;
}

// Parse one pasted connection string. Returns
// { url, pin, fingerprint, pass } (absent parts are '') or null when
// the text cannot be a connection string at all. Wrong-typed or
// oversized credential fields reject the WHOLE string: silently
// dropping a mistyped pin would store a different key than the
// operator published (P-13: no silent value morphing).
export function parseRelayConnectString(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_CONNECT_LEN) return null;
  if (text.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(text); } catch { return null; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    for (const k of ['url', 'relay', 'address', ...CREDENTIAL_PARAMS]) {
      if (k in obj && typeof obj[k] !== 'string') return null;
    }
    const url = bounded(obj.url || obj.relay || obj.address || '', 2048);
    if (!url) return null;
    const pin = bounded(obj.pin || '', MAX_FIELD_LEN);
    const fingerprint = bounded(obj.fingerprint || obj.fp || '', MAX_FINGERPRINT_LEN);
    const pass = bounded(obj.pass || obj.token || '', MAX_FIELD_LEN);
    if (pin === null || fingerprint === null || pass === null) return null;
    return { url, pin, fingerprint, pass };
  }
  let u;
  try {
    u = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) ? text : 'https://' + text.replace(/^\/\//, ''));
  } catch { return null; }
  if (!u.hostname) return null;
  const found = {};
  const grab = (params) => {
    for (const k of CREDENTIAL_PARAMS) {
      const v = params.get(k);
      if (v !== null && found[k] === undefined) found[k] = v;
    }
  };
  grab(u.searchParams);
  if (u.hash.length > 1) {
    try { grab(new URLSearchParams(u.hash.slice(1))); } catch { /* a non-param fragment carries nothing */ }
  }
  const pin = bounded(found.pin || '', MAX_FIELD_LEN);
  const fingerprint = bounded(found.fingerprint || found.fp || '', MAX_FINGERPRINT_LEN);
  const pass = bounded(found.pass || found.token || '', MAX_FIELD_LEN);
  if (pin === null || fingerprint === null || pass === null) return null;
  for (const k of CREDENTIAL_PARAMS) u.searchParams.delete(k);
  // The cleaned URL never keeps the credentials: the stored relay
  // address must not leak the pass into settings, logs or shares.
  const hashParams = u.hash.length > 1 ? new URLSearchParams(u.hash.slice(1)) : null;
  if (hashParams) {
    for (const k of CREDENTIAL_PARAMS) hashParams.delete(k);
    const rest = hashParams.toString();
    u.hash = rest ? '#' + rest : '';
  }
  return { url: u.toString(), pin, fingerprint, pass };
}

// The gate's clipboard offer is deliberately stricter than the paste
// field: any URL the user happened to copy must not raise an "add this
// server" button. Only a string that carries credentials (or the JSON
// form) counts as a connection string here.
export function isClipboardConnectString(raw) {
  if (typeof raw !== 'string') return false;
  const parsed = parseRelayConnectString(raw);
  if (!parsed) return false;
  return raw.trim().startsWith('{') || !!(parsed.pin || parsed.fingerprint || parsed.pass);
}

// The add dialog's check state machine, DOM-free. The view is told
// what to show; attest() performs the live connection test (including
// the pin/fingerprint expectation check) and add() stores the relay.
// A monotonically increasing run id makes a slow earlier check lose to
// a newer edit — the Add button can only ever act on the exact string
// currently in the field (P-13: no stale-state actuation).
export function createRelayConnectController(deps) {
  const { t, attest, add, errorText, onClose, debounceMs = 350 } = deps;
  let runId = 0;
  let timer = null;
  let ready = null; // { res, parsed } for the string currently shown
  let adding = false;
  const view = { setStatus: () => {}, setAddEnabled: () => {} };

  function invalidate() {
    runId++;
    ready = null;
    if (timer) { clearTimeout(timer); timer = null; }
    view.setAddEnabled(false);
  }

  async function check(text) {
    const my = ++runId;
    const parsed = parseRelayConnectString(text);
    if (!parsed) { view.setStatus(errorText('invalid'), 'error'); return; }
    view.setStatus(t('relayConnectChecking'), '');
    let res;
    try { res = await attest(parsed); } catch(e) { res = { error: 'unreachable' }; }
    if (my !== runId) return; // a newer edit owns the dialog now
    if (!res || res.error) { view.setStatus(errorText(res?.error || 'unreachable'), 'error'); return; }
    ready = { res, parsed };
    view.setStatus(t('relayConnectReady', res.url, res.fingerprint), 'ok');
    view.setAddEnabled(true);
  }

  return {
    bind(nextView) { Object.assign(view, nextView); },
    input(text) {
      invalidate();
      if (!String(text || '').trim()) { view.setStatus('', ''); return; }
      timer = setTimeout(() => { timer = null; check(text); }, debounceMs);
    },
    // QR input skips the debounce: the string is complete by definition.
    immediate(text) { invalidate(); if (String(text || '').trim()) check(text); else view.setStatus('', ''); },
    async confirm() {
      if (!ready || adding) return;
      adding = true;
      view.setAddEnabled(false);
      const { res, parsed } = ready;
      try { await add(res, parsed); onClose?.(); }
      catch(e) { adding = false; view.setAddEnabled(true); }
    },
    dispose() { invalidate(); },
    get ready() { return ready; },
  };
}

// The dialog itself (browser-only, built like qr.js's modal: plain
// createElement, utility classes, no innerHTML for user text).
export function createRelayConnectFlow(deps) {
  const { t, showToast, dbg, startScan } = deps;
  let closeCurrent = null;
  function open(initialText = '') {
    closeCurrent?.();
    const holder = { close: null };
    const ctl = createRelayConnectController({ ...deps, onClose: () => holder.close?.() });
    const modal = document.createElement('div'), card = document.createElement('div');
    modal.className = 'upgrade-overlay'; card.className = 'qr-modal';
    const title = document.createElement('div'); title.className = 'cmd-title'; title.textContent = t('relayConnectTitle');
    const hint = document.createElement('p'); hint.className = 'settings-note'; hint.textContent = t('relayConnectHint');
    const input = document.createElement('textarea');
    input.className = 'field i-w100'; input.rows = 3; input.value = initialText || '';
    input.placeholder = 'https://relay.example.com'; input.setAttribute('aria-label', t('relayConnectLabel'));
    input.autocomplete = 'off'; input.spellcheck = false;
    const status = document.createElement('div'); status.className = 'settings-note'; status.setAttribute('aria-live', 'polite');
    const addBtn = document.createElement('button'); addBtn.className = 'btn btn-g i-w100 i-mb8'; addBtn.textContent = t('relayAddBtn'); addBtn.disabled = true;
    const closeBtn = document.createElement('button'); closeBtn.className = 'btn btn-o i-w100'; closeBtn.textContent = t('uiClose');
    let stopScan = null;
    const close = () => { stopScan?.(); ctl.dispose(); modal.remove(); document.removeEventListener('keydown', key); if (closeCurrent === close) closeCurrent = null; };
    closeCurrent = close;
    holder.close = close;
    const key = e => { if (e.key === 'Escape') close(); };
    closeBtn.onclick = close;
    modal.onclick = e => { if (e.target === modal) close(); };
    ctl.bind({
      setStatus: (text, kind) => { status.textContent = text; status.classList.toggle('color-r', kind === 'error'); status.classList.toggle('i-g', kind === 'ok'); },
      setAddEnabled: (on) => { addBtn.disabled = !on; },
    });
    // onClose is the controller's success hook: the add already ran.
    input.addEventListener('input', () => ctl.input(input.value));
    input.addEventListener('paste', () => setTimeout(() => ctl.immediate(input.value), 0));
    addBtn.onclick = () => { ctl.confirm(); };
    card.append(title, hint, input, status);
    if (typeof BarcodeDetector !== 'undefined' && typeof startScan === 'function') {
      const scanBtn = document.createElement('button'); scanBtn.className = 'btn btn-o i-w100 i-mb8'; scanBtn.textContent = t('scanQR');
      scanBtn.onclick = () => {
        scanBtn.disabled = true;
        stopScan = startScan({ container: card, onResult: value => { stopScan = null; scanBtn.disabled = false; input.value = value; ctl.immediate(value); },
          onError: e => { dbg(e, 'relay-connect-scan'); stopScan = null; scanBtn.disabled = false; showToast(t('toastCameraFail'), 'error'); } });
      };
      card.appendChild(scanBtn);
    }
    card.append(addBtn, closeBtn);
    modal.appendChild(card);
    document.body.appendChild(modal);
    document.addEventListener('keydown', key);
    if (initialText) ctl.immediate(initialText);
    input.focus();
  }
  return { open };
}

// The share side of the connection-string contract: a supporter who
// runs a relay hands its connection string to the person they help
// (the official hand-over path, usage-gap item 3). The builder is the
// exact inverse of parseRelayConnectString for the JSON form, and it
// has NO pass field at all: only the relay address and its public key
// (the pin expectation) are ever emitted, so a billing pass cannot
// leak through this path even if the caller's relay object carries
// one. The string is handed over directly (copy / QR) — it is never
// placed inside an invite link (2026-11-27 decision: invites carry
// identity/contact exchange only).
export function buildRelayConnectString(relay) {
  const url = bounded(relay?.url || '', 2048);
  if (!url) return null;
  const pin = bounded(relay?.pin || '', MAX_FIELD_LEN);
  if (pin === null) return null;
  const obj = { url };
  if (pin) obj.pin = pin;
  return JSON.stringify(obj);
}

// The share dialog (browser-only, built like the connect dialog:
// plain createElement, no innerHTML for user text). deps.relays()
// returns the supporter's home relays [{ url, pin, label }]; with
// more than one, a select switches which one is shown. The displayed
// string, the copied string and the QR payload are one and the same
// value, regenerated on every switch.
export function createRelayShareFlow(deps) {
  const { t, showToast, dbg, relays, generateQR } = deps;
  let closeCurrent = null;
  function open() {
    closeCurrent?.();
    const list = (typeof relays === 'function' ? relays() : []).filter(r => r && typeof r.url === 'string' && r.url);
    const modal = document.createElement('div'), card = document.createElement('div');
    modal.className = 'upgrade-overlay'; card.className = 'qr-modal';
    const title = document.createElement('div'); title.className = 'cmd-title'; title.textContent = t('relayShareTitle');
    const note = document.createElement('p'); note.className = 'settings-note'; note.textContent = t('relayShareNote');
    const field = document.createElement('textarea');
    field.className = 'field i-w100'; field.rows = 3; field.readOnly = true;
    field.setAttribute('aria-label', t('relayShareTitle'));
    field.autocomplete = 'off'; field.spellcheck = false;
    const qrHolder = document.createElement('div');
    const copyBtn = document.createElement('button'); copyBtn.className = 'btn btn-g i-w100 i-mb8'; copyBtn.textContent = t('uiCopyLink');
    const closeBtn = document.createElement('button'); closeBtn.className = 'btn btn-o i-w100'; closeBtn.textContent = t('uiClose');
    const close = () => { modal.remove(); document.removeEventListener('keydown', key); if (closeCurrent === close) closeCurrent = null; };
    closeCurrent = close;
    const key = e => { if (e.key === 'Escape') close(); };
    closeBtn.onclick = close;
    modal.onclick = e => { if (e.target === modal) close(); };
    let current = '';
    const render = (relay) => {
      current = buildRelayConnectString(relay) || '';
      field.value = current;
      copyBtn.textContent = t('uiCopyLink');
      qrHolder.replaceChildren();
      if (current && typeof generateQR === 'function') {
        try {
          const qr = generateQR(current);
          if (!qr) throw new Error('qr-unavailable');
          qr.className = 'qr-code';
          qrHolder.appendChild(qr);
        } catch (e) {
          dbg(e, 'relay-share-qr');
          const p = document.createElement('p'); p.textContent = t('rvQRTooLarge'); qrHolder.appendChild(p);
        }
      }
    };
    copyBtn.onclick = async () => {
      if (!current) return;
      try { await navigator.clipboard.writeText(current); copyBtn.textContent = t('uiCopied'); }
      catch (e) { dbg(e, 'relay-share-copy'); showToast(t('rvCopyFallback'), 'info'); }
    };
    card.append(title, note);
    if (list.length > 1) {
      const sel = document.createElement('select');
      sel.className = 'field i-w100 i-mb8'; sel.setAttribute('aria-label', t('relayShareTitle'));
      for (const r of list) {
        const o = document.createElement('option');
        o.value = r.url; o.textContent = r.label || r.url;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => { const r = list.find(x => x.url === sel.value); if (r) render(r); });
      card.appendChild(sel);
    }
    card.append(field, qrHolder, copyBtn, closeBtn);
    modal.appendChild(card);
    document.body.appendChild(modal);
    document.addEventListener('keydown', key);
    if (list.length) render(list[0]);
  }
  return { open };
}
