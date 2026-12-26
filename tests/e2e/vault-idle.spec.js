import { test, expect } from '@playwright/test';
import { createIdentity, openCommandChat, submitSetup } from './helpers.mjs';

const PASS = 'a separate strong vault idle passphrase';
const MIN = 60_000;
async function unlock(page) {
  await page.locator('#vault-gate input').fill(PASS);
  await page.locator('#vault-gate button').click();
  await expect(page.locator('#vault-gate')).toHaveCount(0);
  await expect(page.locator('#b-msg-settings')).toBeVisible();
}
async function settings(page) {
  await page.locator('#b-msg-settings').click();
  await expect(page.locator('select[data-setting="vault-idle-lock"]')).toBeVisible();
  return page.locator('select[data-setting="vault-idle-lock"]');
}

test('vault-only idle lock: shared activity, persisted setting, two accounts and tabs enter the unlock gate', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.175' } });
  const A = await ctx.newPage();
  await A.clock.install();
  await createIdentity(A, 'Idle first');
  await A.reload();
  await expect(A.locator('#msg-main')).toBeVisible();
  await A.locator('.acc-add').click();
  await A.locator('dialog[open] .modal-input').fill('Idle second');
  await A.locator('dialog[open] button[value="ok"]').click();
  await A.locator('dialog[open] button[value="ok"]').click();
  await expect(A.locator('#msg-setup')).toBeVisible();
  await A.locator('#msg-name-random').fill('Idle second');
  await submitSetup(A);
  await expect(A.locator('#msg-contacts .self-card')).toContainText('Idle second');
  await A.reload();
  await expect(A.locator('#msg-main')).toBeVisible();
  await openCommandChat(A);
  await A.locator('#msg-input').fill('/vault enable');
  await A.locator('#msg-input').press('Enter');
  await A.locator('dialog[open] button[value="ok"]').click();
  for (const value of [PASS, PASS, '']) {
    await A.locator('dialog[open] .modal-input').fill(value);
    await A.locator('dialog[open] button[value="ok"]').click();
  }
  await expect(A.locator('#vault-gate')).toBeVisible();
  await unlock(A);
  expect(await A.evaluate(() => localStorage.getItem('brz-lock-hash'))).toBeNull();
  expect(await A.evaluate(() => localStorage.getItem('brz-idle-lock'))).toBeNull();
  const select = await settings(A);
  await expect(select).toHaveValue('10');
  await select.scrollIntoViewIfNeeded();
  await A.screenshot({ path: info.outputPath('vault-idle-settings.png') });
  await select.selectOption('1');
  await expect.poll(() => A.evaluate(() => localStorage.getItem('brz-vault-idle-lock'))).toBe('1');
  await A.reload();
  await expect(A.locator('#vault-gate')).toBeVisible();
  await unlock(A);
  await expect(await settings(A)).toHaveValue('1');
  await A.locator('#b-settings-back').click();
  await A.locator('#acc-tabs .acc-tab[aria-label="Idle second"]').click();
  await expect(A.locator('#msg-contacts .self-card')).toContainText('Idle second');

  const B = await ctx.newPage();
  await B.goto('/');
  await expect(B.locator('#vault-gate')).toBeVisible();
  await unlock(B);
  await B.locator('#acc-tabs .acc-tab').first().click();
  await expect(B.locator('#acc-tabs .acc-tab.active')).toHaveAttribute('aria-label', 'Idle first');
  await expect(A.locator('#msg-contacts .self-card')).toContainText('Idle second');
  await expect(await settings(B)).toHaveValue('1');
  await B.locator('#b-settings-back').click();
  const origin = await A.evaluate(() => Date.now()) + 1000;
  await A.clock.pauseAt(origin);
  await A.clock.fastForward(45_000);
  await B.evaluate(since => {
    window.idleActivityReceived = new Promise(resolve => {
      const channel = new BroadcastChannel('breeze-vault-idle-v1');
      channel.onmessage = ({ data }) => { if (data >= since) { channel.close(); resolve(); } };
    });
  }, origin + 45_000);
  await A.keyboard.press('Shift');
  await B.evaluate(() => window.idleActivityReceived);
  await A.clock.fastForward(45_000);
  await expect(A.locator('#vault-gate')).toHaveCount(0);
  await expect(B.locator('#vault-gate')).toHaveCount(0);
  await expect(A.locator('#msg-main')).toBeVisible();
  await expect(B.locator('#msg-main')).toBeVisible();
  await A.clock.fastForward(MIN);
  await expect(A.locator('#vault-gate')).toBeVisible();
  await expect(B.locator('#vault-gate')).toBeVisible();
  for (const page of [A, B]) {
    await expect(page.locator('#lock-screen')).toHaveCount(0);
    await expect(page.locator('#msg-main')).toBeHidden();
    expect(await page.evaluate(async () => {
      const V = await import('/src/app/vault.js');
      return V.getVault({}).isBlocked();
    })).toBe(true);
  }
  await ctx.close();
});
