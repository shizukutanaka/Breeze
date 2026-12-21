// Backup restore used to reload the page almost instantly after showing its "Restored!
// Reloading..." toast, defeating the whole point of showing it. restoreBackup() (drag-drop /
// file-picker restore) had `setTimeout(() => location.reload(), 1.5 * MS.SEC)` immediately
// followed by an unconditional `location.reload()` on the very next line — a leftover
// duplicate, the same "two implementations, one stale" shape found repeatedly elsewhere this
// session, just inside one function instead of across two. The immediate call fired before the
// delayed one ever got a chance to, so the toast was torn down with the rest of the page well
// under half a second after appearing. restoreCloudBackup() had the same underlying symptom
// via a different mistake — no delay at all, just an immediate reload right after the toast.
// Both now use the single, delayed-reload pattern already established elsewhere in this file
// (the remote-wipe handler, the IDB-connection-lost handler) for the exact same
// toast-then-reload sequence.
import { test, expect } from '@playwright/test';
import { submitSetup, readMessages, readMyPub, seedConsent } from './helpers.mjs';
import fs from 'fs';

async function saveFromSettings(page, testInfo) {
  await seedConsent(page);
  await page.goto('/');
  await page.locator('#msg-name-random').fill('Restore Timing');
  await submitSetup(page);
  await expect(page.locator('#msg-main')).toBeVisible();

  await page.locator('#b-msg-settings').click();
  const settings = page.locator('#settings-view');
  await expect(settings.locator('[data-action="restore-file"]')).toBeVisible();
  const saveFile = settings.locator('[data-action="backup-file"]');
  await expect(saveFile).toBeVisible();
  if (testInfo) {
    await saveFile.evaluate(button => button.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: testInfo.outputPath('file-backup-settings.png') });
    await settings.locator('[data-help-for="action:backup-file"]').click();
    const help = page.locator('dialog[open]');
    await expect(help).toContainText('without chat history');
    await help.locator('[value="cancel"]').click();
  }

  const downloadPromise = page.waitForEvent('download');
  await saveFile.click();
  const backupPrompt = page.locator('dialog[aria-labelledby]');
  await backupPrompt.locator('.modal-input').fill('testpass123');
  await backupPrompt.locator('[value="ok"]').click();
  const download = await downloadPromise;
  await page.locator('#b-settings-back').click();
  await expect(settings).toBeHidden();
  return download.path();
}

test('before opening any chat, a Settings backup restores the same account on a fresh device', async ({ page, browser }, testInfo) => {
  const backupPath = await saveFromSettings(page, testInfo);
  const pub = await readMyPub(page);
  expect(pub).toBeTruthy();
  const device = await browser.newContext({ permissions: ['notifications'] });
  try {
    const fresh = await device.newPage();
    await seedConsent(fresh);
    await fresh.goto('/');
    await fresh.locator('#b-msg-setup-restore-toggle').click();
    const picker = fresh.waitForEvent('filechooser');
    await fresh.locator('#b-msg-setup-restore').click();
    await (await picker).setFiles(backupPath);
    const prompt = fresh.locator('dialog[aria-labelledby]');
    await prompt.locator('.modal-input').fill('testpass123');
    await prompt.locator('[value="ok"]').click();
    await expect(fresh.locator('#msg-main')).toBeVisible({ timeout: 10_000 });
    expect(await readMyPub(fresh)).toBe(pub);
  } finally {
    await device.close();
  }
});

