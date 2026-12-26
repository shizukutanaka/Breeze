// Recovery envelope screen stage: the UI flow collects owner re-presentation,
// gates legacy/random-key identities, displays fragment texts or explicit
// failures, and restores a phrase for display only. These tests inject the
// connector/identity/dialog surfaces so the screen contract is pinned without
// a browser and without weakening the connector's own crypto tests.
import { describe, it, expect } from 'vitest';
import {
  createRecoveryEnvelopeFlow,
  createRecoveryEnvelopeUI,
  issueResultHtml,
  restoredPhraseHtml,
  splitFragmentInput,
} from '../src/app/recovery-envelope-ui.js';
import { createRecoveryEnvelope } from '../src/app/recovery-envelope.js';
import { entropyToPhrase, deriveIdentityMaterial } from '../src/crypto/seed.js';

const ENTROPY = Uint8Array.from({ length: 32 }, (_, i) => i);
const PASSPHRASE = 'correct horse battery staple';

function combinations(items, k) {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [first, ...rest] = items;
  return [
    ...combinations(rest, k - 1).map((tail) => [first, ...tail]),
    ...combinations(rest, k),
  ];
}

async function ownerSource(entropy = ENTROPY, passphrase = PASSPHRASE) {
  const material = await deriveIdentityMaterial(entropy, passphrase);
  return {
    phrase: await entropyToPhrase(entropy),
    passphrase,
    identityPub: Array.from(material.identityPubRaw),
  };
}

async function setup(options = {}) {
  const recoveryMode = Object.hasOwn(options, 'recoveryMode') ? options.recoveryMode : 'phrase';
  const source = await ownerSource();
  const real = createRecoveryEnvelope();
  const calls = { issue: [], restore: [] };
  const connector = {
    issueRecoveryEnvelope: async (src, opts) => {
      calls.issue.push({ src, opts });
      return real.issueRecoveryEnvelope(src, opts);
    },
    restoreRecoveryEnvelope: async (fragments) => {
      calls.restore.push(fragments);
      return real.restoreRecoveryEnvelope(fragments);
    },
  };
  const flow = createRecoveryEnvelopeFlow({
    connector,
    getIdentity: async () => ({ pub: source.identityPub, recoveryMode }),
  });
  return { source, flow, calls };
}

const testT = (key, ...args) => {
  const table = {
    cancel: 'Cancel', close: 'Close',
    recoveryPhraseLabel: 'Recovery phrase', recoveryPassLabel: 'Recovery passphrase',
  };
  let out = table[key] || key;
  args.forEach((arg, i) => { out = out.replaceAll(`{${i}}`, String(arg)); });
  return out;
};
const testEsc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

describe('recovery-envelope-ui — pure fragment input handling', () => {
  it('separates one fragment per line and ignores blank presentation lines', () => {
    expect(splitFragmentInput(' one \n\n two\r\n   \nthree ')).toEqual(['one', 'two', 'three']);
    expect(splitFragmentInput('')).toEqual([]);
    expect(splitFragmentInput(null)).toEqual([]);
  });
});

