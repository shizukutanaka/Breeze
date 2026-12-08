import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact } from './helpers.mjs';

async function command(page, value) {
  await page.locator('#msg-input').fill(value); await page.locator('#msg-input').press('Enter');
}
async function openContact(page, pub) {
  await openAddContact(page);
  const form = page.locator('dialog[open] .add-form-contact');
  await form.locator('.modal-input').fill(pub); await form.locator('button.btn-g').click();
  await page.locator('#msg-contacts .contact:not(.self-card)').first().click();
}
async function identity(page, key) {
  return page.evaluate(key => new Promise((resolve, reject) => {
    const q = indexedDB.open('breeze-messenger'); q.onerror = () => reject(q.error);
    q.onsuccess = () => { const tx = q.result.transaction('identity'), r = tx.objectStore('identity').get(key); tx.oncomplete = () => { q.result.close(); resolve(r.result); }; };
  }), key);
}

test('certified linked device imports group history into its vault without live-message side effects', async ({ browser }) => {
  test.setTimeout(180_000);
  const a = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.221' } });
  const b = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.222' } });
  const errors = [];
  try {
    const A = await a.newPage(), B = await b.newPage();
    for (const page of [A, B]) page.on('pageerror', e => errors.push(e.message));
    const root = await createIdentity(A, 'Root backfill'), pub = await createIdentity(B, 'New device');
    await openContact(A, pub); await openContact(B, root);
    await command(A, 'link bootstrap'); await expect(B.locator('#msg-messages')).toContainText('link bootstrap', { timeout: 30_000 });
    await command(B, '/link keys');
    const offer = await B.locator('.cmd-panel code').filter({ hasText: /^breeze-device-offer:v1:/ }).textContent();
    await command(A, '/link ' + offer); await A.locator('dialog[open] button[value="ok"]').click();
    const certificate = await A.locator('.cmd-panel code').filter({ hasText: /^breeze-device-binding:v1:/ }).textContent();
    await A.locator('dialog[open] button[value="cancel"]').click();
    await command(B, '/linkto ' + certificate); await B.locator('dialog[open] button[value="ok"]').click();
    await expect(B.locator('.toast-container')).toContainText('root signing pin authenticated');
    await expect.poll(() => identity(A, 'verify:device-consent:' + root + ':' + pub), { timeout: 30_000 }).toBeTruthy();
    await command(B, '/vault enable'); await B.locator('dialog[open] button[value="ok"]').click();
    for (const pass of ['group backfill strong vault password', 'group backfill strong vault password', '']) {
      await B.locator('dialog[open] .modal-input').fill(pass); await B.locator('dialog[open] button[value="ok"]').click();
    }
    await expect(B.locator('#vault-gate')).toBeVisible();
    await B.locator('#vault-gate input').fill('group backfill strong vault password'); await B.locator('#vault-gate button').click();
    await expect(B.locator('#vault-gate')).toHaveCount(0);
    const before = await B.evaluate(async () => {
      window.__backfillNotices = 0;
      window.Notification = class { static permission = 'granted'; constructor() { window.__backfillNotices++; } };
      const q = indexedDB.open('breeze-messenger'), raw = await new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
      const db = await window.__breezeVault.getVault().database(raw);
      return new Promise(resolve => { const tx = db.transaction('identity'), keys = tx.objectStore('identity').getAllKeys(); tx.oncomplete = () => { db.close(); resolve(keys.result.filter(k => String(k).startsWith('gsk'))); }; });
    });
    await A.evaluate(async root => {
      const q = indexedDB.open('breeze-messenger'), db = await new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
      const other = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
      const member = pubB64 => ({ id: pubB64.slice(0, 12), pubB64, name: pubB64 === root ? 'Root backfill' : 'Past author' });
      const tx = db.transaction(['contacts', 'messages'], 'readwrite'), now = Date.now();
      tx.objectStore('contacts').put({ id: 'backfill-group', name: 'Past private group', isGroup: true, members: [member(root), member(other)], localCreated: true, creator: root });
      tx.objectStore('contacts').put({ id: 'not-a-member', name: 'Excluded group', isGroup: true, members: [member(other)] });
      for (const [i, text, authorVerified] of [[1, 'Signed historical group message', true], [2, 'Unsigned historical group message', false], [3, 'Expired historical group message', true]]) {
        tx.objectStore('messages').put({ msgId: other.slice(0, 12) + ':' + i, contactId: 'backfill-group', text, senderName: 'Past author', senderId: other.slice(0, 12), ts: now - 10000 + i, mine: false, authorVerified, ...(i === 3 ? { disappearAt: now - 1 } : {}) });
      }
      tx.objectStore('messages').put({ msgId: 'excluded:1', contactId: 'not-a-member', text: 'must not transfer', ts: now });
      await new Promise(resolve => { tx.oncomplete = resolve; }); db.close();
    }, root);
    const outgoing = [];
    B.on('request', r => { if (/\/api\/(sealed\/send|msg\/send|signal)$/.test(new URL(r.url()).pathname)) outgoing.push(r.url()); });
    await A.evaluate(() => {
      window.__historySender = window.__breezeHistory.createHistorySender;
      window.__breezeHistory.createHistorySender = D => window.__historySender({ ...D, encryptFor: async () => null });
    });
    await command(A, '/history');
    await expect(A.locator('.toast-container')).toContainText('History transfer incomplete');
    await expect(A.locator('.toast-container')).not.toContainText('History sent to your other device');
    await expect(B.locator('#msg-contacts .contact').filter({ hasText: 'Past private group' })).toHaveCount(0);
    await A.evaluate(() => { window.__breezeHistory.createHistorySender = window.__historySender; delete window.__historySender; });
    await command(A, '/history');
    await expect(A.locator('.toast-container')).toContainText('History sent to your other device');
    const imported = B.locator('#msg-contacts .contact').filter({ hasText: 'Past private group' });
    await expect(imported).toBeVisible({ timeout: 30_000 });
    expect(outgoing).toEqual([]);
    expect(await B.evaluate(() => window.__backfillNotices)).toBe(0);
    await imported.click();
    await expect(B.locator('#msg-messages')).toContainText('Signed historical group message');
    await expect(B.locator('#msg-messages')).toContainText('Unsigned historical group message');
    await expect(B.locator('#msg-messages')).not.toContainText('Expired historical group message');
    await expect(B.locator('#msg-messages')).not.toContainText('must not transfer');
    await expect(B.locator('#msg-messages .i-tiny-meta').filter({ hasText: 'Legacy — author not verified' })).toHaveCount(1);
    await B.screenshot({ path: '/Users/devin/group-backfill-history.png' });
    const after = await B.evaluate(async () => {
      const q = indexedDB.open('breeze-messenger'), raw = await new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
      const disk = await new Promise(resolve => { const tx = raw.transaction('messages'), r = tx.objectStore('messages').getAll(); tx.oncomplete = () => resolve(JSON.stringify(r.result)); });
      const db = await window.__breezeVault.getVault().database(raw);
      const tx = db.transaction(['identity', 'contacts', 'messages']);
      const keys = tx.objectStore('identity').getAllKeys(), group = tx.objectStore('contacts').get('backfill-group'), excluded = tx.objectStore('contacts').get('not-a-member'), rows = tx.objectStore('messages').getAll();
      await new Promise(resolve => { tx.oncomplete = resolve; }); db.close();
      return { disk, keys: keys.result.filter(k => String(k).startsWith('gsk')), group: group.result, excluded: excluded.result, labels: rows.result.filter(r => r.contactId === 'backfill-group').map(r => r.authorVerified).sort() };
    });
    expect(after.disk).not.toContain('historical group message'); expect(after.keys).toEqual(before);
    expect(after.group.localCreated).toBeUndefined(); expect(after.excluded).toBeUndefined(); expect(after.labels).toEqual([false, true]);
    expect(await B.evaluate(async () => {
      const q = indexedDB.open('breeze-messenger'), raw = await new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
      const db = await window.__breezeVault.getVault().database(raw), H = window.__breezeHistory;
      const row = { msgId: 'atomic-local-test', contactId: 'atomic-local-test', ts: Date.now(), text: 'local wins' };
      try { return await Promise.all([H.insertHistoryRecord(db, row), H.insertHistoryRecord(db, { ...row, text: 'must not overwrite' })]); }
      finally { db.close(); }
    })).toEqual([true, false]);
    expect(errors).toEqual([]);
  } finally { await a.close(); await b.close(); }
});

test('native history insert atomically leaves existing records intact', async ({ page }) => {
  await page.goto('/');
  expect(await page.evaluate(async () => {
    const H = await import('/src/app/history-sync.js'), q = indexedDB.open('history-insert-race');
    q.onupgradeneeded = () => q.result.createObjectStore('messages', { keyPath: 'msgId' });
    const db = await new Promise(resolve => { q.onsuccess = () => resolve(q.result); });
    const row = { msgId: 'same', text: 'local' };
    try {
      const inserted = await Promise.all([H.insertHistoryRecord(db, row), H.insertHistoryRecord(db, { ...row, text: 'remote' })]);
      const stored = await new Promise(resolve => { const tx = db.transaction('messages'), r = tx.objectStore('messages').get('same'); tx.oncomplete = () => resolve(r.result); });
      return { inserted, stored };
    } finally { db.close(); }
  })).toEqual({ inserted: [true, false], stored: { msgId: 'same', text: 'local' } });
});
