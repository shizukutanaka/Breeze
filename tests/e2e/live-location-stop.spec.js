import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

test('Stop cancels a pending live GPS callback before storage and relay emission', async ({ browser }) => {
  test.setTimeout(120000);
  const contexts = [];
  try {
    for (const n of [214, 215]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      const interval = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...args) => {
        if (ms === 30000) window.__liveTick = fn;
        return interval(fn, ms, ...args);
      };
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
        getCurrentPosition: ok => { window.__gps = (lat) => { delete window.__gps; ok({ coords: { latitude: lat, longitude: 2, accuracy: 12 } }); }; },
      } });
    });
    await createIdentity(alice, 'Live Alice');
    const bp = await createIdentity(bob, 'Live Bob');
    await openAddContact(alice);
    const input = alice.locator('dialog[open] .add-form-contact .modal-input');
    const link = new URL('/', alice.url()); link.searchParams.set('add', bp); link.searchParams.set('name', 'Bob');
    await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
    await alice.locator('#msg-contacts .contact:not(.self-card)').filter({ has: alice.locator('.name', { hasText: 'Bob' }) }).click();
    let deposits = 0;
    await alice.route('**/api/sealed/send', async route => { deposits++; await route.continue(); });
    await alice.locator('#msg-input').fill('/location'); await alice.locator('#msg-input').press('Enter');
    await alice.locator('dialog[open] .loc-live-15').click();
    await expect.poll(() => alice.evaluate(() => typeof window.__gps)).toBe('function');
    await alice.evaluate(() => window.__gps(35));
    await expect.poll(() => deposits).toBe(1);
    await expect.poll(() => alice.evaluate(() => typeof window.__liveTick)).toBe('function');
    await alice.evaluate(() => window.__liveTick());
    await expect.poll(() => alice.evaluate(() => typeof window.__gps)).toBe('function');
    await alice.locator('#live-chip button').click();
    await expect.poll(() => deposits).toBe(2);
    await alice.evaluate(() => window.__gps(1));
    // Give the queued callback and its asynchronous continuations time to settle.
    await alice.waitForTimeout(500);
    const records = (await readMessages(alice)).filter(m => m.mine && m.liveUntil);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ loc: { lat: 35, lng: 2 }, liveEnded: true, contactId: bp.slice(0, 12) });
    expect(deposits).toBe(2);
    await expect(alice.locator('#live-chip')).toHaveCount(0);
  } finally { for (const c of contexts) await c.close(); }
});
