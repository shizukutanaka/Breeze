import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

test('unconfirmed files stay failed across reload and use the existing retry action', async ({ browser }) => {
  const contexts = [];
  try {
    for (const n of [224, 225]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      let bridge;
      Object.defineProperty(window, '__breezeFiles', {
        get: () => bridge,
        set: module => { bridge = { createFileTransfer(D) {
          const encrypt = D.encrypt;
          D.encrypt = async (...args) => {
            const payload = await encrypt(...args);
            if (window.holdFile) { window.fileReady = true; await new Promise(resolve => { window.releaseFile = resolve; }); }
            return payload;
          };
          return module.createFileTransfer(D);
        } }; },
      });
    });
    await createIdentity(alice, 'File Alice');
    const pub = await createIdentity(bob, 'File Bob');
    await openAddContact(alice);
    const input = alice.locator('dialog[open] .add-form-contact .modal-input');
    const link = new URL('/', alice.url()); link.searchParams.set('add', pub); link.searchParams.set('name', 'Bob');
    await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
    const row = () => alice.locator('#msg-contacts .contact:not(.self-card)');
    await row().click();
    await alice.route('**/api/sealed/send', route => route.fulfill({ json: { ack: false } }));
    await alice.locator('#msg-file').setInputFiles({ name: 'private.txt', mimeType: 'text/plain', buffer: Buffer.from('private attachment') });
    await alice.locator('.file-preview .btn-g').click();
    await expect(alice.locator('.msg-status.failed')).toBeVisible();
    const [failed] = (await readMessages(alice)).filter(m => m.fileData);
    expect(failed).toMatchObject({ failed: true, contactId: pub.slice(0, 12) });
    expect(failed.dep).not.toBe(true);
    await alice.reload(); await row().click();
    await expect(alice.locator('.msg-status.failed')).toBeVisible();
    await alice.unroute('**/api/sealed/send');
    await alice.locator('.msg-status.failed').click();
    await expect(alice.locator('.msg-status.deposited')).toBeVisible();
    const files = (await readMessages(alice)).filter(m => m.fileData);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ msgId: failed.msgId, failed: false, dep: true });
    let deposits = 0;
    alice.on('request', req => { if (req.url().endsWith('/api/sealed/send')) deposits++; });
    await alice.evaluate(() => { window.holdFile = true; });
    await alice.locator('#msg-file').setInputFiles({ name: 'cancelled.txt', mimeType: 'text/plain', buffer: Buffer.from('must never leave') });
    await alice.locator('.file-preview .btn-g').click();
    await expect.poll(() => alice.evaluate(() => !!window.fileReady)).toBe(true);
    await row().click({ button: 'right' });
    await alice.getByRole('menuitem', { name: 'Block', exact: true }).click();
    await alice.evaluate(() => window.releaseFile());
    await expect(alice.locator('.toast-error')).toBeVisible();
    expect(deposits).toBe(0);
    expect((await readMessages(alice)).filter(m => m.fileData)).toHaveLength(1);
  } finally { for (const c of contexts) await c.close(); }
});
