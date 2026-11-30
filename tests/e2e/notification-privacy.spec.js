import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact } from './helpers.mjs';

test('notification setting persists and direct notifications respect all modes', async ({ browser }) => {
  test.setTimeout(120_000);
  const a = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.211' } });
  const b = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.212' } });
  await b.addInitScript(() => {
    window.__notices = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) { window.__notices.push({ title, options }); }
      close() {}
    };
  });
  try {
    const A = await a.newPage(), B = await b.newPage();
    const alice = await createIdentity(A, 'Private Sender');
    const bob = await createIdentity(B, 'Private Recipient');
    for (const [page, peer] of [[A, bob], [B, alice]]) {
      await openAddContact(page);
      const form = page.locator('dialog[open] .add-form-contact');
      await form.locator('.modal-input').fill(peer);
      await form.locator('button.btn-g').click();
      await expect(form).toBeHidden();
      await expect(page.locator('#msg-contacts .contact:not(.self-card)').first()).toBeVisible();
    }
    await A.locator('#msg-contacts .contact:not(.self-card)').first().click();
    await B.locator('#b-msg-settings').click();
    const select = B.locator('select[data-setting="notification-privacy"]');
    await expect(select).toHaveValue('generic');
    await select.scrollIntoViewIfNeeded();
    await B.screenshot({ path: '/Users/devin/notif-privacy-settings.png' });
    await B.locator('#b-settings-back').click();
    for (const [index, mode] of ['generic', 'name', 'preview'].entries()) {
      if (index) {
        await B.locator('#b-msg-settings').click();
        await select.selectOption(mode);
        await B.locator('#b-settings-back').click();
      }
      await A.locator('#msg-input').fill(`Secret notification ${mode}`);
      await A.locator('#b-msg-send').click();
      await expect.poll(() => B.evaluate(() => window.__notices.length)).toBe(index + 1);
      const notice = await B.evaluate(() => window.__notices.at(-1));
      expect(notice.title).toBe(mode === 'generic' ? 'Breeze' : 'Private Sender');
      expect(notice.options.body).toBe(mode === 'preview' ? '(3) Secret notification preview' : 'New message');
      expect(await B.title()).not.toMatch(/Private Sender|Private Recipient/);
    }
    await B.reload();
    await B.locator('#b-msg-settings').click();
    await expect(select).toHaveValue('preview');
    expect(await B.evaluate(() => localStorage.getItem('brz-notification-privacy'))).toBe('preview');
  } finally { await a.close(); await b.close(); }
});
