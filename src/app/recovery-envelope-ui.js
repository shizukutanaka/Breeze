// ============================================================================
// RECOVERY ENVELOPE UI — the settings-screen flow for the application-layer
// connector in src/app/recovery-envelope.js. The connector owns the crypto
// composition; this module owns only collection, validation, presentation and
// explicit failure display. It is deliberately lazy-loaded by index.html: the
// screen is rare, and this file must not join the boot-critical static module
// closure (sw.js is outside this slice). The pure flow and HTML builders are
// exported separately so tests can pin every transition with injected
// dependencies and without a browser DOM.
//
// BOUNDARIES PINNED HERE:
//   - the seed itself is never read from storage; the owner re-presents the
//     recovery phrase and passphrase;
//   - only identities recorded as recoveryMode:'phrase' can issue — random-key
//     (legacy/simple/none) identities fail before any prompt or split;
//   - fragments are displayed as text only. Nothing is saved, uploaded,
//     transferred or copied automatically;
//   - restoration returns the phrase for display only. It does not change the
//     current account or write identity material;
//   - BIP39's word checksum, fragment text transcription checks and the
//     recovery commitment are three distinct checks and are never conflated
//     in the user-facing wording.
// ============================================================================

import { createRecoveryEnvelope } from './recovery-envelope.js';

export const RECOVERY_ENVELOPE_DEFAULT_K = 2;
export const RECOVERY_ENVELOPE_DEFAULT_N = 3;
export const RECOVERY_ENVELOPE_MAX_SHARES = 255;

function failure(key, code, error) {
  const out = { ok: false, key, code };
  if (error) out.error = error;
  return out;
}

function countValue(value) {
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isInteger(n) ? n : NaN;
}

function validShareParameters(kValue, nValue) {
  const k = countValue(kValue);
  const n = countValue(nValue);
  if (!Number.isInteger(k) || !Number.isInteger(n)) return null;
  if (k < RECOVERY_ENVELOPE_DEFAULT_K || n > RECOVERY_ENVELOPE_MAX_SHARES || k > n) return null;
  return { k, n };
}

// The input contract is one fragment per line. The text codec itself accepts
// whitespace and missing/extra hyphens inside a fragment; line boundaries are
// only how this screen separates multiple fragments.
export function splitFragmentInput(text) {
  if (typeof text !== 'string') return [];
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function issueErrorKey(error) {
  switch (error?.code) {
    case 'PHRASE_INVALID': return 'toastRecoveryBadPhrase';
    case 'IDENTITY_MISMATCH': return 'recoveryEnvelopeMismatch';
    case 'PARAM_K_INTEGER':
    case 'PARAM_N_INTEGER':
    case 'PARAM_K_RANGE':
    case 'PARAM_N_RANGE':
    case 'PARAM_K_GT_N':
      return 'recoveryEnvelopeBadParams';
    default: return 'recoveryEnvelopeFailed';
  }
}

function restoreErrorKey(error) {
  if (error?.code === 'INSUFFICIENT_FRAGMENTS') return 'recoveryEnvelopeNeedMore';
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code.startsWith('TEXT_') || code.startsWith('FRAGMENT_') || code === 'RECOVERY_COMMITMENT_MISMATCH') {
    return 'recoveryEnvelopeBadFragment';
  }
  return 'recoveryEnvelopeFailed';
}

// Pure screen-flow core. Both connector methods and the identity read are
// injected; the runtime supplies the real connector module and dbGet, while
// tests can drive exact success and failure edges. Failures are data, never
// silent undefined/null successes, and connector errors retain their original
// machine-readable code on the result for inspection.
export function createRecoveryEnvelopeFlow({ connector, getIdentity } = {}) {
  async function checkIssueEligibility() {
    let identity;
    try { identity = await getIdentity?.(); }
    catch (error) { return failure('recoveryEnvelopeFailed', 'IDENTITY_READ', error); }
    if (!identity || typeof identity !== 'object') return failure('recoveryEnvelopeNoIdentity', 'NO_IDENTITY');
    if (identity.recoveryMode !== 'phrase') return failure('recoveryEnvelopeLegacy', 'LEGACY_IDENTITY');
    return { ok: true, identity };
  }

  async function issue(input = {}) {
    const eligible = await checkIssueEligibility();
    if (!eligible.ok) return eligible;
    if (typeof input.phrase !== 'string' || !input.phrase.trim()) {
      return failure('toastRecoveryBadPhrase', 'PHRASE_INVALID');
    }
    const params = validShareParameters(input.k, input.n);
    if (!params) return failure('recoveryEnvelopeBadParams', 'PARAMS_INVALID');
    try {
      const issued = await connector?.issueRecoveryEnvelope?.({
        phrase: input.phrase,
        passphrase: typeof input.passphrase === 'string' ? input.passphrase : '',
        identityPub: eligible.identity.pub,
      }, params);
      const valid = issued && issued.k === params.k && issued.n === params.n
        && Array.isArray(issued.fragments) && issued.fragments.length === params.n
        && issued.fragments.every((fragment) => typeof fragment === 'string' && fragment.length > 0);
      if (!valid) return failure('recoveryEnvelopeFailed', 'ISSUE_SHAPE');
      return { ok: true, k: params.k, n: params.n, fragments: issued.fragments.slice() };
    } catch (error) {
      return failure(issueErrorKey(error), error?.code || 'ISSUE_FAILED', error);
    }
  }

  async function restore(input = {}) {
    const fragments = splitFragmentInput(input.text);
    if (!fragments.length) return failure('recoveryEnvelopeNeedMore', 'NO_FRAGMENTS');
    try {
      const phrase = await connector?.restoreRecoveryEnvelope?.(fragments);
      if (typeof phrase !== 'string' || !phrase.trim()) {
        return failure('recoveryEnvelopeFailed', 'RESTORE_SHAPE');
      }
      return { ok: true, phrase, count: fragments.length };
    } catch (error) {
      return failure(restoreErrorKey(error), error?.code || 'RESTORE_FAILED', error);
    }
  }

  return { checkIssueEligibility, issue, restore };
}