describe('recovery-envelope-ui — issuance flow', () => {
  it('re-presents phrase+passphrase to the connector and returns only displayable fragment texts', async () => {
    const { source, flow, calls } = await setup();
    const result = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: '2', n: '3' });
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ k: 2, n: 3 });
    expect(result.fragments).toHaveLength(3);
    expect(result.fragments.every((x) => typeof x === 'string' && x.length > 20)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(source.phrase);
    expect(calls.issue).toHaveLength(1);
    expect(calls.issue[0].src.phrase).toBe(source.phrase);
    expect(calls.issue[0].src.passphrase).toBe(source.passphrase);
    expect(calls.issue[0].src.identityPub).toEqual(source.identityPub);
  });

  it('pins the fragment presentation shape and copy boundary in the result HTML', async () => {
    const { source, flow } = await setup();
    const result = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    const html = issueResultHtml({ t: testT, esc: testEsc, titleId: 'title', result });
    expect(html).toContain('recoveryEnvelopeResultDesc');
    for (const fragment of result.fragments) expect(html).toContain(testEsc(fragment));
    expect(html).toContain('readonly');
    expect(html).not.toContain('copy');
    expect(html).not.toContain(source.phrase);
  });

  it('a wrong passphrase reproduces no key and is displayed as an explicit mismatch failure', async () => {
    const { source, flow } = await setup();
    const result = await flow.issue({ phrase: source.phrase, passphrase: 'wrong', k: 2, n: 3 });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ key: 'recoveryEnvelopeMismatch', code: 'IDENTITY_MISMATCH' });
  });

  it('a legacy random-key identity fails before the connector is consulted', async () => {
    const { source, flow, calls } = await setup({ recoveryMode: undefined });
    const result = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    expect(result).toMatchObject({ ok: false, key: 'recoveryEnvelopeLegacy', code: 'LEGACY_IDENTITY' });
    expect(calls.issue).toHaveLength(0);
  });

  it('simple/none recovery modes are legacy-shaped failures, never silent issuance', async () => {
    for (const recoveryMode of ['simple', 'none']) {
      const { source, flow, calls } = await setup({ recoveryMode });
      expect((await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 })).key).toBe('recoveryEnvelopeLegacy');
      expect(calls.issue).toHaveLength(0);
    }
  });

  it('missing identity and invalid k/n parameters are explicit failures before crypto work', async () => {
    const connector = {
      issueRecoveryEnvelope: async () => { throw new Error('must not be called'); },
      restoreRecoveryEnvelope: async () => { throw new Error('must not be called'); },
    };
    const missing = createRecoveryEnvelopeFlow({ connector, getIdentity: async () => null });
    expect(await missing.issue({ phrase: 'x', k: 2, n: 3 })).toMatchObject({ ok: false, key: 'recoveryEnvelopeNoIdentity' });

    const { source, flow } = await setup();
    for (const [k, n] of [[1, 3], [2, 1], [3, 2], [2, 256], ['x', 3], [2, 'x'], [2.5, 3]]) {
      const result = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k, n });
      expect(result).toMatchObject({ ok: false, key: 'recoveryEnvelopeBadParams', code: 'PARAMS_INVALID' });
    }
  });

  it('a malformed connector success shape is not reported as success', async () => {
    const flow = createRecoveryEnvelopeFlow({
      connector: {
        issueRecoveryEnvelope: async () => ({ k: 2, n: 3, fragments: ['only-one'] }),
        restoreRecoveryEnvelope: async () => '',
      },
      getIdentity: async () => ({ pub: new Array(32).fill(0), recoveryMode: 'phrase' }),
    });
    const result = await flow.issue({ phrase: 'word '.repeat(24), passphrase: '', k: 2, n: 3 });
    expect(result).toMatchObject({ ok: false, key: 'recoveryEnvelopeFailed', code: 'ISSUE_SHAPE' });
  });
});

describe('recovery-envelope-ui — restoration flow', () => {
  it('collects at least k fragments and returns the reproduced phrase for display', async () => {
    const { source, flow, calls } = await setup();
    const issued = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    for (const pair of combinations(issued.fragments, 2)) {
      const result = await flow.restore({ text: pair.join('\n') });
      expect(result).toMatchObject({ ok: true, phrase: source.phrase, count: 2 });
    }
    expect(calls.restore.length).toBeGreaterThan(0);
  });

  it('the restored-phrase HTML presents the phrase read-only and states that no account changed', async () => {
    const html = restoredPhraseHtml({ t: testT, esc: testEsc, titleId: 'title', phrase: '<phrase>' });
    expect(html).toContain('&lt;phrase&gt;');
    expect(html).toContain('readonly');
    expect(html).toContain('recoveryEnvelopeRestoredDesc');
  });

  it('fewer than k fragments produce the explicit need-more failure, not a wrong phrase', async () => {
    const { source, flow } = await setup();
    const issued = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    const result = await flow.restore({ text: issued.fragments[0] });
    expect(result).toMatchObject({ ok: false, key: 'recoveryEnvelopeNeedMore', code: 'INSUFFICIENT_FRAGMENTS' });
  });

  it('an empty collection is also an explicit need-more failure before connector restore', async () => {
    const { flow, calls } = await setup();
    expect(await flow.restore({ text: '\n \n' })).toMatchObject({ ok: false, key: 'recoveryEnvelopeNeedMore', code: 'NO_FRAGMENTS' });
    expect(calls.restore).toHaveLength(0);
  });

  it('malformed or mutually inconsistent fragments produce the explicit bad-fragment failure', async () => {
    const { source, flow } = await setup();
    const issued = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    const compact = issued.fragments[0].replaceAll('-', '');
    const damaged = `${compact[0] === '0' ? '1' : '0'}${compact.slice(1)}`;
    const result = await flow.restore({ text: `${damaged}\n${issued.fragments[1]}` });
    expect(result.ok).toBe(false);
    expect(result.key).toBe('recoveryEnvelopeBadFragment');
    expect(result.code).toBe('TEXT_CHECKSUM');
  });

  it('a false connector restoration shape cannot become a silent success', async () => {
    const flow = createRecoveryEnvelopeFlow({
      connector: {
        issueRecoveryEnvelope: async () => { throw new Error('unused'); },
        restoreRecoveryEnvelope: async () => '',
      },
      getIdentity: async () => ({ pub: new Array(32).fill(0), recoveryMode: 'phrase' }),
    });
    expect(await flow.restore({ text: 'anything' })).toMatchObject({ ok: false, key: 'recoveryEnvelopeFailed', code: 'RESTORE_SHAPE' });
  });
});

