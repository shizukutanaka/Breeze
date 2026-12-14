import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { buildBreezeContactCard } from '../../src/app/contact-card.js';
import { importTranscript } from '../../src/app/transcript-exchange.js';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

async function choose(page, trigger, name, contents) {
  const chooser = page.waitForEvent('filechooser');
  await trigger();
  const input = await chooser;
  await input.setFiles({ name, mimeType: name.endsWith('.json') ? 'application/json' : 'message/rfc822', buffer: Buffer.from(contents) });
}

test('chat menu exports a linked contact and opened local history, then reads it without merging or sending', async ({ page }) => {
  const me = await createIdentity(page, 'Local');
  // The slash-command input is only available inside a conversation.
  await openAddContact(page);
  const add = page.locator('dialog[open] .add-form-contact');
  await add.locator('.modal-input').fill(Buffer.alloc(32, 17).toString('base64'));
  await add.locator('button.btn-g').click();
  await page.locator('#msg-contacts .contact:not(.self-card)').click();
  const pub = Buffer.alloc(32, 42).toString('base64');
  const card = await buildBreezeContactCard({ name: 'Kaname', identityPub: pub });
  card.kaname = { email: 'friend@example.org', identity_pub: pub, safety_number: '12345 67890' };
  await choose(page, async () => {
    await page.locator('#msg-input').fill('/card import');
    await page.locator('#msg-input').press('Enter');
  }, 'friend.contact.json', JSON.stringify(card));
  await expect(page.locator('.toast-container')).toContainText('Contact card imported');
  await page.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Kaname' }).click();
  const body = '<img src="https://example.org/tracker"> & こんにちは\nsecond line';
  await page.evaluate(({ body, pub }) => new Promise((resolve, reject) => {
    const db = indexedDB.open('breeze-messenger');
    db.onsuccess = () => {
      const tx = db.result.transaction('messages', 'readwrite');
      tx.objectStore('messages').put({ msgId: 'test-eml', contactId: pub.slice(0, 12), text: body, ts: Date.now(), mine: false });
      tx.oncomplete = () => { db.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    db.onerror = () => reject(db.error);
  }), { body, pub });
  await page.locator('#b-msg-menu').click();
  await page.getByRole('menuitem', { name: 'Export .eml' }).click();
  const confirm = page.locator('dialog[open]');
  await expect(confirm).toContainText('unencrypted');
  const downloading = page.waitForEvent('download');
  await confirm.locator('[value="ok"]').click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.eml$/);
  const contents = readFileSync(await download.path());
  const chat = await importTranscript(new Blob([contents]));
  expect(chat.participants).toEqual([
    { name: 'Local', breeze_identity_pub: me },
    { name: 'Kaname', breeze_identity_pub: pub, email: 'friend@example.org' },
  ]);
  expect(chat.messages).toMatchObject([{ from: 1, text: body }]);
  await page.locator('#b-msg-menu').click();
  await choose(page, () => page.getByRole('menuitem', { name: 'Open .eml' }).click(), 'chat.eml', contents);
  const reader = page.locator('dialog.transcript-reader');
  await expect(reader.locator('.modal-title')).toHaveText('Kaname');
  await expect(reader.locator('.msg-sender')).toHaveText('Kaname');
  expect(await reader.locator('article .i-transcript-body').textContent()).toBe(body);
  await expect(reader.locator('img, a')).toHaveCount(0);
  await reader.locator('[value="cancel"]').click();
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['From: Alice\nSubject: Dropped\n\nKeep local'], 'letter.EML'));
    document.querySelector('#msg-messages').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
  });
  await expect(reader.locator('.modal-title')).toHaveText('Dropped');
  await expect(reader.locator('article')).toContainText('Keep local');
  await reader.locator('[value="cancel"]').click();
  expect((await readMessages(page)).map(m => m.text)).toEqual([body]);
});

test.describe('Japanese mobile, no conversation selected', () => {
  test.use({ locale: 'ja-JP', viewport: { width: 375, height: 780 } });
  test('opens ordinary mail from migration settings and explains a mismatched version without falling back', async ({ page }) => {
    await createIdentity(page, '利用者');
    await page.locator('#b-msg-settings').click();
    const open = async contents => {
      await page.locator('[data-action="migrate-apps"]:visible').click();
      await choose(page, () => page.getByRole('button', { name: '.eml を開く' }).click(), 'test.eml', contents);
    };
    await open('From: Hanako <hanako@example.org>\r\nSubject: 予定\r\n\r\n明日');
    const reader = page.locator('dialog.transcript-reader');
    await expect(reader.locator('.modal-title')).toHaveText('予定');
    await expect(reader.locator('.msg-sender')).toHaveText('Hanako');
    await expect(reader.locator('article')).toContainText('明日');
    await reader.locator('[value="cancel"]').click();
    await open('From: A\nContent-Type: multipart/mixed; boundary=m\n\n--m\nContent-Type: text/plain\n\nignore\n--m\nContent-Type: application/json\n\n{"format":"mi-chat-transcript","version":2}\n--m--');
    await expect(page.locator('.toast-container')).toContainText('バージョンは 1');
    await expect(reader).toHaveCount(0);
    expect(await readMessages(page)).toEqual([]);
  });
});