export function issueDialogHtml({ t, esc, titleId }) {
  return `<div class="modal-title" id="${titleId}">${esc(t('recoveryEnvelopeIssueTitle'))}</div>
    <div class="modal-desc">${esc(t('recoveryEnvelopeOwnerDesc'))}</div>
    <label class="modal-desc">${esc(t('recoveryPhraseLabel'))}<textarea class="field modal-input re-phrase" dir="ltr" rows="4" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="${esc(t('recoveryPhraseLabel'))}"></textarea></label>
    <label class="modal-desc">${esc(t('recoveryPassLabel'))}<input class="field modal-input re-pass" type="password" autocomplete="current-password" aria-label="${esc(t('recoveryPassLabel'))}"></label>
    <div class="recovery-envelope-counts">
      <label class="modal-desc">${esc(t('recoveryEnvelopeKLabel'))}<input class="field modal-input re-k" type="number" min="2" max="${RECOVERY_ENVELOPE_MAX_SHARES}" step="1" value="${RECOVERY_ENVELOPE_DEFAULT_K}" aria-label="${esc(t('recoveryEnvelopeKLabel'))}"></label>
      <label class="modal-desc">${esc(t('recoveryEnvelopeNLabel'))}<input class="field modal-input re-n" type="number" min="2" max="${RECOVERY_ENVELOPE_MAX_SHARES}" step="1" value="${RECOVERY_ENVELOPE_DEFAULT_N}" aria-label="${esc(t('recoveryEnvelopeNLabel'))}"></label>
    </div>
    <div class="settings-note re-status" aria-live="polite"></div>
    <div class="modal-actions">
      <button class="btn btn-o btn-sm" value="cancel">${t('cancel')}</button>
      <button class="btn btn-g btn-sm" value="ok">${esc(t('recoveryEnvelopeCreate'))}</button>
    </div>`;
}

export function issueResultHtml({ t, esc, titleId, result }) {
  const rows = result.fragments.map((fragment, index) => {
    const label = t('recoveryEnvelopeFragmentLabel', index + 1, result.n);
    return `<label class="modal-desc recovery-envelope-fragment">${esc(label)}<textarea class="field modal-input recovery-envelope-fragment-text" dir="ltr" rows="3" readonly aria-label="${esc(label)}">${esc(fragment)}</textarea></label>`;
  }).join('');
  return `<div class="modal-title" id="${titleId}">${esc(t('recoveryEnvelopeResultTitle'))}</div>
    <div class="modal-desc">${esc(t('recoveryEnvelopeResultDesc', result.k, result.n))}</div>
    <div class="recovery-envelope-list">${rows}</div>
    <div class="modal-actions"><button class="btn btn-g btn-sm" value="cancel">${t('close')}</button></div>`;
}

export function restoreDialogHtml({ t, esc, titleId }) {
  return `<div class="modal-title" id="${titleId}">${esc(t('recoveryEnvelopeRestoreTitle'))}</div>
    <div class="modal-desc">${esc(t('recoveryEnvelopeRestoreDesc'))}</div>
    <label class="modal-desc">${esc(t('recoveryEnvelopeInputLabel'))}<textarea class="field modal-input re-fragments" dir="ltr" rows="8" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="${esc(t('recoveryEnvelopeInputLabel'))}"></textarea></label>
    <div class="settings-note re-status" aria-live="polite"></div>
    <div class="modal-actions">
      <button class="btn btn-o btn-sm" value="cancel">${t('cancel')}</button>
      <button class="btn btn-g btn-sm" value="ok">${esc(t('recoveryEnvelopeRestoreAction'))}</button>
    </div>`;
}

export function restoredPhraseHtml({ t, esc, titleId, phrase }) {
  return `<div class="modal-title" id="${titleId}">${esc(t('recoveryEnvelopeRestoredTitle'))}</div>
    <div class="modal-desc">${esc(t('recoveryEnvelopeRestoredDesc'))}</div>
    <textarea class="field modal-input recovery-envelope-phrase-text" dir="ltr" rows="4" readonly aria-label="${esc(t('recoveryPhraseLabel'))}">${esc(phrase)}</textarea>
    <div class="modal-actions"><button class="btn btn-g btn-sm" value="cancel">${t('close')}</button></div>`;
}

