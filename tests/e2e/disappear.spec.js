// A disappearing message's badge is rendered ONCE, precisely, by appendMsg() — the one
// function that renders every message (fresh, incoming, or reloaded from IndexedDB
// history) — using the real `meta.disappearAt` timestamp directly. A second, separate
// 30-second global scanner used to also exist, re-deriving a deadline by regex-matching
// the badge's already-TRANSLATED title ("Disappears in 1h") instead of using the real
// timestamp: `/(\d+)/` extracts the leading digits and always multiplies by minutes,
// ignoring the unit letter the label itself carries. E2E-confirmed against the real
// generated title: it computed a 1-MINUTE deadline for a message promised to last a full
// HOUR — 59 minutes short — and 23h36m short for the 24h option, the two longest, most-
// trusted choices in the picker. Deleted entirely rather than fixed: the precise
// implementation already covered every real case (fresh sends AND history reloads), so
// the buggy one had nothing left to contribute except deleting people's messages up to
// 60x sooner than promised.
//
// This needs to wait real wall-clock time rather than Playwright's page.clock: the
// per-message countdown's first tick is kicked off via requestAnimationFrame, which
// Playwright's virtual clock does not reliably drive in this environment (confirmed:
// fast-forwarding past even a 30s TTL left the message showing as still present).
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { submitSetup, openAddContact, createIdentity, readMessages, enableDirectConnections } from './helpers.mjs';

async function addPeer(page, pub) {
  await openAddContact(page);
  const form = page.locator('dialog[open] .add-form-contact');
  await form.locator('.modal-input').fill(pub); await form.locator('button.btn-g').click();
  await expect(form).toBeHidden();
  await page.locator('#msg-contacts .contact:not(.self-card)').first().click();
}

test('a per-chat default and direct attachment bytes survive reload and reopening without resetting expiry', async ({ browser, baseURL }) => {
  test.setTimeout(65000);
  const a = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.201' } });
  const b = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.202' } });
  for (const context of [a, b]) {
    await context.grantPermissions(['local-network-access'], { origin: baseURL });
    await context.addInitScript(() => {
      window.__directChannels = []; window.__binarySends = 0;
      window.__revokedUrls = [];
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { window.__revokedUrls.push(url); revoke(url); };
      const Native = window.RTCPeerConnection, send = RTCDataChannel.prototype.send;
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super({ ...config, iceServers: [] });
          this.addEventListener('datachannel', e => window.__directChannels.push(e.channel));
        }
        createDataChannel(...args) {
          const dc = super.createDataChannel(...args); window.__directChannels.push(dc); return dc;
        }
      };
      RTCDataChannel.prototype.send = function (data) {
        if (data instanceof ArrayBuffer) window.__binarySends++;
        return send.call(this, data);
      };
    });
  }
  const alice = await a.newPage(), bob = await b.newPage();
  try {
    const ap = await createIdentity(alice, 'Expiry Alice'), bp = await createIdentity(bob, 'Expiry Bob');
    await enableDirectConnections(alice); await enableDirectConnections(bob);
    await addPeer(alice, bp); await addPeer(bob, ap);
    await alice.locator('#b-msg-timer').click();
    await expect(alice.locator('#b-msg-timer')).toHaveAttribute('title', /Outgoing messages only.*30s/);
    await expect(alice.locator('#b-msg-timer')).toHaveText('30s');
    await expect.poll(() => alice.evaluate(() => window.__directChannels.some(dc => dc.readyState === 'open')), { timeout: 20000 }).toBe(true);
    await alice.locator('#msg-input').fill('timed peer text'); await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText('timed peer text', { timeout: 20000 });
    const bytes = 'short-lived attachment\n'.repeat(2200);
    expect(Buffer.byteLength(bytes)).toBeGreaterThan(44 * 1024);
    await alice.locator('#msg-file').setInputFiles({ name: 'timed-private.txt', mimeType: 'text/plain', buffer: Buffer.from(bytes) });
    await alice.locator('.file-preview button.btn-g').click();
    await expect(bob.locator('#msg-messages')).toContainText('timed-private.txt', { timeout: 15000 });
    const incoming = (await readMessages(bob)).filter(m => !m.mine);
    expect(incoming).toHaveLength(2);
    for (const m of incoming) expect(m.disappearAt - m.ts).toBe(30000);
    expect(await alice.evaluate(() => window.__binarySends)).toBeGreaterThan(0);
    const fileRecord = incoming.find(m => m.fileData);
    expect(JSON.parse(fileRecord.fileData).data).toBe(Buffer.from(bytes).toString('base64'));
    for (const page of [alice, bob]) {
      const link = page.locator('#msg-messages a[download="timed-private.txt"]');
      await expect(link).toBeVisible();
      const old = await link.getAttribute('href');
      let download = page.waitForEvent('download'); await link.click();
      expect(readFileSync(await (await download).path(), 'utf8')).toBe(bytes);
      await page.locator('#msg-contacts .contact:not(.self-card)').first().click();
      await expect(link).not.toHaveAttribute('href', old);
      expect(await page.evaluate(url => window.__revokedUrls.includes(url), old)).toBe(true);
      await page.reload(); await expect(page.locator('#msg-main')).toBeVisible();
      await page.locator('#msg-contacts .contact:not(.self-card)').first().click();
      if (page === alice) await expect(page.locator('#b-msg-timer')).toHaveText('30s');
      await expect(link).toBeVisible();
      download = page.waitForEvent('download'); await link.click();
      expect(readFileSync(await (await download).path(), 'utf8')).toBe(bytes);
      const restored = (await readMessages(page)).find(m => m.msgId === fileRecord.msgId);
      expect(restored.disappearAt).toBe(fileRecord.disappearAt);
    }
    await bob.screenshot({ path: '/Users/devin/attachment-persist-chat.png' });
    await alice.clock.setFixedTime(new Date(Date.now() + 31000));
    await bob.clock.setFixedTime(new Date(Date.now() + 31000));
    await expect(bob.locator('#msg-messages .msg')).toHaveCount(0, { timeout: 12000 });
    await expect.poll(() => readMessages(bob), { timeout: 12000 }).toEqual([]);
    await expect.poll(() => readMessages(alice), { timeout: 12000 }).toEqual([]);
    await bob.reload(); await expect(bob.locator('#msg-main')).toBeVisible();
    await bob.locator('#msg-contacts .contact:not(.self-card)').first().click();
    await expect(bob.locator('#msg-messages .msg')).toHaveCount(0);
  } finally { await a.close(); await b.close(); }
});

