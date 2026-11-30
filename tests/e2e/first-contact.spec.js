// First contact, in two real browsers. Regression for the add-contact profile greeting:
// it used to be the first ratchet message to a new contact, spending the one-shot X3DH
// header on a control payload the peer dropped or collided with — after which NO chat
// message between the two ever decrypted (status stayed "deposited", nothing was shown).
import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact } from './helpers.mjs';

// Add through the real add-contact dialog.
async function addContact(page, pubB64) {
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  await input.fill(pubB64);
  await input.press('Enter');
  const contact = page.locator('#msg-contacts .contact:not(.self-card)');
  await expect(contact).toBeVisible();
  await contact.click();
}

async function pair(browser, ipA, ipB) {
  const aliceCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': ipA } });
  const bobCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': ipB } });
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();
  const alicePub = await createIdentity(alice, 'Alice');
  const bobPub = await createIdentity(bob, 'Bob');
  return { aliceCtx, bobCtx, alice, bob, alicePub, bobPub };
}

async function say(page, text) {
  await page.locator('#msg-input').fill(text);
  await page.locator('#b-msg-send').click();
}

test('both sides add each other: the first message and the reply are delivered', async ({ browser }) => {
  test.setTimeout(60_000);
  const { aliceCtx, bobCtx, alice, bob, alicePub, bobPub } = await pair(browser, '203.0.113.61', '203.0.113.62');
  await addContact(alice, bobPub);
  await addContact(bob, alicePub);

  await say(alice, 'first message from Alice');
  await bob.bringToFront();
  await expect(bob.locator('#msg-messages')).toContainText('first message from Alice', { timeout: 20_000 });
  await say(bob, 'reply from Bob');
  await alice.bringToFront();
  await expect(alice.locator('#msg-messages')).toContainText('reply from Bob', { timeout: 20_000 });

  await aliceCtx.close(); await bobCtx.close();
});

test('only the sender added the recipient: acceptance releases the first message', async ({ browser }) => {
  test.setTimeout(60_000);
  const { aliceCtx, bobCtx, alice, bob, bobPub } = await pair(browser, '203.0.113.63', '203.0.113.64');
  await addContact(alice, bobPub);

  await say(alice, 'hello stranger');
  await bob.bringToFront();
  await expect(bob.locator('#b-msg-requests')).toHaveText('Requests (1)', { timeout: 20_000 });
  await expect(bob.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(0);
  await bob.locator('#b-msg-requests').click();
  await bob.locator('[data-request-action="accept"]').click();
  await expect(bob.locator('dialog[open]')).toContainText('No message requests');
  await bob.locator('dialog[open] [value="cancel"]').click();
  const incoming = bob.locator('#msg-contacts .contact:not(.self-card)');
  await expect(incoming).toBeVisible({ timeout: 20_000 });
  await incoming.click();
  await expect(bob.locator('#msg-messages')).toContainText('hello stranger', { timeout: 20_000 });
  await say(bob, 'who is this?');
  await alice.bringToFront();
  await expect(alice.locator('#msg-messages')).toContainText('who is this?', { timeout: 20_000 });

  await aliceCtx.close(); await bobCtx.close();
});
