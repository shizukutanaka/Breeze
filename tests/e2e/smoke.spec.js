// First-ever real-browser E2E for the shipped index.html. Every other test in this
// repo verifies extracted function fragments (vitest + mirror-drift) or Worker
// handlers called directly — none of them ever load index.html as an actual document
// and let a real browser parse/execute it end to end. This catches what those can't:
// a runtime error during boot, a broken DOM id a script references, or the setup flow
// silently failing in a real Chromium.
import { test, expect } from '@playwright/test';
import { submitSetup, readMessages, openAddContact, openCommandChat } from './helpers.mjs';

test('boots to the setup screen with no console errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(new Error(msg.text())); });

  await page.goto('/');
  await expect(page.locator('#msg-setup')).toBeVisible();
  await expect(page.locator('#msg-main')).toBeHidden();
  expect(errors, 'no uncaught errors or console.error during boot').toEqual([]);
});

test('creating an identity reveals the main messenger UI', async ({ page }) => {
  await page.goto('/');
  await page.locator('#msg-name-random').fill('E2E Smoke Test');
  await submitSetup(page);

  await expect(page.locator('#msg-main')).toBeVisible();
  await expect(page.locator('#msg-setup')).toBeHidden();
  // Drafts need a recipient. The composer appears only after a chat opens.
  await expect(page.locator('#msg-input-bar')).toBeHidden();
  await openCommandChat(page);
  await expect(page.locator('#msg-input-bar')).toBeVisible();
  await expect(page.locator('#msg-input')).toHaveValue('');
  await page.locator('#msg-input').fill('before update');
  await page.evaluate(() => window.dispatchEvent(new Event('breeze-before-update')));
  expect(await page.evaluate(() => localStorage.getItem('brz-drafts'))).toBeNull();
  await page.reload();
  await page.locator('#msg-contacts .contact', { hasText: 'Command chat' }).click();
  await expect(page.locator('#msg-input')).toHaveValue('before update');
});

// The existing reload test proves the IDENTITY survives. It never checked that the contact
// LIST comes back — and "reopen the app, your contacts are gone" would be about the worst
// bug a messenger can have, so it gets its own assertion rather than being assumed.
test('the contact list survives a reload', async ({ browser }) => {
  const ctxA = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.70' } });
  const ctxB = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.71' } });
  const A = await ctxA.newPage(), B = await ctxB.newPage();
  const idOf = async (page, name) => {
    await page.goto('/');
    await page.locator('#msg-name-random').fill(name);
    await submitSetup(page);
    await expect(page.locator('#msg-main')).toBeVisible();
    return page.evaluate(() => new Promise((resolve) => {
      const req = indexedDB.open('breeze-messenger');
      req.onsuccess = () => {
        req.result.transaction('identity', 'readonly').objectStore('identity').get('keys')
          .onsuccess = (e) => resolve(e.target.result?.pubB64);
      };
    }));
  };
  await idOf(A, 'Keeper');
  const pubB = await idOf(B, 'Kept');

  await openAddContact(A);
  const dialog = A.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await expect(A.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1);

  await A.reload();
  await expect(A.locator('#msg-main')).toBeVisible();
  await expect(A.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1, { timeout: 15_000 });

  await ctxA.close(); await ctxB.close();
});

// The severe half of the same failure. The contact list vanishing is what you SEE; boot
// aborting part-way is what actually happened, and everything after the abort — including
// startPolling() — never runs. So this asserts the thing a user would notice second and
// care about most: after reopening the app, do messages still arrive at all?
test('messages still arrive after a reload (boot runs to completion)', async ({ browser }) => {
  // Two identities, two contact adds, a reload and a real delivery: the default 30 s budget
  // fits this in isolation but not under full-suite load. multidevice.spec.js raises its
  // budget for the same reason — a slow test is not a failing one.
  test.setTimeout(60_000);
  const ctxA = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.74' } });
  const ctxB = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.75' } });
  const A = await ctxA.newPage(), B = await ctxB.newPage();
  const idOf = async (page, name) => {
    await page.goto('/');
    await page.locator('#msg-name-random').fill(name);
    await submitSetup(page);
    await expect(page.locator('#msg-main')).toBeVisible();
    return page.evaluate(() => new Promise((resolve) => {
      const req = indexedDB.open('breeze-messenger');
      req.onsuccess = () => {
        req.result.transaction('identity', 'readonly').objectStore('identity').get('keys')
          .onsuccess = (e) => resolve(e.target.result?.pubB64);
      };
    }));
  };
  const pubA = await idOf(A, 'Returner');
  const pubB = await idOf(B, 'Sender');

  // A adds B, then RELOADS — simulating simply reopening the app tomorrow.
  await openAddContact(A);
  const dlg = A.locator('dialog[open] .add-form-contact');
  await dlg.locator('.modal-input').fill(pubB);
  await dlg.locator('button.btn-g').click();
  await expect(dlg).toBeHidden();
  await expect(A.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1);
  await A.reload();
  await expect(A.locator('#msg-main')).toBeVisible();

  // B sends. If boot aborted, startPolling() never ran and this never arrives.
  await openAddContact(B);
  const dlgB = B.locator('dialog[open] .add-form-contact');
  await dlgB.locator('.modal-input').fill(pubA);
  await dlgB.locator('button.btn-g').click();
  await expect(dlgB).toBeHidden();
  await B.locator('#msg-contacts .contact:not(.self-card)').first().click();
  await expect(B.locator('#msg-input-bar')).toBeVisible();
  const probe = 'sent after the other side reloaded ' + Date.now();
  await B.locator('#msg-input').fill(probe);
  await B.locator('#b-msg-send').click();

  // A must be FOREGROUNDED for this: a backgrounded page polls at POLL_SLOW_MS (15s) instead
  // of POLL_FAST_MS (3s), so under full-suite load a 15s delivery budget was marginal — the
  // same flake class fixed in lifecycle.spec.js and multidevice.spec.js. Foregrounding is also
  // the honest scenario: a user who just reopened the app is looking at it.
  await A.bringToFront();
  await expect.poll(async () => (await readMessages(A)).some((m) => (m.text || '').includes(probe)), { timeout: 15_000 }).toBe(true);

  await ctxA.close(); await ctxB.close();
});

test('identity persists across a reload (IndexedDB actually wrote)', async ({ page }) => {
  await page.goto('/');
  await page.locator('#msg-name-random').fill('Persisted Identity');
  await submitSetup(page);
  await expect(page.locator('#msg-main')).toBeVisible();

  await page.reload();
  // A returning identity skips setup entirely and goes straight to the main UI.
  await expect(page.locator('#msg-main')).toBeVisible();
  await expect(page.locator('#msg-setup')).toBeHidden();
});
