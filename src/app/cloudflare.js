// Connect-your-own-Cloudflare account linking and server provisioning. The
// token is device-local state only: this module sends it solely to
// api.cloudflare.com as a Bearer token, never to a Breeze relay or the
// provisioned server, and never exposes it through state or UI.
export const CLOUDFLARE_LINK_KEY = 'cloudflareLink';

const CF_API = 'https://api.cloudflare.com/client/v4';
const CF_TOKEN_PERMISSIONS = encodeURIComponent(JSON.stringify([
  { key: 'account_settings', type: 'read' },
  { key: 'workers_scripts', type: 'edit' },
  { key: 'workers_kv_storage', type: 'edit' },
]));
export const CLOUDFLARE_TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${CF_TOKEN_PERMISSIONS}&accountId=*&zoneId=all&name=Breeze%20server`;
const PERMISSION_ACCOUNT = 'Account Settings: Read';
const PERMISSION_WORKERS = 'Workers Scripts: Edit';
const PERMISSION_KV = 'Workers KV Storage: Edit';
const SECTION_SEL = '[data-cloudflare-section]';
const SETUP_ENTRY_SEL = '[data-cloudflare-setup-entry]';
const KV_TITLE = 'breeze-presence';
const SCRIPT_NAME = 'breeze';
const WORKER_SOURCE_PATH = '/server/breeze-worker.js';
const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json' });
const STEP_KEYS = Object.freeze({
  account: 'cfStepAccount',
  kv: 'cfStepKv',
  source: 'cfStepSource',
  upload: 'cfStepUpload',
  subdomain: 'cfStepSubdomain',
  health: 'cfStepHealth',
});

function cleanDeployment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {
    serverUrl: typeof raw.serverUrl === 'string' ? raw.serverUrl : '',
    accountId: typeof raw.accountId === 'string' ? raw.accountId : '',
    scriptName: typeof raw.scriptName === 'string' ? raw.scriptName : '',
    kvNamespaceId: typeof raw.kvNamespaceId === 'string' ? raw.kvNamespaceId : '',
    relayKey: typeof raw.relayKey === 'string' ? raw.relayKey : '',
    deployedAt: Number.isFinite(raw.deployedAt) ? raw.deployedAt : 0,
    verified: raw.verified === true,
  };
  return out.serverUrl && out.accountId && out.scriptName && out.kvNamespaceId ? out : null;
}

function cleanAccountChoices(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((a) => {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) return null;
    return { id: a.id, name: typeof a.name === 'string' && a.name ? a.name : a.id };
  }).filter(Boolean).slice(0, 50);
}

function cleanRecord(raw) {
  if (typeof raw === 'string' && raw) return { v: 1, token: raw, verified: null, deployment: null };
  if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) return null;
  const out = { v: 1, token: raw.token, verified: null, deployment: cleanDeployment(raw.deployment) };
  const v = raw.verified;
  if (v && typeof v === 'object') {
    out.verified = {
      at: Number.isFinite(v.at) ? v.at : 0,
      status: typeof v.status === 'string' ? v.status : '',
      accounts: Array.isArray(v.accounts) ? v.accounts.filter((a) => typeof a === 'string' && a).slice(0, 50) : [],
      accountId: typeof v.accountId === 'string' ? v.accountId : '',
      accountName: typeof v.accountName === 'string' ? v.accountName : '',
      accountChoices: cleanAccountChoices(v.accountChoices),
    };
  }
  return out;
}

const emptySetup = () => ({ state: 'idle', step: '', reason: '', serverUrl: '' });

export function createCloudflareLink(D) {
  const { t, esc, dbPut, dbGet, dbDel, showToast, safeSetHTML, domGet } = D;
  const cfFetch = D.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  const configuredProxyBase = () => typeof D.proxyBase === 'function' ? D.proxyBase() : D.proxyBase;
  const healthRetryAttempts = Number.isInteger(D.healthRetryAttempts) && D.healthRetryAttempts >= 1 ? D.healthRetryAttempts : 6;
  const healthRetryDelayMs = Number.isFinite(D.healthRetryDelayMs) && D.healthRetryDelayMs >= 0 ? D.healthRetryDelayMs : 1500;
  const healthTimeoutMs = Number.isFinite(D.healthTimeoutMs) && D.healthTimeoutMs >= 0 ? D.healthTimeoutMs : 10000;
  const sleep = typeof D.sleep === 'function' ? D.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const wired = new WeakSet();
  let observer = null;
  let opBusy = false;
  const newView = (over = {}) => ({
    kind: 'none', hasToken: false, accounts: [], accountChoices: [], accountId: '', tokenStatus: '', reason: '', setup: emptySetup(), deployment: null, ...over,
  });
  let view = newView();

  function sectionHtml() {
    return `<b class="i-g">${esc(t('settingsCloudflare'))}</b><br><span class="i-t3-10">${esc(t('cfNote'))}</span><br>`
      + `<span class="i-t3-10">${esc(t('cfGuideText'))} `
      + `<a href="${CLOUDFLARE_TOKEN_URL}" target="_blank" rel="noopener noreferrer">${esc(t('cfCreateTokenLink'))}</a></span><br>`
      + `<label class="i-cur">${esc(t('cfTokenLabel'))} <input type="password" class="cloudflare-token-input" autocomplete="off" placeholder="${esc(t('cfTokenPlaceholder'))}"></label><br>`
      + `<button type="button" class="btn btn-g btn-sm" data-action="cloudflare-quickstart">${esc(t('cfQuickSetup'))}</button> `
      + `<button type="button" class="btn btn-o btn-sm" data-action="cloudflare-save">${esc(t('cfSave'))}</button> `
      + `<button type="button" class="btn btn-o btn-sm" data-action="cloudflare-verify">${esc(t('cfVerify'))}</button> `
      + `<button type="button" class="btn btn-o btn-sm" data-action="cloudflare-setup">${esc(t('cfSetup'))}</button> `
      + `<button type="button" class="btn btn-o btn-sm" data-action="cloudflare-disconnect">${esc(t('cfDisconnect'))}</button><br>`
      + '<span class="i-t3-10" data-cloudflare-account-picker></span><br><span class="i-t3-10" data-cloudflare-status></span><br><span class="i-t3-10" data-cloudflare-setup-status></span>';
  }

  const body = () => domGet?.('settings-body') || null;
  const setupRoot = () => domGet?.('msg-setup') || null;
  const sections = () => {
    const out = [];
    const b = body();
    if (b?.querySelectorAll) out.push(...b.querySelectorAll(SECTION_SEL));
    const s = setupRoot();
    if (s?.querySelectorAll) {
      for (const el of s.querySelectorAll(SECTION_SEL)) {
        if (!out.includes(el)) out.push(el);
      }
    }
    return out;
  };

  function stepLabel(step) {
    return STEP_KEYS[step] ? t(STEP_KEYS[step]) : '';
  }

  function statusText() {
    if (view.kind === 'verifying') return t('cfStatusVerifying');
    if (view.kind === 'saved') return t('cfStatusSaved');
    if (view.kind === 'error') return t('cfStatusError', view.reason);
    if (view.kind === 'connected') {
      return view.accounts.length
        ? t('cfStatusConnected', view.accounts.join(', '), view.tokenStatus)
        : t('cfStatusConnectedNoAccounts', view.tokenStatus);
    }
    return t('cfStatusNone');
  }

  function setupStatusText() {
    const setup = view.setup || emptySetup();
    const dep = view.deployment;
    const url = setup.serverUrl || dep?.serverUrl || '';
    if (setup.state === 'running') return t('cfSetupRunning', stepLabel(setup.step));
    if (setup.state === 'error') return t('cfSetupFailed', stepLabel(setup.step), setup.reason);
    if (setup.state === 'done') return t('cfSetupDone', url);
    if (setup.state === 'unverified') return t('cfSetupUnverified', url, setup.reason || t('cfErrHealth'));
    if (dep?.serverUrl) return dep.verified ? t('cfSetupDone', dep.serverUrl) : t('cfSetupUnverified', dep.serverUrl, t('cfErrHealth'));
    return '';
  }

  function operationBusy() {
    return opBusy;
  }

  function busyResult() {
    return { ok: false, reason: t('cfErrBusy') };
  }

  function setOpBusy(value) {
    opBusy = value;
    renderAll();
  }

  function accountPickerHtml(busy) {
    const choices = Array.isArray(view.accountChoices) ? view.accountChoices : [];
    if (choices.length < 2) return '';
    const options = [`<option value="">${esc(t('cfAccountChoose'))}</option>`]
      .concat(choices.map((a) => `<option value="${esc(a.id)}"${a.id === view.accountId ? ' selected' : ''}>${esc(a.name)}</option>`))
      .join('');
    return `<label class="i-cur">${esc(t('cfAccountLabel'))} <select data-cloudflare-account-select${busy ? ' disabled' : ''}>${options}</select></label>`;
  }

  function updateButtons(section) {
    const busy = operationBusy();
    const disconnected = !view.hasToken;
    const input = section?.querySelector('.cloudflare-token-input');
    const hasInputToken = Boolean(String(input?.value || '').trim());
    const quickBtn = section?.querySelector('[data-action="cloudflare-quickstart"]');
    const saveBtn = section?.querySelector('[data-action="cloudflare-save"]');
    const verifyBtn = section?.querySelector('[data-action="cloudflare-verify"]');
    const setupBtn = section?.querySelector('[data-action="cloudflare-setup"]');
    const disconnectBtn = section?.querySelector('[data-action="cloudflare-disconnect"]');
    if (quickBtn) quickBtn.disabled = busy || !hasInputToken;
    if (saveBtn) saveBtn.disabled = busy || !hasInputToken;
    if (verifyBtn) verifyBtn.disabled = busy || disconnected;
    if (setupBtn) {
      setupBtn.disabled = busy || disconnected;
      const label = setupBtn.querySelector?.('.settings-row-label');
      if (label) label.textContent = view.deployment ? t('cfUpdate') : t('cfSetup');
      else setupBtn.textContent = view.deployment ? t('cfUpdate') : t('cfSetup');
    }
    if (disconnectBtn) disconnectBtn.disabled = busy || disconnected;
  }

  function render(section) {
    const status = section?.querySelector('[data-cloudflare-status]');
    if (status) safeSetHTML(status, esc(statusText()));
    const setupStatus = section?.querySelector('[data-cloudflare-setup-status]');
    if (setupStatus) safeSetHTML(setupStatus, esc(setupStatusText()));
    const picker = section?.querySelector('[data-cloudflare-account-picker]');
    if (picker) safeSetHTML(picker, accountPickerHtml(operationBusy()));
    updateButtons(section);
  }

  function renderAll() { for (const section of sections()) render(section); }

  function clearInputs() {
    for (const section of sections()) {
      const input = section.querySelector('.cloudflare-token-input');
      if (input) input.value = '';
    }
  }

  function wireSection(section) {
    if (!section) return;
    if (!wired.has(section)) {
      wired.add(section);
      section.querySelector('[data-action="cloudflare-quickstart"]')?.addEventListener('click', (ev) => {
        ev.preventDefault();
        const input = section.querySelector('.cloudflare-token-input');
        connectAndSetup(input?.value || '');
      });
      section.querySelector('[data-action="cloudflare-save"]')?.addEventListener('click', (ev) => {
        ev.preventDefault();
        const input = section.querySelector('.cloudflare-token-input');
        saveToken(input?.value || '');
      });
      section.querySelector('[data-action="cloudflare-verify"]')?.addEventListener('click', (ev) => { ev.preventDefault(); verify(); });
      section.querySelector('[data-action="cloudflare-setup"]')?.addEventListener('click', (ev) => { ev.preventDefault(); setupServer(); });
      section.querySelector('[data-action="cloudflare-disconnect"]')?.addEventListener('click', (ev) => { ev.preventDefault(); disconnect(); });
      section.addEventListener?.('input', (ev) => {
        if (ev.target?.classList?.contains('cloudflare-token-input')) updateButtons(section);
      });
      section.addEventListener?.('change', (ev) => {
        if (ev.target?.matches?.('[data-cloudflare-account-select]')) selectAccount(ev.target.value);
      });
    }
    render(section);
  }

  function scanSetupPage() {
    const root = setupRoot();
    if (!root) return;
    let entry = root.querySelector?.(SETUP_ENTRY_SEL) || null;
    if (!entry && typeof document !== 'undefined') {
      entry = document.createElement('div');
      entry.setAttribute('data-cloudflare-setup-entry', '');
      entry.className = 'setup-restore-more';
      safeSetHTML(entry,
        `<button type="button" class="btn btn-o setup-restore" data-action="cloudflare-setup-toggle" aria-expanded="false">${esc(t('cfSetupToggle'))}</button>`
        + `<div data-cloudflare-setup-panel class="cmd-panel-mono hidden"><div data-cloudflare-section>${sectionHtml()}</div></div>`
      );
      const footer = root.querySelector?.('.setup-footer') || null;
      if (footer && root.insertBefore) root.insertBefore(entry, footer);
      else if (root.appendChild) root.appendChild(entry);
    }
    if (!entry) return;
    if (!wired.has(entry)) {
      wired.add(entry);
      const toggle = entry.querySelector?.('[data-action="cloudflare-setup-toggle"]');
      const panel = entry.querySelector?.('[data-cloudflare-setup-panel]');
      toggle?.addEventListener('click', (ev) => {
        ev.preventDefault();
        if (!panel) return;
        const hidden = panel.classList.toggle('hidden');
        toggle.setAttribute?.('aria-expanded', hidden ? 'false' : 'true');
      });
    }
    const section = entry.querySelector?.(SECTION_SEL) || root.querySelector?.(SECTION_SEL) || null;
    wireSection(section);
  }

  function scan() {
    const b = body();
    if (b) {
      const container = b.querySelector('.cmd-panel-mono') || b;
      let section = container.querySelector(SECTION_SEL);
      if (!section && typeof document !== 'undefined') {
        section = document.createElement('div');
        section.setAttribute('data-cloudflare-section', '');
        safeSetHTML(section, sectionHtml());
        container.appendChild(section);
      }
      wireSection(section);
    }
    scanSetupPage();
  }

  async function readRecord() {
    const raw = await dbGet('settings', CLOUDFLARE_LINK_KEY);
    return cleanRecord(raw);
  }

  async function writeRecord(rec) {
    try {
      const written = await dbPut('settings', rec, CLOUDFLARE_LINK_KEY);
      return written !== false;
    } catch {
      return false;
    }
  }

  function setError(reason, hasToken = view.hasToken) {
    view = newView({ kind: 'error', hasToken, reason, setup: view.setup || emptySetup(), deployment: view.deployment || null });
    renderAll();
    return { ok: false, reason };
  }

  function cloudflareMessage(data, token) {
    const parts = [];
    for (const list of [data?.errors, data?.messages]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) if (typeof item?.message === 'string' && item.message) parts.push(item.message);
    }
    const msg = parts[0] || '';
    if (!msg || msg.includes(token)) return '';
    return msg.slice(0, 240);
  }

  async function cfRequest(path, token, opts = {}, honestStatus = false) {
    if (!cfFetch) return { errorKey: 'cfErrNetwork' };
    const configured = configuredProxyBase();
    if (configured === null) return { errorKey: 'cfErrNoProxy' };
    const apiBase = typeof configured === 'string' && configured ? configured.replace(/\/+$/, '') : CF_API;
    const init = { method: opts.method || 'GET', headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) } };
    if (opts.body !== undefined) init.body = opts.body;
    let resp;
    try {
      resp = await cfFetch(apiBase + path, init);
    } catch {
      return { errorKey: 'cfErrNetwork' };
    }
    if (!resp || typeof resp !== 'object') return { errorKey: 'cfErrApi' };
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    if (!resp.ok || !data || data.success !== true) {
      const authFailure = resp.status === 401 || resp.status === 403;
      const detail = cloudflareMessage(data, token);
      if (authFailure && opts.permission) {
        return {
          errorKey: 'cfErrPermission',
          errorDetail: detail ? t('cfErrPermissionDetail', opts.permission, detail) : t('cfErrPermission', opts.permission),
          status: resp.status,
        };
      }
      const errorKey = authFailure ? 'cfErrInvalidToken' : 'cfErrApi';
      let errorDetail = errorKey === 'cfErrInvalidToken' && !honestStatus ? '' : detail;
      if (!errorDetail && honestStatus) errorDetail = t('cfErrHttp', resp.status || t('unknown'));
      return { errorKey, errorDetail, status: resp.status };
    }
    return { data };
  }

  const cfGet = (path, token, permission = '') => cfRequest(path, token, { method: 'GET', permission });
  const reasonFor = (r) => r.errorDetail || t(r.errorKey || 'cfErrApi');

  async function saveTokenImpl(rawToken) {
    const token = String(rawToken || '').trim();
    if (!token) {
      showToast(t('cfErrTokenRequired'), 'error');
      return setError(t('cfErrTokenRequired'));
    }
    try {
      const written = await dbPut('settings', { v: 1, token, verified: null, deployment: null }, CLOUDFLARE_LINK_KEY);
      if (written === false) {
        showToast(t('cfErrStorage'), 'error');
        return setError(t('cfErrStorage'));
      }
    } catch {
      showToast(t('cfErrStorage'), 'error');
      return setError(t('cfErrStorage'));
    }
    view = newView({ kind: 'saved', hasToken: true });
    clearInputs();
    renderAll();
    showToast(t('cfSaved'), 'success');
    return { ok: true };
  }

  async function verifyImpl() {
    if (view.kind === 'verifying') return { ok: false, reason: t('cfStatusVerifying') };
    let rec = null;
    try {
      rec = await readRecord();
    } catch {
      return setError(t('cfErrStorage'));
    }
    if (!rec?.token) return setError(t('cfErrNoToken'), false);
    view = newView({ kind: 'verifying', hasToken: true, setup: view.setup || emptySetup(), deployment: view.deployment || null });
    renderAll();

    let tokenRes;
    try {
      tokenRes = await cfGet('/user/tokens/verify', rec.token);
    } catch {
      return setError(t('cfErrApi'));
    }
    if (tokenRes.errorKey) return setError(reasonFor(tokenRes));
    let accountRes;
    try {
      accountRes = await cfGet('/accounts', rec.token, PERMISSION_ACCOUNT);
    } catch {
      return setError(t('cfErrApi'));
    }
    if (accountRes.errorKey) return setError(reasonFor(accountRes));

    const result = tokenRes.data?.result;
    const tokenStatus = typeof result?.status === 'string' && result.status ? result.status : t('unknown');
    const accountObjs = (Array.isArray(accountRes.data?.result) ? accountRes.data.result : []).filter((a) => a && typeof a === 'object').slice(0, 50);
    const accounts = accountObjs.map((a) => typeof a?.name === 'string' ? a.name : '').filter(Boolean);
    const choices = cleanAccountChoices(accountObjs);
    if (tokenStatus !== 'active') return setError(t('cfErrTokenNotActive', tokenStatus));
    let selected = null;
    if (choices.length === 1) selected = choices[0];
    else selected = choices.find((a) => a.id === rec.verified?.accountId) || null;
    const verified = {
      at: Date.now(),
      status: tokenStatus,
      accounts,
      accountId: selected?.id || '',
      accountName: selected?.name || '',
      accountChoices: choices,
    };
    const written = await writeRecord({ v: 1, token: rec.token, verified, deployment: rec.deployment || null });
    if (!written) return setError(t('cfErrStorage'));
    view = newView({ kind: 'connected', hasToken: true, accounts, accountChoices: choices, accountId: selected?.id || '', tokenStatus, setup: view.setup || emptySetup(), deployment: rec.deployment || null });
    renderAll();
    return { ok: true, accounts, tokenStatus, accountRequired: choices.length > 1 && !selected };
  }

  function adoptVerifiedView(verified) {
    view.accounts = [...(verified?.accounts || [])];
    view.accountChoices = cleanAccountChoices(verified?.accountChoices);
    view.accountId = typeof verified?.accountId === 'string' ? verified.accountId : '';
  }

  async function persistAccountResolution(rec, choices, selected, accounts = null) {
    rec.verified = {
      at: rec.verified?.at || 0,
      status: rec.verified?.status || '',
      accounts: accounts || (Array.isArray(rec.verified?.accounts) ? rec.verified.accounts : choices.map((a) => a.name)).slice(0, 50),
      accountId: selected?.id || '',
      accountName: selected?.name || '',
      accountChoices: choices,
    };
    if (!(await writeRecord(rec))) return false;
    adoptVerifiedView(rec.verified);
    renderAll();
    return true;
  }

  async function resolveAccount(rec) {
    if (rec.verified?.accountId) return { accountId: rec.verified.accountId, accountName: rec.verified.accountName || '' };
    const storedChoices = cleanAccountChoices(rec.verified?.accountChoices);
    if (storedChoices.length) {
      const only = storedChoices.length === 1 ? storedChoices[0] : null;
      if (!(await persistAccountResolution(rec, storedChoices, only))) return { error: t('cfErrStorage') };
      if (!only) return { error: t('cfErrAccountRequired'), accountRequired: true };
      return { accountId: only.id, accountName: only.name };
    }
    let res;
    try {
      res = await cfRequest('/accounts', rec.token, { method: 'GET', permission: PERMISSION_ACCOUNT }, true);
    } catch {
      return { error: t('cfErrApi') };
    }
    if (res.errorKey) return { error: reasonFor(res) };
    const rows = Array.isArray(res.data?.result) ? res.data.result : [];
    const choices = cleanAccountChoices(rows);
    if (!choices.length) return { error: t('cfErrNoAccount') };
    const accounts = rows.map((a) => typeof a?.name === 'string' ? a.name : '').filter(Boolean).slice(0, 50);
    const only = choices.length === 1 ? choices[0] : null;
    if (!(await persistAccountResolution(rec, choices, only, accounts))) return { error: t('cfErrStorage') };
    if (!only) return { error: t('cfErrAccountRequired'), accountRequired: true };
    return { accountId: only.id, accountName: only.name };
  }

  async function findOrCreateKv(accountId, token) {
    const base = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces`;
    for (let page = 1; page <= 100; page++) {
      let res;
      try {
        res = await cfRequest(page === 1 ? base : `${base}?page=${page}`, token, { method: 'GET', permission: PERMISSION_KV }, true);
      } catch {
        return { error: t('cfErrApi') };
      }
      if (res.errorKey) return { error: reasonFor(res) };
      const rows = Array.isArray(res.data?.result) ? res.data.result : [];
      const found = rows.find((ns) => ns?.title === KV_TITLE && typeof ns?.id === 'string' && ns.id);
      if (found) return { id: found.id, created: false };
      const info = res.data?.result_info;
      const totalPages = Number(info?.total_pages || 1);
      const currentPage = Number(info?.page || page);
      if (!info || !(totalPages > currentPage)) break;
    }
    let created;
    try {
      created = await cfRequest(base, token, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ title: KV_TITLE }), permission: PERMISSION_KV }, true);
    } catch {
      return { error: t('cfErrApi') };
    }
    if (created.errorKey) return { error: reasonFor(created) };
    const id = created.data?.result?.id;
    return typeof id === 'string' && id ? { id, created: true } : { error: t('cfErrApi') };
  }

  async function fetchWorkerSource() {
    if (!cfFetch) return { error: t('cfErrNetwork') };
    let resp;
    try {
      resp = await cfFetch(WORKER_SOURCE_PATH, { method: 'GET' });
    } catch {
      return { error: t('cfErrNetwork') };
    }
    if (!resp?.ok) return { error: t('cfErrHttp', resp?.status || t('unknown')) };
    try {
      const source = await resp.text();
      return source ? { source } : { error: t('cfErrWorkerSource') };
    } catch {
      return { error: t('cfErrNetwork') };
    }
  }

  function bytesToBase64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  async function generateRelayIdentity() {
    if (typeof D.generateRelayIdentity === 'function') return D.generateRelayIdentity();
    const subtle = globalThis.crypto?.subtle;
    if (!subtle?.generateKey || !subtle?.exportKey) return null;
    try {
      const pair = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
      const priv = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
      return { publicKey: bytesToBase64(pub), privateKey: bytesToBase64(priv) };
    } catch {
      return null;
    }
  }

  async function uploadWorker(accountId, token, namespaceId, source, existingRelayKey = '') {
    const bindings = [{ type: 'kv_namespace', name: 'KV', namespace_id: namespaceId }];
    const metadata = {
      main_module: 'worker.js',
      bindings,
      compatibility_date: '2024-12-01',
    };
    let relayKey = '';
    if (existingRelayKey) {
      bindings.push({ type: 'plain_text', name: 'RELAY_PUBLIC_KEY', text: existingRelayKey });
      metadata.keep_bindings = ['secret_text'];
      relayKey = existingRelayKey;
    } else {
      const id = await generateRelayIdentity();
      if (id?.publicKey && id?.privateKey) {
        bindings.push({ type: 'plain_text', name: 'RELAY_PUBLIC_KEY', text: id.publicKey });
        bindings.push({ type: 'secret_text', name: 'RELAY_PRIVATE_KEY', text: id.privateKey });
        relayKey = id.publicKey;
      }
    }
    const form = new FormData();
    form.append('metadata', JSON.stringify(metadata));
    form.append('worker.js', new Blob([source], { type: 'application/javascript+module' }), 'worker.js');
    let res;
    try {
      res = await cfRequest(`/accounts/${encodeURIComponent(accountId)}/workers/scripts/${SCRIPT_NAME}`, token, { method: 'PUT', body: form, permission: PERMISSION_WORKERS }, true);
    } catch {
      return { error: t('cfErrApi') };
    }
    return res.errorKey ? { error: reasonFor(res) } : { ok: true, relayKey };
  }

  function makeSubdomainName() {
    let hex = '';
    try {
      const bytes = new Uint8Array(4);
      globalThis.crypto.getRandomValues(bytes);
      hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      hex = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
    }
    return `breeze-${hex}`;
  }

  async function registerSubdomain(base, token) {
    const candidate = makeSubdomainName();
    let created;
    try {
      created = await cfRequest(`${base}/workers/subdomain`, token, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ subdomain: candidate }), permission: PERMISSION_WORKERS }, true);
    } catch {
      return { error: t('cfErrApi') };
    }
    if (created.errorKey) return { error: reasonFor(created) };
    const name = created.data?.result?.subdomain || candidate;
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/i.test(name)) return { error: t('cfErrNoSubdomain') };
    return { subdomain: name };
  }

  async function enableSubdomain(accountId, token) {
    const base = `/accounts/${encodeURIComponent(accountId)}`;
    const enableScript = () => cfRequest(`${base}/workers/scripts/${SCRIPT_NAME}/subdomain`, token, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ enabled: true }), permission: PERMISSION_WORKERS }, true);
    let enable;
    try {
      enable = await enableScript();
    } catch {
      return { error: t('cfErrApi') };
    }
    let sub = null;
    if (!enable.errorKey) {
      try {
        sub = await cfRequest(`${base}/workers/subdomain`, token, { method: 'GET', permission: PERMISSION_WORKERS }, true);
      } catch {
        return { error: t('cfErrApi') };
      }
      const existing = !sub.errorKey ? sub.data?.result?.subdomain : null;
      if (typeof existing === 'string' && /^[a-z0-9-]+$/i.test(existing)) {
        return { serverUrl: `https://${SCRIPT_NAME}.${existing}.workers.dev` };
      }
    }
    // Brand-new Cloudflare accounts have no workers.dev subdomain yet (404).
    const missingSubdomain = enable.status === 404 || sub?.status === 404 || (!enable.errorKey && !sub?.errorKey);
    if (!missingSubdomain) return { error: reasonFor(enable.errorKey ? enable : sub) };
    const reg = await registerSubdomain(base, token);
    if (reg.error) return { error: reg.error };
    if (enable.errorKey) {
      let retry;
      try {
        retry = await enableScript();
      } catch {
        return { error: t('cfErrApi') };
      }
      if (retry.errorKey) return { error: reasonFor(retry) };
    }
    return { serverUrl: `https://${SCRIPT_NAME}.${reg.subdomain}.workers.dev` };
  }

  async function checkHealth(serverUrl) {
    if (!cfFetch) return { ok: false, reason: t('cfErrNetwork') };
    let lastReason = t('cfErrHealth');
    for (let attempt = 1; attempt <= healthRetryAttempts; attempt++) {
      let resp = null;
      let retryable = false;
      let timer = null;
      const init = { method: 'GET' };
      if (healthTimeoutMs > 0 && typeof AbortController === 'function') {
        const ac = new AbortController();
        init.signal = ac.signal;
        timer = setTimeout(() => ac.abort(), healthTimeoutMs);
      }
      try {
        resp = await cfFetch(serverUrl + '/api/health', init);
      } catch {
        lastReason = t('cfErrNetwork');
        retryable = true;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (resp) {
        if (resp.ok) {
          try {
            const data = await resp.json();
            if (data?.ok === true) {
              return { ok: true, reason: '', relayKey: typeof data.relayKey === 'string' ? data.relayKey : '' };
            }
            lastReason = t('cfErrHealth');
          } catch {
            lastReason = t('cfErrHealth');
          }
        } else {
          lastReason = t('cfErrHttp', resp.status || t('unknown'));
          retryable = resp.status === 404 || resp.status === 502 || resp.status === 503 || (resp.status >= 520 && resp.status <= 526);
        }
      }
      if (!retryable || attempt >= healthRetryAttempts) return { ok: false, reason: lastReason };
      if (healthRetryDelayMs > 0) await sleep(healthRetryDelayMs);
    }
    return { ok: false, reason: lastReason };
  }

  function startSetupStep(step) {
    view.setup = { state: 'running', step, reason: '', serverUrl: view.deployment?.serverUrl || '' };
    renderAll();
  }

  function failSetup(step, reason) {
    view.setup = { state: 'error', step, reason, serverUrl: view.deployment?.serverUrl || '' };
    renderAll();
    return { ok: false, step, reason };
  }

  async function setupServerImpl() {
    let rec = null;
    try {
      rec = await readRecord();
    } catch {
      return failSetup('account', t('cfErrStorage'));
    }
    if (!rec?.token) return failSetup('account', t('cfErrNoToken'));

    startSetupStep('account');
    let account;
    try {
      account = await resolveAccount(rec);
    } catch {
      account = { error: t('cfErrApi') };
    }
    if (account.error) {
      const failed = failSetup('account', account.error);
      if (account.accountRequired) failed.accountRequired = true;
      return failed;
    }

    startSetupStep('kv');
    let kv;
    try {
      kv = await findOrCreateKv(account.accountId, rec.token);
    } catch {
      kv = { error: t('cfErrApi') };
    }
    if (kv.error) return failSetup('kv', kv.error);

    startSetupStep('source');
    let sourceRes;
    try {
      sourceRes = await fetchWorkerSource();
    } catch {
      sourceRes = { error: t('cfErrNetwork') };
    }
    if (sourceRes.error) return failSetup('source', sourceRes.error);

    startSetupStep('upload');
    const existingRelayKey = rec.deployment?.verified && rec.deployment?.relayKey ? rec.deployment.relayKey : '';
    let upload;
    try {
      upload = await uploadWorker(account.accountId, rec.token, kv.id, sourceRes.source, existingRelayKey);
    } catch {
      upload = { error: t('cfErrApi') };
    }
    if (upload.error) return failSetup('upload', upload.error);

    startSetupStep('subdomain');
    let sub;
    try {
      sub = await enableSubdomain(account.accountId, rec.token);
    } catch {
      sub = { error: t('cfErrApi') };
    }
    if (sub.error) return failSetup('subdomain', sub.error);

    startSetupStep('health');
    let health;
    try {
      health = await checkHealth(sub.serverUrl);
    } catch {
      health = { ok: false, reason: t('cfErrNetwork') };
    }
    const deployment = { serverUrl: sub.serverUrl, accountId: account.accountId, scriptName: SCRIPT_NAME, kvNamespaceId: kv.id, relayKey: upload.relayKey || health.relayKey || '', deployedAt: Date.now(), verified: health.ok === true };
    const next = { v: 1, token: rec.token, verified: rec.verified || null, deployment };
    let saved = false;
    try {
      saved = await writeRecord(next);
    } catch {
      saved = false;
    }
    if (!saved) return failSetup('health', t('cfErrStorage'));
    view.deployment = deployment;
    view.setup = health.ok
      ? { state: 'done', step: 'health', reason: '', serverUrl: sub.serverUrl }
      : { state: 'unverified', step: 'health', reason: health.reason || t('cfErrHealth'), serverUrl: sub.serverUrl };
    renderAll();
    if (health.ok && typeof D.onServerReady === 'function') {
      try {
        await D.onServerReady(deployment);
      } catch (err) {
        D.dbg?.(err, 'cloudflare-on-server-ready');
      }
    }
    return health.ok
      ? { ok: true, serverUrl: sub.serverUrl, deployment }
      : { ok: false, deployed: true, unverified: true, step: 'health', reason: health.reason || t('cfErrHealth'), serverUrl: sub.serverUrl, deployment };
  }

  async function saveToken(rawToken) {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      return await saveTokenImpl(rawToken);
    } finally {
      setOpBusy(false);
    }
  }

  async function verify() {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      return await verifyImpl();
    } finally {
      setOpBusy(false);
    }
  }

  async function setupServer() {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      return await setupServerImpl();
    } finally {
      setOpBusy(false);
    }
  }

  async function selectAccount(accountId) {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      let rec = null;
      try {
        rec = await readRecord();
      } catch {
        return setError(t('cfErrStorage'));
      }
      const choices = cleanAccountChoices(rec?.verified?.accountChoices);
      const choice = choices.find((a) => a.id === accountId);
      if (!rec?.token || !choice) return setError(t('cfErrAccountRequired'), Boolean(rec?.token));
      rec.verified = { ...rec.verified, accountId: choice.id, accountName: choice.name, accountChoices: choices };
      if (!(await writeRecord(rec))) return setError(t('cfErrStorage'));
      adoptVerifiedView(rec.verified);
      renderAll();
      if (view.setup?.state === 'error' && view.setup.step === 'account') return await setupServerImpl();
      return { ok: true, accountId: choice.id, accountName: choice.name };
    } finally {
      setOpBusy(false);
    }
  }

  async function connectAndSetup(rawToken) {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      const trimmed = typeof rawToken === 'string' ? rawToken.trim() : '';
      let freshlySaved = false;
      if (trimmed) {
        const saved = await saveTokenImpl(trimmed);
        if (!saved?.ok) return saved;
        freshlySaved = true;
      } else if (!view.hasToken) {
        let existing = null;
        try { existing = await readRecord(); } catch { existing = null; }
        if (!existing) return saveTokenImpl('');
      }
      if (freshlySaved || view.kind !== 'connected') {
        startSetupStep('account');
        const verified = await verifyImpl();
        if (!verified?.ok) return failSetup('account', verified?.reason || t('cfErrApi'));
      }
      return await setupServerImpl();
    } finally {
      setOpBusy(false);
    }
  }

  async function disconnect() {
    if (operationBusy()) return busyResult();
    setOpBusy(true);
    try {
      return await disconnectImpl();
    } finally {
      setOpBusy(false);
    }
  }

  async function disconnectImpl() {
    try {
      await dbDel('settings', CLOUDFLARE_LINK_KEY);
    } catch {
      showToast(t('cfErrStorage'), 'error');
      return setError(t('cfErrStorage'));
    }
    view = newView();
    clearInputs();
    renderAll();
    showToast(t('cfDisconnected'), 'success');
    return { ok: true };
  }

  async function refresh() {
    let rec = null;
    try {
      rec = await readRecord();
    } catch {
      view = newView({ kind: 'error', hasToken: view.hasToken, reason: t('cfErrStorage'), setup: view.setup || emptySetup(), deployment: view.deployment || null });
      renderAll();
      return snapshot();
    }
    const setup = view.setup?.state === 'running' ? view.setup : emptySetup();
    if (!rec) view = newView();
    else if (rec.verified?.status) {
      view = newView({ kind: 'connected', hasToken: true, accounts: [...rec.verified.accounts], accountChoices: cleanAccountChoices(rec.verified.accountChoices), accountId: rec.verified.accountId || '', tokenStatus: rec.verified.status, setup, deployment: rec.deployment || null });
    } else view = newView({ kind: 'saved', hasToken: true, setup, deployment: rec.deployment || null });
    renderAll();
    return snapshot();
  }

  function snapshot() {
    return {
      kind: view.kind,
      hasToken: view.hasToken,
      accounts: [...view.accounts],
      accountChoices: cleanAccountChoices(view.accountChoices),
      accountId: view.accountId || '',
      tokenStatus: view.tokenStatus,
      reason: view.reason,
      setup: { ...(view.setup || emptySetup()) },
      deployment: view.deployment ? { ...view.deployment } : null,
    };
  }

  function install() {
    scan();
    refresh();
    const b = body();
    if (b && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(scan);
      observer.observe(b, { childList: true });
    }
    return api;
  }

  const api = {
    install,
    scan,
    refresh,
    saveToken,
    save: saveToken,
    verify,
    verifyConnection: verify,
    setupServer,
    setup: setupServer,
    connectAndSetup,
    quickstart: connectAndSetup,
    selectAccount,
    disconnect,
    snapshot,
    statusText,
    setupStatusText,
    destroy: () => observer?.disconnect(),
  };
  return api;
}