function failureHtml({ t, esc, titleId, result }) {
  return `<div class="modal-title" id="${titleId}">${esc(t('recoveryEnvelopeTitle'))}</div>
    <div class="modal-desc color-r">${esc(t(result.key || 'recoveryEnvelopeFailed'))}</div>
    <div class="modal-actions"><button class="btn btn-g btn-sm" value="cancel">${t('close')}</button></div>`;
}

// DOM adapter around the pure flow/builders. Dialog primitives arrive from the
// app's existing dialogs module through index.html; this module registers no
// global listeners, keeps no secret state after a dialog closes, and never
// writes storage.
export function createRecoveryEnvelopeUI(deps) {
  const flow = deps.flow || createRecoveryEnvelopeFlow(deps);
  const { t, esc, safeSetHTML, makeDialog, showDialog, wireDialogDismiss } = deps;

  function openResult(html) {
    const [dlg, titleId] = makeDialog();
    dlg.classList.add('recovery-envelope-dialog');
    safeSetHTML(dlg, typeof html === 'function' ? html(titleId) : html);
    showDialog(dlg);
    let settled = false;
    const close = () => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      dlg.remove();
    };
    wireDialogDismiss(dlg, close);
    return close;
  }

  function showFailure(result) {
    openResult((titleId) => failureHtml({ t, esc, titleId, result }));
  }

  function showIssueResult(result) {
    openResult((titleId) => issueResultHtml({ t, esc, titleId, result }));
  }

  function showRestoredPhrase(phrase) {
    openResult((titleId) => restoredPhraseHtml({ t, esc, titleId, phrase }));
  }

  async function openIssue() {
    const eligible = await flow.checkIssueEligibility();
    if (!eligible.ok) { showFailure(eligible); return; }
    const [dlg, titleId] = makeDialog();
    dlg.classList.add('recovery-envelope-dialog');
    safeSetHTML(dlg, issueDialogHtml({ t, esc, titleId }));
    showDialog(dlg);
    const status = dlg.querySelector('.re-status');
    const ok = dlg.querySelector('[value="ok"]');
    let settled = false;
    let busy = false;
    const close = () => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      dlg.remove();
    };
    wireDialogDismiss(dlg, close);
    dlg.querySelector('.re-phrase')?.focus();
    ok.onclick = async () => {
      if (busy || settled) return;
      busy = true;
      ok.disabled = true;
      status.classList.remove('color-r');
      status.textContent = t('recoveryEnvelopeWorking');
      let result;
      try {
        result = await flow.issue({
          phrase: dlg.querySelector('.re-phrase')?.value || '',
          passphrase: dlg.querySelector('.re-pass')?.value || '',
          k: dlg.querySelector('.re-k')?.value,
          n: dlg.querySelector('.re-n')?.value,
        });
      } catch (error) {
        result = failure('recoveryEnvelopeFailed', 'ISSUE_FAILED', error);
      }
      if (settled) return;
      if (result.ok) {
        close();
        showIssueResult(result);
        return;
      }
      status.textContent = t(result.key || 'recoveryEnvelopeFailed');
      status.classList.add('color-r');
      busy = false;
      ok.disabled = false;
    };
  }

  async function openRestore() {
    const [dlg, titleId] = makeDialog();
    dlg.classList.add('recovery-envelope-dialog');
    safeSetHTML(dlg, restoreDialogHtml({ t, esc, titleId }));
    showDialog(dlg);
    const status = dlg.querySelector('.re-status');
    const ok = dlg.querySelector('[value="ok"]');
    let settled = false;
    let busy = false;
    const close = () => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      dlg.remove();
    };
    wireDialogDismiss(dlg, close);
    dlg.querySelector('.re-fragments')?.focus();
    ok.onclick = async () => {
      if (busy || settled) return;
      busy = true;
      ok.disabled = true;
      status.classList.remove('color-r');
      status.textContent = t('recoveryEnvelopeWorking');
      let result;
      try {
        result = await flow.restore({ text: dlg.querySelector('.re-fragments')?.value || '' });
      } catch (error) {
        result = failure('recoveryEnvelopeFailed', 'RESTORE_FAILED', error);
      }
      if (settled) return;
      if (result.ok) {
        close();
        showRestoredPhrase(result.phrase);
        return;
      }
      status.textContent = t(result.key || 'recoveryEnvelopeFailed');
      status.classList.add('color-r');
      busy = false;
      ok.disabled = false;
    };
  }

  return { openIssue, openRestore };
}

// Runtime entry for the index.html click delegation. Keeping construction here
// leaves the shell wiring to one dynamic import; tests continue to use the
// injectable factories above rather than this convenience boundary.
export function openRecoveryEnvelopeScreen(which, deps) {
  const ui = createRecoveryEnvelopeUI({ connector: createRecoveryEnvelope(), ...deps });
  return which === 'restore' ? ui.openRestore() : ui.openIssue();
}

export default createRecoveryEnvelopeUI;
