// "Quiet messenger" E2E — the features whose whole purpose is that the app demands LESS.
//
// Each one fails silently if it regresses: a no-reply-needed message that still bumps the
// unread badge, a read receipt that fires instantly anyway, or a focus mode that doesn't
// actually suppress. None of those throw — they just quietly restore the pressure the
// features exist to remove. So they are asserted in a real browser, end to end.
import { test, expect } from '@playwright/test';
import { createIdentity, readMessages, openAddContact } from './helpers.mjs';

const ip = (n) => ({ extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } });


// Adding a contact opens the chat. Return to the full-screen list before
// receiving anything whose unread count we want to check.
async function addOnPhone(page, pubB64) {
  await page.setViewportSize({ width: 375, height: 812 });
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB64);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#msg-input-bar')).toBeVisible();
  await expect(page.locator('#msg-sidebar')).toBeHidden();
}

async function returnToList(page) {
  await page.locator('#b-msg-back').click();
  await expect(page.locator('#msg-sidebar')).toBeVisible();
  await expect(page.locator('#msg-contacts .contact:not(.self-card)').first()).toBeVisible();
}

async function addAndOpen(page, pubB64) {
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB64);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  const contact = page.locator('#msg-contacts .contact:not(.self-card)').first();
  await expect(contact).toBeVisible();
  await contact.click();
  await expect(page.locator('#msg-input-bar')).toBeVisible();
}

const runCommand = async (page, cmd) => {
  await page.locator('#msg-input').fill(cmd);
  await page.locator('#msg-input').press('Enter');
};

test('a "no reply needed" message arrives in full but raises no unread badge', async ({ browser }) => {
  const ctxA = await browser.newContext(ip(120));
  const ctxB = await browser.newContext(ip(121));
  const A = await ctxA.newPage(), B = await ctxB.newPage();
  const pubA = await createIdentity(A, 'Sender');
  const pubB = await createIdentity(B, 'Receiver');
  await addAndOpen(A, pubB);
  await addOnPhone(B, pubA);
  await returnToList(B);

  // Baseline: an ordinary message DOES raise the badge, or the test proves nothing.
  const normal = 'ordinary message ' + Date.now();
  await A.locator('#msg-input').fill(normal);
  await A.locator('#b-msg-send').click();
  await expect(B.locator('#msg-contacts .bdg-row')).toBeVisible({ timeout: 20_000 });
  const baseline = parseInt((await B.locator('#msg-contacts .bdg-row').first().textContent()) || '0', 10);
  expect(baseline).toBeGreaterThan(0);

  // Now the same thing marked "no reply needed": delivered, but the badge must not move.
  const quiet = 'no reply needed here ' + Date.now();
  // Phase 1B moved the toggle into the composer's "+" panel; open it first.
  await A.locator('#b-msg-more').click();
  await A.locator('#b-msg-nrn').click();
  await expect(A.locator('#b-msg-nrn')).toHaveClass(/nrn-on/);
  await A.locator('#msg-input').fill(quiet);
  await A.locator('#b-msg-send').click();

  // It really arrives (stored on B) ...
  await expect.poll(async () => (await readMessages(B)).some((m) => (m.text || '').includes(quiet)), { timeout: 20_000 }).toBe(true);

  // ... and the unread count did not grow.
  const after = parseInt((await B.locator('#msg-contacts .bdg-row').first().textContent()) || '0', 10);
  expect(after).toBe(baseline);
  await B.locator('#msg-contacts .contact:not(.self-card)').first().click();
  await expect(B.locator('.unread-sep + .msg')).toContainText(normal);
  await expect(B.locator('.msg').filter({ hasText: quiet }).locator('.msg-nrn')).toBeVisible();

  // The toggle is one-shot: it resets after sending so it can never silently mute a thread.
  await expect(A.locator('#b-msg-nrn')).not.toHaveClass(/nrn-on/);

  await ctxA.close(); await ctxB.close();
});

test('the settings panel holds the read receipt instead of firing it the instant you open the chat', async ({ browser }) => {
  const ctxA = await browser.newContext(ip(122));
  const ctxB = await browser.newContext(ip(123));
  const A = await ctxA.newPage(), B = await ctxB.newPage();
  const pubA = await createIdentity(A, 'Reader');
  const pubB = await createIdentity(B, 'Watcher');
  await addAndOpen(A, pubB);
  await addAndOpen(B, pubA);

  // The delay is ON by default since D01 (instant receipts leak presence timing to every
  // sender) at the settings panel's own value, so nothing has to be switched on — and
  // ticking an already-ticked box saves nothing, so there is no stored value to read.
  // Assert the default where a user sees it: the settings panel, not a command only a
  // power user would guess.
  await runCommand(A, '/settings');
  await expect(A.locator('input[data-setting="rr-delay"]')).toBeChecked();
  await A.locator('#b-settings-back').click();
  await expect(A.locator('#settings-view')).toBeHidden();

  // Watch the wire: opening the conversation must not produce a 'read' signal right away.
  const reads = [];
  A.on('request', (r) => { if (r.url().includes('/api/signal') && (r.postData() || '').includes('"read"')) reads.push(Date.now()); });
  await A.locator('#msg-contacts .contact:not(.self-card)').first().click();
  await expect(A.locator('#msg-input-bar')).toBeVisible();
  await expect.poll(() => reads.length, { timeout: 4000 }).toBe(0);

  await ctxA.close(); await ctxB.close();
});

test('focus mode suppresses the alert but keeps the unread count honest', async ({ browser }) => {
  const ctxA = await browser.newContext(ip(124));
  const ctxB = await browser.newContext(ip(125));
  const A = await ctxA.newPage(), B = await ctxB.newPage();
  const pubA = await createIdentity(A, 'Busy');
  const pubB = await createIdentity(B, 'Caller');
  await addOnPhone(A, pubB);
  await addAndOpen(B, pubA);

  await runCommand(A, '/focus 60 all');
  await expect(A.locator('#focus-bar')).toBeVisible({ timeout: 10_000 });
  await expect(A.locator('#focus-bar')).toContainText(/60|59/);
  await returnToList(A);

  const notified = await A.evaluate(() => { window.__notifs = 0; const N = window.Notification; if (N) { window.Notification = function (...a) { window.__notifs++; return new N(...a); }; window.Notification.permission = N.permission; } return true; });
  expect(notified).toBe(true);

  const msg = 'while you were focused ' + Date.now();
  await B.locator('#msg-input').fill(msg);
  await B.locator('#b-msg-send').click();

  // Unread still accrues — focus hides the interruption, never the information.
  await expect(A.locator('#msg-contacts .bdg-row')).toBeVisible({ timeout: 20_000 });
  expect(await A.evaluate(() => window.__notifs)).toBe(0);

  // Tapping the banner ends focus.
  await A.locator('#msg-contacts .contact:not(.self-card)').first().click();
  await expect(A.locator('.unread-sep + .msg')).toContainText(msg);
  await A.locator('#focus-bar').click();
  await expect(A.locator('#focus-bar')).toBeHidden({ timeout: 5000 });

  await ctxA.close(); await ctxB.close();
});
