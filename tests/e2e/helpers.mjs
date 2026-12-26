// Shared E2E helpers. `createIdentity` used to be copy-pasted into 11 spec files, and the
// copies had drifted: some seeded the consent banner, some didn't; some rejected on
// IndexedDB errors, some swallowed them. This is the canonical version.
import { expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

const dbVersion = Number(readFileSync(new URL('../../index.html', import.meta.url), 'utf8').match(/\bconst DB_VER = (\d+);/)[1]);

export async function openAddContact(page, choice = 'add') {
  await page.locator('#b-msg-add').click();
  await page.locator(`dialog[open] [data-choice="${choice}"]`).click();
}

// Slash commands need an open chat. Keep the sender under test inactive for unread checks.
export async function openCommandChat(page) {
  const link = new URL('/', page.url());
  link.searchParams.set('name', 'Command chat');
  link.searchParams.set('add', await page.evaluate(async () => {
    const pair = await crypto.subtle.generateKey('X25519', true, ['deriveBits']);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))));
  }));
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  await input.fill(link.href);
  await input.press('Enter');
  await page.locator('#msg-contacts .contact', { hasText: 'Command chat' }).click();
  await expect(page.locator('#msg-input')).toBeVisible();
}

export async function enableDirectConnections(page) {
  await page.locator('#b-msg-settings').click();
  await page.locator('input[data-setting="relay-only"]').uncheck();
  await page.locator('#b-settings-back').click();
  await expect(page.locator('#settings-view')).toBeHidden();
}

// Pre-accept the consent banner (it renders bottom-fixed and intercepts clicks on elements
// the specs drive — consent UX itself is covered by account.spec, not every spec's setup).
// Seeding is a no-op for specs that never hit the banner.
export function seedConsent(page) {
  return page.addInitScript(() => {
    try { localStorage.setItem('brz-consent', String(Date.now())); } catch {}
  });
}

// Submits the setup form through its one primary action: the name field
// (#msg-name-random, prefilled with a generated name) plus "Get started"
// (#b-msg-setup-random), which creates a modeless identity with no
// recovery-phrase dialog. The phrase-mode create button still exists
// inside the restore expander; specs that need a recovery phrase use the
// in-app kit flow instead.
export async function submitSetup(page) {
  await page.context().grantPermissions(['notifications']);
  await page.locator('#b-msg-setup-random').click();
  await page.locator('#msg-main:not(.hidden)').first().waitFor();
}

export function readMyPub(page) {
  return page.evaluate(version => new Promise((resolve, reject) => {
    const req = indexedDB.open('breeze-messenger', version);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const getReq = req.result.transaction('identity', 'readonly')
        .objectStore('identity').get('keys');
      getReq.onsuccess = () => resolve(getReq.result?.pubB64);
      getReq.onerror = () => reject(getReq.error);
    };
  }), dbVersion);
}

// Drives the current primary one-tap setup CTA (#msg-name-random + #b-msg-setup-random),
// which creates a random identity without a recovery-phrase modal.
export async function createRandomIdentity(page, name, { navigate = true } = {}) {
  await seedConsent(page);
  if (navigate) await page.goto('/');
  await page.locator('#msg-name-random').fill(name);
  await page.locator('#b-msg-setup-random').click();
  await expect(page.locator('#msg-main')).toBeVisible();
  return readMyPub(page);
}

// Drives the distribution-mode server gate's "Add your server" flow against a
// real attesting relay URL: connection-string dialog -> automatic Ed25519
// attestation check (the ready line shows URL + fingerprint) -> Add relay
// -> post-add invite prompt -> gate cleared.
export async function addServerViaGate(page, relayUrl, { expectedFingerprint, acceptInvitePrompt = false } = {}) {
  const gate = page.locator('#msg-server-gate-panel');
  await expect(gate).toBeVisible();
  await gate.locator('.server-gate-add').click();

  const connectDialog = page.locator('.qr-modal').filter({ has: page.locator('textarea') });
  await expect(connectDialog).toBeVisible();
  await connectDialog.locator('textarea').fill(relayUrl);

  const ready = connectDialog.locator('[aria-live="polite"]');
  await expect(ready).toContainText(relayUrl.replace(/\/$/, ''), { timeout: 15_000 });
  if (expectedFingerprint) await expect(ready).toContainText(expectedFingerprint);
  const addBtn = connectDialog.locator('button').filter({ hasText: 'Add relay' });
  await expect(addBtn).toBeEnabled();
  await addBtn.click();

  const invitePrompt = page.locator('dialog[open]').filter({ hasText: 'Server added' });
  await expect(invitePrompt).toBeVisible({ timeout: 15_000 });
  await invitePrompt.locator(acceptInvitePrompt ? 'button[value="ok"]' : 'button[value="cancel"]').click();
  await expect(invitePrompt).toBeHidden();
  await expect(connectDialog).toBeHidden();

  await expect(gate).toBeHidden();
  await expect(page.locator('#msg-server-banner')).toBeHidden();
  await expect(page.locator('#b-msg-setup-random')).toBeVisible();
}