// A tiny structural fake is enough: the adapter only needs querySelector(),
// classList, close/remove and the HTML string handed to safeSetHTML. It is not
// a browser simulation and does not replace the real-dialog tests of dialogs.js.
function fakeDialogHarness() {
  const dialogs = [];
  function makeInput(value = '') {
    return { value, disabled: false, focus() {}, select() {} };
  }
  function makeDialog() {
    const dlg = {
      open: true,
      html: '',
      removed: false,
      classList: { add() {}, remove() {} },
      fields: {
        '.re-phrase': makeInput(), '.re-pass': makeInput(), '.re-k': makeInput('2'), '.re-n': makeInput('3'),
        '.re-fragments': makeInput(),
        '.re-status': { textContent: '', classList: { add() {}, remove() {} } },
        '[value="ok"]': { disabled: false, onclick: null },
      },
      querySelector(sel) { return this.fields[sel] || null; },
      close() { this.open = false; },
      remove() { this.removed = true; },
    };
    dialogs.push(dlg);
    return [dlg, `fake-title-${dialogs.length}`];
  }
  return {
    dialogs,
    deps: {
      t: testT,
      esc: testEsc,
      safeSetHTML: (dlg, html) => { dlg.html = html; },
      makeDialog,
      showDialog() {},
      wireDialogDismiss() {},
    },
  };
}

describe('recovery-envelope-ui — dialog adapter with injected dependencies', () => {
  it('issue submit closes the input dialog and opens a result dialog containing every fragment text', async () => {
    const { source, flow } = await setup();
    const harness = fakeDialogHarness();
    const ui = createRecoveryEnvelopeUI({ ...harness.deps, flow });
    await ui.openIssue();
    const input = harness.dialogs[0];
    input.fields['.re-phrase'].value = source.phrase;
    input.fields['.re-pass'].value = source.passphrase;
    await input.fields['[value="ok"]'].onclick();
    expect(harness.dialogs).toHaveLength(2);
    expect(input.removed).toBe(true);
    const html = harness.dialogs[1].html;
    expect(html).toContain('recoveryEnvelopeResultTitle');
    expect((html.match(/recovery-envelope-fragment-text/g) || [])).toHaveLength(3);
  });

  it('legacy identity opens an explicit failure dialog instead of the phrase prompt', async () => {
    const { flow } = await setup({ recoveryMode: 'simple' });
    const harness = fakeDialogHarness();
    const ui = createRecoveryEnvelopeUI({ ...harness.deps, flow });
    await ui.openIssue();
    expect(harness.dialogs).toHaveLength(1);
    expect(harness.dialogs[0].html).toContain('recoveryEnvelopeLegacy');
    expect(harness.dialogs[0].html).not.toContain('re-phrase');
  });

  it('restore submit closes the collection dialog and opens the reproduced phrase read-only', async () => {
    const { source, flow } = await setup();
    const issued = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    const harness = fakeDialogHarness();
    const ui = createRecoveryEnvelopeUI({ ...harness.deps, flow });
    await ui.openRestore();
    const input = harness.dialogs[0];
    input.fields['.re-fragments'].value = issued.fragments.slice(0, 2).join('\n');
    await input.fields['[value="ok"]'].onclick();
    expect(harness.dialogs).toHaveLength(2);
    expect(harness.dialogs[1].html).toContain(testEsc(source.phrase));
    expect(harness.dialogs[1].html).toContain('readonly');
  });

  it('a need-more restore failure stays in the collection dialog as visible text', async () => {
    const { source, flow } = await setup();
    const issued = await flow.issue({ phrase: source.phrase, passphrase: source.passphrase, k: 2, n: 3 });
    const harness = fakeDialogHarness();
    const ui = createRecoveryEnvelopeUI({ ...harness.deps, flow });
    await ui.openRestore();
    const input = harness.dialogs[0];
    input.fields['.re-fragments'].value = issued.fragments[0];
    await input.fields['[value="ok"]'].onclick();
    expect(harness.dialogs).toHaveLength(1);
    expect(input.removed).toBe(false);
    expect(input.fields['.re-status'].textContent).toBe('recoveryEnvelopeNeedMore');
    expect(input.fields['[value="ok"]'].disabled).toBe(false);
  });
});
