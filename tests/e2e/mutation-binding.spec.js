import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

async function addAndOpen(page, pub) {
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pub);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await page.locator('#msg-contacts .contact:not(.self-card)').click();
}

async function send(page, text) {
  await page.locator('#msg-input').fill(text);
  await page.locator('#b-msg-send').click();
}

async function edit(page, oldText, text) {
  await page.locator('#msg-messages .msg', { hasText: oldText }).click({ button: 'right' });
  await page.locator('.ctx-menu div', { hasText: /^Edit$|^編集$/ }).click();
  const dialog = page.locator('dialog[aria-labelledby]');
  await dialog.locator('.modal-input').fill(text);
  await dialog.locator('[value="ok"]').click();
}

test('an authenticated contact cannot edit our bubble or another conversation through the relay', async ({ browser }) => {
  test.setTimeout(90_000);
  const ac = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.231' } });
  const bc = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.232' } });
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'Alice original');
    await expect(b.locator('#msg-messages')).toContainText('Alice original', { timeout: 15_000 });
    await send(b, 'Bob original');
    await expect(a.locator('#msg-messages')).toContainText('Bob original', { timeout: 15_000 });
    const own = (await readMessages(b)).find(m => m.mine && m.text === 'Bob original');
    const foreignId = ap.slice(0, 12) + ':1234';
    await b.evaluate(({ id }) => new Promise((resolve, reject) => {
      const r = indexedDB.open('breeze-messenger');
      r.onsuccess = () => {
        const db = r.result, tx = db.transaction('messages', 'readwrite');
        tx.objectStore('messages').put({ msgId: id, contactId: 'another-contact', mine: false, ts: 1234, text: 'Foreign original' });
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
      r.onerror = () => reject(r.error);
    }), { id: foreignId });
    // Corrupt only the sender's mutation target, before the real session encrypts it.
    await a.evaluate(() => {
      const stringify = JSON.stringify;
      JSON.stringify = function(value, ...args) {
        if (window.__mutationTarget && value?.type === 'edit' && value.msgId) {
          value = { ...value, msgId: window.__mutationTarget };
        }
        return stringify.call(this, value, ...args);
      };
    });
    let previous = 'Alice original';
    for (const [id, text] of [[own.msgId, 'forged own'], [foreignId, 'forged foreign']]) {
      await a.evaluate(target => { window.__mutationTarget = target; }, id);
      const deposited = a.waitForResponse(r => r.url().endsWith('/api/sealed/send') && r.request().method() === 'POST');
      await edit(a, previous, text);
      expect((await deposited).ok()).toBe(true);
      await a.evaluate(() => { window.__mutationTarget = null; });
      const marker = text + ' authorized';
      await edit(a, text, marker);
      await expect(b.locator('#msg-messages')).toContainText(marker, { timeout: 20_000 });
      await expect(b.locator('#msg-messages .msg.me')).toContainText('Bob original');
      const records = await readMessages(b);
      expect(records.find(m => m.msgId === own.msgId).text).toBe('Bob original');
      expect(records.find(m => m.msgId === foreignId).text).toBe('Foreign original');
      previous = marker;
    }
    await b.reload();
    await b.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect(b.locator('#msg-messages')).toContainText(previous);
    await expect(b.locator('#msg-messages .msg.me')).toContainText('Bob original');
    expect((await readMessages(b)).find(m => m.msgId === foreignId).text).toBe('Foreign original');
  } finally { await ac.close(); await bc.close(); }
});
