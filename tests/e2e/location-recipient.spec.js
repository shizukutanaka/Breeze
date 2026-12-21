import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

async function add(page, pub, name) {
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  const link = new URL('/', page.url());
  link.searchParams.set('add', pub); link.searchParams.set('name', name);
  await input.fill(link.href); await input.press('Enter');
  await expect(input).toBeHidden();
}

const row = (page, name) => page.locator('#msg-contacts .contact:not(.self-card)').filter({ has: page.locator('.name', { hasText: name }) });

test('delayed GPS cannot share coordinates with a newly selected chat; unchanged selection still sends', async ({ browser }) => {
  test.setTimeout(120000);
  const contexts = [];
  try {
    for (const n of [211, 212, 213]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
        getCurrentPosition: ok => { window.__finishLocation = () => ok({ coords: { latitude: 35.681236, longitude: 139.767125, accuracy: 12 } }); },
      } });
    });
    const ap = await createIdentity(alice, 'Location Alice');
    const bp = await createIdentity(bob, 'Location Bob');
    const cp = await createIdentity(carol, 'Location Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol');
    await add(bob, ap, 'Alice'); await row(bob, 'Alice').click();
    await add(carol, ap, 'Alice'); await row(carol, 'Alice').click();
    await alice.route('**/api/prekey/fetch/batch', async route => {
      const response = await route.fetch(), body = await response.json();
      for (const result of Object.values(body.results || {})) if (result) result.caps = [];
      await route.fulfill({ response, json: body });
    });
    async function start() {
      await alice.evaluate(() => { delete window.__finishLocation; });
      await alice.locator('#msg-input').fill('/location');
      await alice.locator('#msg-input').press('Enter');
      await alice.locator('dialog[open] .loc-once').click();
      await expect.poll(() => alice.evaluate(() => typeof window.__finishLocation)).toBe('function');
    }
    await row(alice, 'Bob').click(); await start();
    await row(alice, 'Carol').click();
    await alice.evaluate(() => window.__finishLocation());
    await expect(alice.locator('.toast-error')).toBeVisible();
    expect(await readMessages(alice)).toEqual([]);
    expect(await readMessages(bob)).toEqual([]);
    expect(await readMessages(carol)).toEqual([]);
    await row(alice, 'Bob').click(); await start();
    await alice.locator('#msg-input').fill('unfinished draft');
    await alice.evaluate(() => window.__finishLocation());
    await expect(alice.locator('#msg-messages')).toContainText('openstreetmap.org');
    await expect(bob.locator('#msg-messages')).toContainText('openstreetmap.org', { timeout: 20000 });
    await expect(alice.locator('#msg-input')).toHaveValue('unfinished draft');
    const messages = await readMessages(alice);
    expect(messages.filter(m => m.mine)).toHaveLength(1);
    expect(messages[0].contactId).toBe(bp.slice(0, 12));
    expect(await readMessages(carol)).toEqual([]);
  } finally { for (const c of contexts) await c.close(); }
});
