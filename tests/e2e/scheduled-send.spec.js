import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

async function add(page, pub, name) {
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  const link = new URL('/', page.url()); link.searchParams.set('add', pub); link.searchParams.set('name', name);
  await input.fill(link.href); await page.locator('dialog[open] .add-form-contact button.btn-g').click(); await expect(input).toBeHidden();
}
const row = (page, name) => page.locator('#msg-contacts .contact:not(.self-card)').filter({ has: page.locator('.name', { hasText: name }) });
const schedules = page => page.evaluate(() => new Promise((resolve, reject) => {
  const req = indexedDB.open('breeze-messenger'); req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result, tx = db.transaction('identity', 'readonly'), all = tx.objectStore('identity').getAll();
    tx.oncomplete = () => { db.close(); resolve(all.result.filter(r => r.id?.startsWith('sched:'))); };
    tx.onerror = () => reject(tx.error);
  };
}));

test('busy schedules keep their recipient and draft intact; cached retries survive reload without duplicate messages', async ({ browser }) => {
  test.setTimeout(150000);
  const contexts = [];
  let release;
  try {
    for (const n of [221, 222, 223]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Schedule Alice'), bp = await createIdentity(bob, 'Schedule Bob'), cp = await createIdentity(carol, 'Schedule Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol'); await add(bob, ap, 'Alice');
    await row(bob, 'Alice').click(); await row(alice, 'Bob').click();
    await expect(alice.locator('#msg-input-bar')).toBeVisible();
    let holding = true, intercepted = false, failing = false;
    const gate = new Promise(r => { release = r; });
    await alice.route('**/api/sealed/send', async route => {
      if (holding && !intercepted) { intercepted = true; await gate; }
      if (failing) return route.fulfill({ status: 503, json: { error: 'forced offline' } });
      return route.continue();
    });
    const text = 'scheduled busy ' + Date.now();
    await alice.locator('#msg-input').fill('/schedule 3s ' + text); await alice.locator('#b-msg-send').click();
    await expect.poll(async () => (await schedules(alice)).length).toBe(1);
    await alice.locator('#msg-input').fill('holding normal send'); await alice.locator('#b-msg-send').click();
    await expect.poll(() => intercepted).toBe(true);
    await expect.poll(async () => (await schedules(alice))[0]?.sendAt - Date.now(), { timeout: 10000 }).toBeLessThan(-1000);
    await expect(alice.locator('#b-msg-send')).toBeDisabled();
    expect((await schedules(alice)).length).toBe(1);
    expect((await readMessages(alice)).filter(m => m.text === text)).toHaveLength(0);
    await row(alice, 'Carol').click(); await alice.locator('#msg-input').fill('Carol private draft');
    holding = false; release();
    await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 25000 });
    await expect.poll(async () => (await schedules(alice)).length).toBe(0);
    await expect(alice.locator('#msg-input')).toHaveValue('Carol private draft');
    expect((await readMessages(alice)).filter(m => m.text === text)).toHaveLength(1);
    expect((await readMessages(bob)).filter(m => m.text === text)).toHaveLength(1);
    expect(await readMessages(carol)).toEqual([]);

    await row(alice, 'Bob').click();
    failing = true;
    const retried = 'scheduled reload ' + Date.now();
    await alice.locator('#msg-input').fill('/schedule 1s ' + retried); await alice.locator('#msg-input').press('Enter');
    await expect.poll(async () => !!(await schedules(alice))[0]?.prepared, { timeout: 15000 }).toBe(true);
    const pending = (await schedules(alice))[0];
    await alice.reload(); await expect(alice.locator('#msg-main')).toBeVisible();
    expect((await schedules(alice))[0].prepared.payload).toEqual(pending.prepared.payload);
    failing = false;
    await expect(bob.locator('#msg-messages')).toContainText(retried, { timeout: 25000 });
    await expect.poll(async () => (await schedules(alice)).length).toBe(0);
    const sent = (await readMessages(alice)).filter(m => m.text === retried), received = (await readMessages(bob)).filter(m => m.text === retried);
    expect(sent).toHaveLength(1); expect(received).toHaveLength(1);
    expect(sent[0].msgId).toBe(received[0].msgId);
    expect(sent[0].ts).toBe(pending.ts);
    await alice.reload(); await expect(alice.locator('#msg-main')).toBeVisible();
    expect(await schedules(alice)).toEqual([]);
    expect((await readMessages(alice)).filter(m => m.text === text || m.text === retried)).toHaveLength(2);
  } finally { release?.(); for (const context of contexts) await context.close(); }
});