// Drives the real identity-creation UI and returns the new identity's pubB64 read straight
// from IndexedDB (app internals live inside initMessenger()'s closure — unreachable from
// page.evaluate — but IndexedDB is a standard Web API). Mirrors initMessenger's own open
// (dbName 'breeze-messenger', DB_VER from index.html) and the 'identity' store's 'keys' record.
// `navigate: false` for callers that already goto'd a deep link (e.g. ?join= URLs), where
// re-navigating to '/' would discard the token.
export async function createIdentity(page, name, { navigate = true, alias = '' } = {}) {
  await seedConsent(page);
  if (navigate) await page.goto('/');
  await page.locator('#msg-name-random').fill(name);
  await submitSetup(page);
  await expect(page.locator('#msg-main')).toBeVisible();
  // Optional @alias: the setup form no longer carries an alias field (the
  // friction pass removed it from the first screen), so claim it through
  // the real client path instead — the `/alias` command (bundle upload
  // first, then the signed + PoW alias claim — recovery-plan step 5) —
  // so specs get a genuinely registered handle without touching the
  // Worker API directly.
  if (alias) {
    await page.locator('#msg-input').fill(`/alias ${alias}`);
    await page.locator('#msg-input').press('Enter');
    await expect(page.locator('.toast-container')).toContainText(alias, { timeout: 90_000 });
  }
  return readMyPub(page);
}

export const readSetting = (page, key) => page.evaluate(key => new Promise((resolve, reject) => {
  const req = indexedDB.open('breeze-messenger');
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result, tx = db.transaction('settings', 'readonly');
    const get = tx.objectStore('settings').get(key);
    tx.oncomplete = () => { resolve(get.result); db.close(); };
    tx.onerror = () => reject(tx.error);
  };
}), key);
export const readOutbox = async page => await readSetting(page, 'outbox') || {};

export async function enableVault(page, chatName) {
  await page.locator('#msg-input').fill('/vault enable');
  await page.locator('#b-msg-send').click();
  await page.locator('dialog[open] button[value="ok"]').click();
  const pass = 'separate outbox vault passphrase';
  for (const value of [pass, pass, '']) {
    await page.locator('dialog[open] .modal-input').fill(value);
    await page.locator('dialog[open] button[value="ok"]').click();
  }
  await openChat(page, pass, chatName);
  return pass;
}

export async function openChat(page, pass, chatName) {
  if (pass) {
    await page.locator('#vault-gate input').fill(pass);
    await page.locator('#vault-gate button').click();
  }
  await page.locator('#msg-contacts .contact:not(.self-card)', { hasText: chatName }).click();
}

// Read through the unlocked account; vault settings have opaque IndexedDB keys.
export const pendingSignals = page => page.evaluate(async () =>
  (await window.dbGetAll('settings')).flatMap(row => Array.isArray(row) ? row.filter(item => item?.payload?.isSignal) : []));

export async function editMessage(page, oldText, text) {
  await page.locator('#msg-messages .msg.me', { hasText: oldText }).click({ button: 'right' });
  await page.locator('.ctx-menu div', { hasText: /^Edit$|^編集$/ }).click();
  const dialog = page.locator('dialog[aria-labelledby]');
  await dialog.locator('.modal-input').fill(text);
  await dialog.locator('[value="ok"]').click();
}

// Every stored message, with its body opened. Since D23 (C9) the 'messages' store holds
// bodies sealed at rest ({ text: '', enc: { v, iv, ct } }) under the 'msgkey' keywrap slot
// — a plaintext JWK while app-lock is off, which is how every spec runs — so reading
// `rec.text` straight off IndexedDB sees '' for every message the app wrote. This mirrors
// _msgOpenRecord (AES-GCM, AAD 'breeze-msgstore-v1:<msgId>'); legacy plaintext rows pass
// through unchanged, exactly as the app treats them.
export function readMessages(page) {
  return page.evaluate(version => new Promise((resolve, reject) => {
    const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const req = indexedDB.open('breeze-messenger', version);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction(['messages', 'identity'], 'readonly');
      const all = tx.objectStore('messages').getAll();
      const keyReq = tx.objectStore('identity').get('msgkey');
      tx.onerror = () => reject(tx.error);
      tx.oncomplete = async () => {
        try {
          const jwk = keyReq.result?.priv;
          const key = jwk ? await crypto.subtle.importKey('jwk', jwk, { name: 'AES-GCM' }, false, ['decrypt']) : null;
          resolve(await Promise.all((all.result || []).map(async (rec) => {
            if (!rec.enc || !key) return rec;
            const pt = await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: unb64(rec.enc.iv), additionalData: new TextEncoder().encode('breeze-msgstore-v1:' + rec.msgId) },
              key, unb64(rec.enc.ct));
            return { ...rec, text: new TextDecoder().decode(pt) };
          })));
        } catch (e) { reject(e); }
      };
    };
  }), dbVersion);
}
