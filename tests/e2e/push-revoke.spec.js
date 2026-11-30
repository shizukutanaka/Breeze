import { test, expect } from '@playwright/test';
import { createIdentity } from './helpers.mjs';

test('device review lists safe push labels and times, confirms revocation, persists and handles empty/error responses', async ({ page }) => {
  test.setTimeout(60_000);
  await createIdentity(page, 'Push review');
  const open = async () => { await page.locator('#msg-input').fill('/devices'); await page.locator('#msg-input').press('Enter'); };
  const modal = page.locator('.overlay.overlay-dark .modal'), section = page.locator('[data-push-review]');
  await open(); await expect(section).toContainText('No push subscriptions');
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open('breeze-messenger'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const get = key => new Promise(resolve => { db.transaction('identity').objectStore('identity').get(key).onsuccess = e => resolve(e.target.result); });
    const keys = await get('keys'), signing = await get('signing'); db.close();
    const privateKey = await crypto.subtle.importKey('jwk', signing.priv, 'Ed25519', false, ['sign']);
    for (const name of ['first-private-endpoint', 'second-private-endpoint']) {
      const userId = keys.pubB64.slice(0, 12), ts = Date.now(), subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/' + name, keys: { p256dh: 'private-public-key', auth: 'private-auth-secret' } };
      const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(`breeze-push-subscribe:${userId}:${ts}:${subscription.endpoint}:${subscription.keys.p256dh}:${subscription.keys.auth}`)))));
      const response = await fetch('/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId, subscription, ts, sig }) });
      if (!response.ok) throw Error('Push fixture registration: ' + response.status);
    }
  });
  await page.route('**/api/push/manage', async route => { await route.fulfill({ status: 503, json: { error: 'unavailable' } }); }, { times: 1 });
  await open(); await expect(section).toContainText('Account activity checking is unavailable');
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  const listing = page.waitForResponse(r => r.url().endsWith('/api/push/manage') && r.request().postDataJSON()?.action === 'list' && r.status() === 200);
  await open(); const data = await (await listing).json();
  expect(data.subscriptions).toHaveLength(2);
  for (const sub of data.subscriptions) { expect(sub.createdAt).toBeGreaterThan(0); expect(sub.lastSeenAt).toBeGreaterThanOrEqual(sub.createdAt); }
  const wire = JSON.stringify(data); for (const secret of ['endpoint', 'auth', 'p256dh', 'googleapis', 'private-']) expect(wire).not.toContain(secret);
  await expect(section.locator('[data-push-subscription]')).toHaveCount(2);
  await expect(section).toContainText('Created:'); await expect(section).toContainText('Last seen:');
  await section.getByRole('button', { name: 'Revoke push' }).first().click();
  const confirm = page.locator('dialog[open]');
  await expect(confirm).toContainText('about 60 seconds');
  await expect(confirm.locator('[value="cancel"]')).toBeFocused();
  await confirm.locator('[value="cancel"]').click();
  await expect(section.getByRole('button', { name: 'Revoke push' })).toHaveCount(2);
  await section.getByRole('button', { name: 'Revoke push' }).first().click();
  await confirm.locator('[value="ok"]').click();
  await expect(section).toContainText('Revoked');
  await expect(section.getByRole('button', { name: 'Revoke push' })).toHaveCount(1);
  await expect(section).toBeInViewport();
  const rect = await modal.boundingBox(), width = page.viewportSize().width;
  expect(rect.x).toBeGreaterThan(0); expect(rect.width).toBeLessThan(width * 0.95);
  await page.screenshot({ path: '/Users/devin/push-subscriptions.png', fullPage: true });
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload(); await expect(page.locator('#msg-main')).toBeVisible();
  await open(); await expect(section).toContainText('Revoked');
  await expect(section.getByRole('button', { name: 'Revoke push' })).toHaveCount(1);
});
