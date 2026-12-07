import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

test('attachment previews retain their original recipient across chat navigation', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = [];
  try {
    for (const n of [231, 232, 233]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Attachment Alice');
    const bobPub = await createIdentity(bob, 'Attachment Bob');
    const carolPub = await createIdentity(carol, 'Attachment Carol');
    for (const [pub, name] of [[bobPub, 'Bob'], [carolPub, 'Carol']]) {
      await openAddContact(alice);
      const input = alice.locator('dialog[open] .add-form-contact .modal-input');
      const link = new URL('/', alice.url()); link.searchParams.set('add', pub); link.searchParams.set('name', name);
      await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
    }
    const row = name => alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: name });
    await row('Bob').click();
    await alice.locator('#msg-file').setInputFiles({ name: 'bob-private.txt', mimeType: 'text/plain', buffer: Buffer.from('only for Bob') });
    await expect(alice.locator('.file-preview')).toBeVisible();
    await row('Carol').click();
    await expect(alice.locator('.file-preview')).toHaveCount(0);
    await expect(alice.locator('#msg-file')).toHaveValue('');
    expect((await readMessages(alice)).filter(m => m.fileData)).toEqual([]);

    await row('Bob').click();
    await alice.evaluate(() => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII='), c => c.charCodeAt(0));
      const data = new DataTransfer(); data.items.add(new File([bytes], 'private.png', { type: 'image/png' }));
      document.querySelector('#msg-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(alice.locator('[data-act="confirm-send"]')).toBeVisible();
    // Notification/account navigation can change the chat while a confirmation is open.
    await row('Carol').dispatchEvent('click');
    await expect(alice.locator('#msg-conv-name')).toContainText('Carol');
    await alice.locator('[data-act="confirm-send"]').click();
    await expect(alice.locator('.toast-error')).toBeVisible();
    expect((await readMessages(alice)).filter(m => m.fileData)).toEqual([]);
    expect((await readMessages(carol)).filter(m => m.fileData)).toEqual([]);

    await row('Bob').click();
    await alice.locator('#msg-file').setInputFiles({ name: 'bob-private.txt', mimeType: 'text/plain', buffer: Buffer.from('only for Bob') });
    await alice.locator('.file-preview .btn-g').click();
    await expect(alice.locator('.msg-status.deposited')).toBeVisible();
    expect((await readMessages(alice)).filter(m => m.fileData)).toEqual([
      expect.objectContaining({ contactId: bobPub.slice(0, 12), dep: true }),
    ]);
    await alice.reload(); await row('Bob').click();
    expect((await readMessages(alice)).filter(m => m.fileData)).toHaveLength(1);
    expect((await readMessages(carol)).filter(m => m.fileData)).toEqual([]);
  } finally { for (const context of contexts) await context.close(); }
});
