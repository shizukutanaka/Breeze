import { test, expect } from '@playwright/test';
import { createIdentity } from './helpers.mjs';

// Exercise the shipped search and renderer with local history, including a
// reply that quotes the search term without matching it in its own body.
test.beforeEach(async ({ page }) => {
  await createIdentity(page, 'Search');
  await page.evaluate(async () => {
    const contact = { id: 'local-history', name: 'History', pubB64: btoa('H'.repeat(32)) };
    const rows = [
      { text: '出張先は**東京都**です' },
      { text: '東京駅で集合', replyTo: { msgId: 'm0', text: '東京都' } },
      { text: '了解しました', replyTo: { msgId: 'm0', text: '東京都' } },
      { text: 'İstanbul 🚅 到着' },
    ];
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('breeze-messenger');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction('messages', 'readwrite');
        const ts = Date.now() - rows.length;
        rows.forEach((row, i) => tx.objectStore('messages').put({
          ...row, contactId: contact.id, msgId: 'm' + i, ts: ts + i, mine: false,
        }));
        tx.oncomplete = () => { request.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    await window.openConversation(contact);
  });
  await page.locator('#b-msg-search').click();
});

test('refining and shortening a search keeps the current match inside the original markup', async ({ page }) => {
  const input = page.locator('#search-chat-input');
  const count = page.locator('#search-match-count');
  const current = page.locator('#msg-messages .i-search-hl-current');
  await input.fill('東京');
  await expect(count).toHaveText('1/2');
  await expect(current).toHaveText('東京');
  await input.fill('東京都');
  await expect(count).toHaveText('1/1');
  await expect(page.locator('strong .i-search-hl-current')).toHaveText('東京都');
  await input.press('Backspace');
  await expect(count).toHaveText('1/2');
  await input.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect(page.locator('[data-msgid="m1"] .i-search-hl-current')).toHaveText('東京');
  await expect(page.locator('.msg-quote mark')).toHaveCount(0);
  await input.press('Shift+Enter');
  await expect(page.locator('strong .i-search-hl-current')).toHaveText('東京');
  await input.press('Escape');
  await expect(page.locator('#msg-messages mark')).toHaveCount(0);
  await expect(page.locator('#msg-messages strong')).toHaveText('東京都');
});

test('only matching messages are highlighted and reopening search clears old marks', async ({ page }) => {
  await page.locator('#search-chat-input').fill('東京');
  await expect(page.locator('#search-match-count')).toHaveText('1/2');
  await expect(page.locator('.msg-quote')).toHaveCount(2);
  await expect(page.locator('#msg-messages mark')).toHaveCount(2);
  await expect(page.locator('.msg-quote mark')).toHaveCount(0);
  await page.keyboard.press('Control+f');
  await expect(page.locator('#search-chat-input')).toHaveValue('');
  await expect(page.locator('#msg-messages mark')).toHaveCount(0);
});

test('Unicode lowercasing can expand a character before or within the match', async ({ page }) => {
  const input = page.locator('#search-chat-input');
  const current = page.locator('#msg-messages .i-search-hl-current');
  await input.fill('到着');
  await expect(current).toHaveText('到着');
  await input.fill('İstanbul');
  await expect(current).toHaveText('İstanbul');
  await input.fill('🚅');
  await expect(current).toHaveText('🚅');
  await input.fill('到着済み');
  await expect(page.locator('#search-match-count')).toHaveText('0');
  await expect(page.locator('#msg-messages mark')).toHaveCount(0);
  await input.fill('到着');
  await expect(current).toHaveText('到着');
});
