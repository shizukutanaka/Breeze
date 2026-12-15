import { test, expect } from '@playwright/test';
import { createIdentity } from './helpers.mjs';

const bob = { id: 'bob-history', name: 'Bob', pubB64: Buffer.alloc(32, 17).toString('base64') };
const carol = { id: 'carol-history', name: 'Carol', pubB64: Buffer.alloc(32, 23).toString('base64') };

test.beforeEach(async ({ page }) => {
  await createIdentity(page, 'Alice');
  await page.evaluate(([bob, carol]) => new Promise((resolve, reject) => {
    const db = indexedDB.open('breeze-messenger');
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction(['contacts', 'messages'], 'readwrite');
      for (const c of [bob, carol]) tx.objectStore('contacts').put(c);
      const messages = tx.objectStore('messages');
      const ts = Date.now() - 1000;
      for (let i = 0; i < 51; i++) {
        messages.put({ contactId: bob.id, msgId: 'bob-' + i, ts: ts + i, mine: false,
          text: i === 0 ? 'earliest message' : 'Bob message ' + i, pinned: i === 50 });
      }
      messages.put({ contactId: carol.id, msgId: 'carol-0', ts, mine: false, text: 'Carol message' });
      tx.oncomplete = () => { db.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), [bob, carol]);
});

// Delay just the delivery of the next completed history read. Other requests
// (including the second conversation's real IndexedDB reads) run normally.
async function delayHistory(page) {
  await page.evaluate(() => {
    const method = IDBIndex.prototype.getAllRecords ? 'getAllRecords' : 'getAll';
    const original = IDBIndex.prototype[method];
    IDBIndex.prototype[method] = function (...args) {
      const request = original.apply(this, args);
      if (this.name !== 'contact_ts') return request;
      IDBIndex.prototype[method] = original;
      request.addEventListener('success', event => {
        event.stopImmediatePropagation();
        window.resumeHistory = () => request.onsuccess(event);
      }, { once: true });
      return request;
    };
  });
}

test('a late first page cannot replace the newly opened conversation', async ({ page }) => {
  await delayHistory(page);
  await page.evaluate(contact => { window.firstOpen = window.openConversation(contact); }, bob);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await page.evaluate(() => { window.resumeHistory(); return window.firstOpen; });
  await expect(page.locator('#msg-conv-name')).toContainText('Carol');
  await expect(page.locator('#msg-messages .msg')).toHaveCount(1);
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await expect(page.locator('#pin-banner')).toBeHidden();
});

test('an older search result cannot be prepended to a different chat', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), bob);
  await expect(page.locator('#msg-messages')).not.toContainText('earliest message');
  await delayHistory(page);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('earliest');
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.locator('#msg-contacts .contact').filter({ hasText: 'Carol' }).click();
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await page.evaluate(() => window.resumeHistory());
  await expect(page.locator('#msg-messages .msg')).toHaveCount(1);
  await expect(page.locator('#search-bar')).toBeHidden();
  await expect(page.locator('#search-chat-input')).toHaveValue('');
  await expect(page.locator('#search-match-count')).toBeEmpty();
  await page.evaluate(contact => window.openConversation(contact), bob);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('earliest');
  await expect(page.locator('#search-match-count')).toHaveText('1/1');
  await expect(page.locator('#msg-messages .i-search-hl-current')).toHaveText('earliest');
});

test('switching back mid-load keeps the outgoing draft with its authoring chat', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.locator('#msg-input').fill('For Carol');
  await delayHistory(page);
  await page.evaluate(contact => { window.firstOpen = window.openConversation(contact); }, bob);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.locator('#msg-input').fill('Revised for Carol');
  await page.evaluate(() => { window.resumeHistory(); return window.firstOpen; });
  await expect(page.locator('#msg-input')).toHaveValue('Revised for Carol');
  await page.evaluate(contact => window.openConversation(contact), bob);
  await expect(page.locator('#msg-input')).toHaveValue('');
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(page.locator('#msg-input')).toHaveValue('Revised for Carol');
});

test('a previous visit cannot prepend a duplicate page after returning to the same contact', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), bob);
  await delayHistory(page);
  await page.evaluate(id => { window.previousPage = window._ensureMsgRendered(id, 'bob-0'); }, bob.id);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.evaluate(contact => window.openConversation(contact), bob);
  await page.evaluate(id => window._ensureMsgRendered(id, 'bob-0'), bob.id);
  const first = page.locator('#msg-messages [data-msgid="bob-0"]');
  await expect(first).toHaveCount(1);
  await page.evaluate(async () => { window.resumeHistory(); await window.previousPage; });
  await expect(first).toHaveCount(1);
  await expect(page.locator('#msg-messages .msg')).toHaveCount(51);
});