test('group files and group text honor the same outgoing timer', async ({ browser }) => {
  test.setTimeout(65000);
  const a = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.203' } });
  const b = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.204' } });
  const alice = await a.newPage(), bob = await b.newPage();
  try {
    await createIdentity(alice, 'Expiry Group Alice'); await openAddContact(alice, 'group');
    const form = alice.locator('dialog[open] .add-form-group');
    await form.locator('.modal-input').fill('Expiring group'); await form.locator('button.btn-g').click();
    await alice.locator('dialog[aria-labelledby] [value="ok"]').click();
    const link = await alice.locator('.i-mono-box').textContent();
    await bob.goto(link); await createIdentity(bob, 'Expiry Group Bob', { navigate: false });
    await expect(bob.locator('#msg-conv-name')).toContainText('Expiring group');
    await alice.locator('#msg-contacts .contact').filter({ hasText: 'Expiring group' }).click();
    await expect.poll(() => alice.evaluate(() => new Promise(resolve => { const req = indexedDB.open('breeze-messenger'); req.onsuccess = () => { const db = req.result; const all = db.transaction('contacts').objectStore('contacts').getAll(); all.onsuccess = () => { resolve(all.result.find(c => c.isGroup)?.members.length); db.close(); }; }; })), { timeout: 25000 }).toBe(2);
    await alice.locator('#b-msg-timer').click();
    await alice.locator('#msg-input').fill('timed group text'); await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText('timed group text', { timeout: 20000 });
    await alice.locator('#msg-file').setInputFiles({ name: 'timed-group.txt', mimeType: 'text/plain', buffer: Buffer.from('private group file') });
    await alice.locator('.file-preview button.btn-g').click();
    await expect(bob.locator('#msg-messages')).toContainText('timed-group.txt', { timeout: 15000 });
    for (const m of (await readMessages(bob)).filter(m => !m.mine)) expect(m.disappearAt - m.ts).toBe(30000);
    await bob.clock.setFixedTime(new Date(Date.now() + 31000));
    await expect.poll(() => readMessages(bob), { timeout: 12000 }).toEqual([]);
  } finally { await a.close(); await b.close(); }
});