test('restoring a backup shows its confirmation toast for a real interval before reloading, not a fraction of a second', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const backupPath = await saveFromSettings(page);
  const originalBase64 = fs.readFileSync(backupPath).toString('base64');
  const backupBase64 = await page.evaluate(async b64 => {
    const data = JSON.parse(await decrypt('testpass123', JSON.parse(atob(b64))));
    const req = indexedDB.open('breeze-messenger');
    const db = await new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
    const peer = { id: 'restore-peer', name: 'Local nickname', pubB64: 'cGVlcg==', blocked: true, verified: true };
    const edited = { msgId: 'restore-edit', contactId: peer.id, ts: Date.now(), text: 'New edit', edited: true };
    const deleted = { ...edited, msgId: 'restore-delete', text: '', deleted: true };
    const missing = { ...edited, msgId: 'restore-missing', text: 'Missing history' };
    const expired = { ...edited, msgId: 'restore-expired', disappearAt: Date.now() - 1, text: 'Expired history' };
    const tx = db.transaction(['contacts', 'messages', 'identity'], 'readwrite');
    tx.objectStore('contacts').put(peer);
    tx.objectStore('messages').put(edited); tx.objectStore('messages').put(deleted);
    tx.objectStore('identity').put({ currentRatchet: 7 }, 'sess:cGVlcg==');
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
    data.identity.name = 'Stale name';
    data.contacts = [{ ...peer, name: 'Old name', blocked: false, verified: false }];
    data.messages = [{ ...edited, text: 'Old edit' }, { ...deleted, deleted: false, text: 'Resurrected' }, missing, expired];
    data.keyMaterial.gsk = { stale: { key: 'must not import' } };
    return btoa(JSON.stringify(await encrypt('testpass123', JSON.stringify(data))));
  }, originalBase64);

  // Drop the modified backup onto the sidebar to exercise insert-only restore.
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'breeze-backup-test.json', { type: 'application/json' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const sidebar = document.getElementById('msg-sidebar');
    sidebar.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, backupBase64);

  const restorePrompt = page.locator('dialog[aria-labelledby]');
  await expect(restorePrompt).toBeVisible();

  const navPromise = page.waitForEvent('framenavigated', { timeout: 10_000 });
  const t0 = Date.now();
  await restorePrompt.locator('.modal-input').fill('testpass123');
  await restorePrompt.locator('[value="ok"]').click();
  const summary = page.locator('.toast').filter({ hasText: 'Contacts/messages: 1 added, 4 skipped.' });
  await expect(summary).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('safe-restore-summary.png') });
  await navPromise;
  const elapsed = Date.now() - t0;

  // The pre-fix build reloads in well under 500ms (the immediate call wins the race); the
  // fixed build honors the intended ~1.5s delay. 1000ms comfortably separates the two while
  // leaving margin for CI slowness on the "real delay happened" side.
  expect(elapsed, 'the reload should wait for the full toast delay, not fire near-instantly').toBeGreaterThan(1000);
  await expect(page.locator('#msg-main')).toBeVisible();
  const stored = await page.evaluate(async () => {
    const request = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const db = await request(indexedDB.open('breeze-messenger'));
    const tx = db.transaction(['contacts', 'messages', 'identity']);
    const [peer, messages, identity, session, staleKey] = await Promise.all([
      request(tx.objectStore('contacts').get('restore-peer')), request(tx.objectStore('messages').getAll()),
      request(tx.objectStore('identity').get('keys')), request(tx.objectStore('identity').get('sess:cGVlcg==')),
      request(tx.objectStore('identity').get('gsk:stale')),
    ]);
    db.close();
    return { peer, messages, name: identity.name, session, staleKey };
  });
  expect(stored.peer).toMatchObject({ name: 'Local nickname', blocked: true, verified: true });
  const messages = await readMessages(page);
  expect(messages.find(m => m.msgId === 'restore-edit')).toMatchObject({ text: 'New edit', edited: true });
  expect(messages.find(m => m.msgId === 'restore-delete')).toMatchObject({ text: '', deleted: true });
  expect(stored.messages.find(m => m.msgId === 'restore-missing')).toMatchObject({ text: '', enc: { v: 1 } });
  expect(stored.messages.some(m => m.msgId === 'restore-expired')).toBe(false);
  expect(stored.name).toBe('Restore Timing');
  expect(stored.session).toEqual({ currentRatchet: 7 });
  expect(stored.staleKey).toBeUndefined();
});
