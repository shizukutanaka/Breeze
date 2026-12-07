import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, enableDirectConnections, readMessages } from './helpers.mjs';

async function addAndOpen(page, pub) {
  await openAddContact(page);
  const form = page.locator('dialog[open] .add-form-contact');
  await form.locator('.modal-input').fill(pub);
  await form.locator('button.btn-g').click();
  await expect(form).toBeHidden();
  await page.locator('#msg-contacts .contact:not(.self-card)').click();
}

async function send(page, text) {
  await page.locator('#msg-input').fill(text);
  await page.locator('#b-msg-send').click();
}

test('direct poll votes cannot cross conversations or impersonate another voter', async ({ browser }) => {
  test.setTimeout(120000);
  const contexts = [];
  try {
    for (const n of [201, 202]) {
      const c = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } });
      contexts.push(c);
      await c.grantPermissions(['local-network-access'], { origin: `http://127.0.0.1:${process.env.E2E_PORT || 8787}` });
      await c.addInitScript(() => {
        const Native = window.RTCPeerConnection;
        window.__channels = [];
        window.RTCPeerConnection = class extends Native {
          constructor(config) {
            super(config);
            this.addEventListener('datachannel', e => window.__channels.push(e.channel));
          }
          createDataChannel(...args) {
            const dc = super.createDataChannel(...args);
            window.__channels.push(dc);
            return dc;
          }
        };
      });
    }
    const alice = await contexts[0].newPage(), bob = await contexts[1].newPage();
    const ap = await createIdentity(alice, 'Poll Alice'), bp = await createIdentity(bob, 'Poll Bob');
    await enableDirectConnections(alice); await enableDirectConnections(bob);
    await addAndOpen(alice, bp); await addAndOpen(bob, ap);
    await expect.poll(() => alice.evaluate(() => window.__channels.some(c => c.readyState === 'open')), { timeout: 45000 }).toBe(true);
    await bob.locator('#msg-input').fill('/poll Bound question? | Yes | No');
    await bob.locator('#msg-input').press('Enter');
    await expect(bob.locator('.poll-card')).toBeVisible();
    const own = (await readMessages(bob)).find(m => m.isPoll);
    const pollId = JSON.parse(own.text).pollId;
    const foreign = { ...own, msgId: '000-foreign-poll', contactId: 'other-peer', text: own.text, enc: undefined };
    await bob.evaluate(record => new Promise((resolve, reject) => {
      const req = indexedDB.open('breeze-messenger');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result, tx = db.transaction('messages', 'readwrite');
        tx.objectStore('messages').put(record);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    }), foreign);
    await alice.evaluate(pollId => window.__channels.find(c => c.readyState === 'open').send(JSON.stringify({ type: 'poll_vote', pollId, optionIndex: 1, userId: 'forged-voter' })), pollId);
    await expect(bob.locator('.poll-opt').nth(1)).toContainText('100%');
    const records = await readMessages(bob);
    expect(JSON.parse(records.find(m => m.msgId === own.msgId).text).options[1].votes).toEqual([ap.slice(0, 12)]);
    expect(JSON.parse(records.find(m => m.msgId === foreign.msgId).text).options[1].votes).toEqual([]);
    await bob.reload();
    await bob.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect(bob.locator('.poll-opt').nth(1)).toContainText('100%');
  } finally { for (const c of contexts) await c.close(); }
});

test('forward ids survive receipts, reload, edits and deletes; unconfirmed forwards never claim success', async ({ browser }) => {
  test.setTimeout(120000);
  const ac = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.203' } });
  const bc = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.204' } });
  try {
    const alice = await ac.newPage(), bob = await bc.newPage();
    const ap = await createIdentity(alice, 'Forward Alice'), bp = await createIdentity(bob, 'Forward Bob');
    await addAndOpen(alice, bp); await addAndOpen(bob, ap);
    const text = 'forward identity ' + Date.now();
    await send(alice, text);
    await expect(bob.locator('#msg-messages')).toContainText(text);
    async function forward() {
      await alice.locator('.msg.me').filter({ hasText: text }).first().click({ button: 'right' });
      await alice.getByRole('menuitem', { name: 'Forward', exact: true }).click();
      await alice.locator('#fwd-list input[type=checkbox]').check();
      await alice.locator('#fwd-send').click();
    }
    await forward();
    await expect(alice.locator('.toast-success').filter({ hasText: 'Forwarded to 1 contact' })).toBeVisible();
    const forwarded = (await readMessages(alice)).find(m => m.forwarded);
    expect(forwarded.msgId).toBe(ap.slice(0, 12) + ':' + forwarded.ts);
    await expect.poll(async () => (await readMessages(bob)).some(m => m.msgId === forwarded.msgId)).toBe(true);
    await bob.locator('#b-msg-settings').click();
    await bob.locator('input[data-setting="rr-delay"]').uncheck();
    await bob.locator('#b-settings-back').click();
    await bob.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect.poll(async () => (await readMessages(alice)).find(m => m.msgId === forwarded.msgId)?.readAt || 0, { timeout: 15000 }).toBeGreaterThan(0);
    for (const page of [alice, bob]) {
      await page.reload();
      await page.locator('#msg-contacts .contact:not(.self-card)').click();
    }
    const bubble = alice.locator('.msg.me').filter({ has: alice.locator('.msg-fwd') });
    await bubble.click({ button: 'right' });
    await alice.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    const prompt = alice.locator('dialog[open]');
    const edited = text + ' edited';
    await prompt.locator('.modal-input').fill(edited);
    await prompt.locator('[value=ok]').click();
    await expect.poll(async () => (await readMessages(bob)).find(m => m.msgId === forwarded.msgId)?.text).toBe(edited);
    const editedBubble = alice.locator(`.msg.me[data-msgid="${forwarded.msgId}"]`);
    await editedBubble.click({ button: 'right' });
    await alice.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await alice.locator('dialog[open] [value=ok]').click();
    await expect.poll(async () => (await readMessages(bob)).find(m => m.msgId === forwarded.msgId)?.deleted).toBe(true);
    expect((await readMessages(bob)).filter(m => m.text === text)).toHaveLength(1);
    await alice.route('**/api/sealed/send', route => route.fulfill({ json: { ack: false } }));
    await forward();
    await expect(alice.locator('.toast-error').filter({ hasText: 'Forward failed' })).toBeVisible();
    await expect(alice.locator('.toast-success').filter({ hasText: 'Forwarded to 1 contact' })).toHaveCount(0);
  } finally { await ac.close(); await bc.close(); }
});
