import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact } from './helpers.mjs';

test('default notification permission explains the request and cancel leaves permission unchanged', async ({ browser }) => {
  const context = await browser.newContext();
  const a = await context.newPage();
  const otherContext = await browser.newContext();
  const b = await otherContext.newPage();
  await createIdentity(a, 'Notification Alice');
  const pub = await createIdentity(b, 'Notification Bob');
  await context.clearPermissions();
  expect(await a.evaluate(() => Notification.permission)).toBe('default');
  await openAddContact(a);
  const form = a.locator('dialog[open] .add-form-contact');
  await form.locator('.modal-input').fill(pub);
  await form.locator('button.btn-g').click();
  await expect(a.locator('#msg-contacts .contact:not(.self-card)')).toBeVisible();
  await expect(a.locator('#msg-input')).toBeVisible();
  const explanation = a.getByRole('dialog', { name: 'Turn on notifications?' });
  await expect(explanation).toContainText('Nothing about your conversations leaves this device');
  await explanation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(explanation).toHaveCount(0);
  expect(await a.evaluate(() => Notification.permission)).toBe('default');
  await context.close();
  await otherContext.close();
});