test('an authenticated vault backup restored after expiry cannot resurrect file data or previews', async ({ browser, page }) => {
  await page.goto('/manifest.json');
  const deadline = Date.now() + 30000, pass = 'an independent strong vault password';
  const backup = await page.evaluate(async ({ deadline, pass }) => {
    const V = await import('/src/app/vault.js');
    const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const req = indexedDB.open('breeze-messenger', 6);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('identity'); db.createObjectStore('settings'); db.createObjectStore('contacts', { keyPath: 'id' });
      db.createObjectStore('messages', { keyPath: 'msgId' }); db.createObjectStore('audit', { keyPath: 'id', autoIncrement: true }); db.createObjectStore('calls', { keyPath: 'id', autoIncrement: true });
    };
    const db = await request(req), tx = db.transaction(['identity', 'messages', 'contacts'], 'readwrite');
    tx.objectStore('identity').put({ pubB64: 'public', priv: { d: 'private' } }, 'keys');
    tx.objectStore('messages').put({ msgId: 'timed', contactId: 'peer', ts: deadline - 30000, disappearAt: deadline, text: 'secret attachment', fileData: 'private bytes' });
    tx.objectStore('contacts').put({ id: 'peer', lastMsg: 'secret attachment', lastDisappearAt: deadline });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = reject; }); db.close();
    const make = () => V.createVaultRuntime({ accounts: () => [], reload() {}, quiesce() {}, dbg() {}, gate: unlock => unlock(pass) });
    const r = make(); await r.boot(); await r.change(pass, true);
    const next = make(); await next.boot(); return next.backup();
  }, { deadline, pass });
  const context = await browser.newContext(), restored = await context.newPage();
  try {
    await restored.goto('/manifest.json'); await restored.clock.setFixedTime(new Date(deadline));
    const result = await restored.evaluate(async ({ backup, pass }) => {
      const V = await import('/src/app/vault.js');
      const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      const make = () => V.createVaultRuntime({ accounts: () => [], reload() {}, quiesce() {}, dbg() {}, gate: unlock => unlock(pass) });
      const r = make(); await r.boot(); await r.restore(backup, pass);
      const next = make(); await next.boot(); const db = await next.database(await request(indexedDB.open('breeze-messenger')));
      const messages = await request(db.transaction('messages').objectStore('messages').getAll());
      const contact = await request(db.transaction('contacts').objectStore('contacts').get('peer')); db.close();
      return { messages, preview: contact.lastMsg };
    }, { backup, pass });
    expect(result).toEqual({ messages: [], preview: '' });
  } finally { await context.close(); }
});

test('a message set to disappear in 1h is not deleted within the first 90 seconds', async ({ page }) => {
  // Inherently real-time-bound (see file header for why page.clock can't substitute):
  // the 90s wait alone exceeds the default 30s test timeout, let alone with setup.
  test.setTimeout(150_000);
  await page.goto('/');
  await page.locator('#msg-name-random').fill('Disappear Tester');
  await submitSetup(page);
  await expect(page.locator('#msg-main')).toBeVisible();

  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  const fakePub = await page.evaluate(() => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  await dialog.locator('.modal-input').fill(fakePub);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await page.locator('#msg-contacts .contact:not(.self-card)').first().click();
  await expect(page.locator('#msg-input-bar')).toBeVisible();

  // The timer button cycles Off -> 30s -> 5min -> 1h -> 24h.
  for (let i = 0; i < 3; i++) await page.locator('#b-msg-timer').click();
  await expect(page.locator('#b-msg-timer')).toHaveText('1h');

  await page.locator('#msg-input').fill('promised to last one hour');
  await page.locator('#b-msg-send').click();

  const badge = page.locator('.msg-timer-badge');
  await expect(badge).toHaveText('⏱1h');
  await expect(badge).toHaveAttribute('title', /Disappears in 1h/);

  // The deleted scanner ran every 30s and, on the FIRST scan that discovered a new
  // badge, seeded its (wrong) deadline; the very NEXT 30s scan would then see it as
  // expired. 90s covers three of its cycles — comfortably past where the bug would have
  // fired, and still ~58 minutes short of the message's real, correct deadline.
  await page.waitForTimeout(90_000);

  await expect(page.locator('.msg.me')).toBeVisible();
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(/⏱\d+m/); // now counting down in minutes, not gone
});
