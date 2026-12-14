import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

test('unconfirmed group files remain failed across reload and retry the same record', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = [];
  try {
    for (const n of [234, 235]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Group File Alice');
    await openAddContact(alice, 'group');
    await alice.locator('dialog[open] .add-form-group .modal-input').fill('Honest Files');
    await alice.locator('dialog[open] .add-form-group button.btn-g').click();
    await alice.locator('dialog[aria-labelledby] [value="ok"]').click();
    const link = await alice.locator('.i-mono-box').textContent();
    await bob.goto(link); await createIdentity(bob, 'Group File Bob', { navigate: false });
    const row = () => alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Honest Files' });
    await row().click();
    await expect.poll(() => alice.evaluate(() => window._getActiveContact()?.members?.length), { timeout: 20_000 }).toBe(2);
    await alice.locator('#msg-input').fill('group file bootstrap'); await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText('group file bootstrap', { timeout: 20_000 });
    await alice.route('**/api/sealed/send', route => route.fulfill({ json: { ack: false } }));
    await alice.locator('#msg-file').setInputFiles({ name: 'group-private.txt', mimeType: 'text/plain', buffer: Buffer.from('durable group file') });
    await alice.locator('.file-preview .btn-g').click();
    await expect(alice.locator('.toast-error')).toBeVisible();
    const failed = (await readMessages(alice)).find(m => m.fileData);
    expect(failed).toMatchObject({ failed: true }); expect(failed.dep).not.toBe(true);
    await alice.reload(); await row().click();
    await expect(alice.locator('.msg-status.failed')).toBeVisible();
    await alice.unroute('**/api/sealed/send');
    // Reload clears the key distribution cache, so this message advances Bob
    // past the key that encrypted the failed attachment.
    const newer = 'Still waiting for the attachment';
    await alice.locator('#msg-input').fill(newer);
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText(newer, { timeout: 20_000 });
    expect((await readMessages(bob)).filter(m => m.fileData)).toHaveLength(0);
    await alice.locator('.msg-status.failed').click();
    await expect(alice.locator('.msg-status.deposited, .msg-status.delivered, .msg-status.read').last()).toBeVisible();
    await expect.poll(async () => (await readMessages(alice)).find(m => m.msgId === failed.msgId)?.failed).toBe(false);
    expect((await readMessages(alice)).filter(m => m.fileData)).toEqual([expect.objectContaining({ msgId: failed.msgId, fileData: failed.fileData, ts: failed.ts })]);
    await expect.poll(async () => (await readMessages(bob)).filter(m => m.fileData), { timeout: 20_000 }).toEqual([
      expect.objectContaining({ msgId: failed.msgId, fileData: failed.fileData, ts: failed.ts }),
    ]);
    await alice.reload();
    await expect(row()).toContainText(newer);
  } finally { for (const c of contexts) await c.close(); }
});

test('sticker capability discovery cannot retarget its fallback after a chat switch', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = [];
  try {
    for (const n of [236, 237, 238]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      let bridge;
      Object.defineProperty(window, '__breezeStickersUI', { get: () => bridge, set: module => {
        bridge = { createStickersUI(D) {
          D.fetchMemberCapsBatch = async () => {
            if (window.holdStickerCaps) { window.stickerCapsReady = true; await new Promise(resolve => { window.releaseStickerCaps = resolve; }); }
            return {};
          };
          return module.createStickersUI(D);
        } };
      } });
    });
    await createIdentity(alice, 'Sticker Alice');
    const bobPub = await createIdentity(bob, 'Sticker Bob'), carolPub = await createIdentity(carol, 'Sticker Carol');
    for (const [pub, name] of [[bobPub, 'Bob'], [carolPub, 'Carol']]) {
      await openAddContact(alice);
      const input = alice.locator('dialog[open] .add-form-contact .modal-input');
      const link = new URL('/', alice.url()); link.searchParams.set('add', pub); link.searchParams.set('name', name);
      await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
    }
    const row = name => alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: name });
    await row('Bob').click(); await alice.evaluate(() => { window.holdStickerCaps = true; });
    await alice.locator('#b-msg-more').click(); await alice.locator('#b-msg-sticker').click(); await alice.locator('.sticker-cell').first().click();
    await expect.poll(() => alice.evaluate(() => !!window.stickerCapsReady)).toBe(true);
    await row('Carol').click(); await alice.locator('#msg-input').fill('Carol draft stays private');
    await alice.evaluate(() => { window.holdStickerCaps = false; window.releaseStickerCaps(); });
    await expect(alice.locator('.toast-error')).toBeVisible();
    expect((await readMessages(alice)).filter(m => m.mine)).toEqual([]);
    await expect(alice.locator('#msg-input')).toHaveValue('Carol draft stays private');
    await row('Bob').click(); await alice.locator('#b-msg-more').click(); await alice.locator('#b-msg-sticker').click();
    const glyph = await alice.locator('.sticker-cell').first().innerText(); await alice.locator('.sticker-cell').first().click();
    await expect.poll(async () => (await readMessages(alice)).filter(m => m.mine).length).toBe(1);
    expect((await readMessages(alice)).find(m => m.mine)).toMatchObject({ contactId: bobPub.slice(0, 12), text: glyph });
    expect((await readMessages(carol)).filter(m => !m.mine)).toEqual([]);
  } finally { for (const c of contexts) await c.close(); }
});
