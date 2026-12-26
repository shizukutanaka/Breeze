import { test, expect } from '@playwright/test';
import { createIdentity, editMessage as edit, enableDirectConnections, enableVault, openAddContact, openChat, pendingSignals, readMessages, readOutbox, readSetting } from './helpers.mjs';

async function addAndOpen(page, pub, name) {
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  const invite = new URL('/', page.url());
  invite.searchParams.set('add', pub);
  if (name) invite.searchParams.set('name', name);
  await dialog.locator('.modal-input').fill(name ? invite.href : pub);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await openChat(page, undefined, name);
}

async function send(page, text) {
  await page.locator('#msg-input').fill(text);
  await page.locator('#b-msg-send').click();
}

async function remove(page, text) {
  await page.locator('.msg.me', { hasText: text }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.locator('dialog[open] [value=ok]').click();
}

for (const mode of ['restart', 'vault', 'one tab remains']) test(`two offline tabs keep both sends to the same contact (${mode})`, async ({ browser }, testInfo) => {
  test.setTimeout(60_000);
  const vaulted = mode === 'vault';
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = (vaulted ? 177 : mode === 'restart' ? 201 : 167) + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const pass = vaulted && await enableVault(a);
    const pending = page => page.evaluate(async pub =>
      (await window.dbGetAll('settings')).find(row => Array.isArray(row?.[pub]))?.[pub] ?? [], bp);
    const other = await ac.newPage();
    await other.goto('/');
    await openChat(other, pass);
    let online = false;
    await ac.route('**/api/sealed/send', route => online ? route.continue() : route.fulfill({ status: 503, json: {} }));
    for (const [page, body] of [[a, 'first tab'], [other, 'second tab']]) {
      await send(page, body);
      await expect.poll(async () => (await pending(page)).some(item => item.text === body && !!item.wire),
        { timeout: 15_000 }).toBe(true);
    }
    await a.close();
    let restored = other;
    if (mode !== 'one tab remains') {
      await other.close();
      restored = await ac.newPage();
      await restored.goto('/');
      await openChat(restored, pass);
    }
    if (vaulted) expect(await readOutbox(restored)).toEqual({});
    expect((await pending(restored)).map(item => item.text)).toEqual(['first tab', 'second tab']);
    online = true;
    await expect.poll(async () => (await readMessages(b)).map(m => m.text).sort(), { timeout: 25_000 })
      .toEqual(['first tab', 'second tab']);
    await expect.poll(() => pending(restored)).toEqual([]);
  } finally { await ac.close(); await bc.close(); }
});

for (const vault of [false, true]) test(`same-millisecond sends from two tabs keep distinct identities (vault: ${vault})`, async ({ browser }, testInfo) => {
  test.setTimeout(60_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = (vault ? 225 : 235) + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    // Keep both tabs on exactly the same clock, without per-page relay offsets.
    await ac.route('**/api/health', async route => {
      const response = await route.fetch();
      const health = await response.json();
      delete health.serverTime;
      await route.fulfill({ response, json: health });
    });
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const pass = vault && await enableVault(a);
    const other = await ac.newPage();
    await other.goto('/');
    await openChat(other, pass);
    await ac.setOffline(true);
    for (const page of [a, other]) await expect(page.locator('#offline-bar')).toHaveClass(/active/);
    const ts = Date.now();
    await a.clock.setFixedTime(new Date(ts));
    const texts = ['one', 'two'];
    await Promise.all([send(a, texts[0]), send(other, texts[1])]);
    for (const page of [a, other]) await expect(page.locator('#b-msg-send')).toBeEnabled();
    const pending = page => page.evaluate(async pub =>
      (await window.dbGetAll('settings')).find(row => Array.isArray(row?.[pub]))?.[pub] ?? [], bp);
    const saved = await pending(a);
    expect(saved.map(item => item.text).sort()).toEqual(texts);
    expect(saved.map(item => item.ts).sort()).toEqual([ts, ts + 1]);
    const ids = saved.map(item => item.meta.msgId).sort();
    expect(ids).toEqual([ts, ts + 1].map(t => ap.slice(0, 12) + ':' + t));
    const history = await a.evaluate(() => window.dbGetAll('messages'));
    expect(history.map(m => m.msgId).sort()).toEqual(ids);
    expect(history.some(m => m.dep || m.ack || m.failed)).toBe(false);
    await a.close();
    await ac.setOffline(false);
    await expect.poll(async () => (await readMessages(b)).map(m => m.text).sort(), { timeout: 20_000 }).toEqual(texts);
    await expect.poll(() => pending(other)).toEqual([]);
    expect((await readMessages(b)).map(m => m.msgId).sort()).toEqual(ids);
    await other.reload();
    await openChat(other, pass);
    for (const text of texts) await expect(other.locator('.msg.me', { hasText: text })).toHaveCount(1);
  } finally { await ac.close(); await bc.close(); }
});

for (const concurrent of [false, true]) test(`personal outbox shares a cooldown across tabs (second send ${concurrent ? 'before' : 'after'} 429)`, async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = (concurrent ? 187 : 181) + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const pass = await enableVault(a);
    const other = await ac.newPage();
    await other.goto('/');
    await openChat(other, pass);
    const pending = () => other.evaluate(async pub =>
      (await window.dbGetAll('settings')).find(row => Array.isArray(row?.[pub]))?.[pub] ?? [], bp);
    const hits = [];
    let limitedAt;
    await ac.route('**/api/sealed/send', async route => {
      const { to, envelope } = route.request().postDataJSON();
      if (to !== bp.slice(0, 12) || !(await pending()).some(item => item.ts === JSON.parse(envelope).ts)) return route.continue();
      hits.push({ envelope, at: Date.now() });
      if (hits.length === 1) {
        if (concurrent) await expect.poll(async () => (await pending()).length).toBe(2);
        limitedAt = Date.now();
        return route.fulfill({ status: 429, headers: concurrent ? { 'Retry-After': '18' } : {},
          json: { code: 'MAILBOX_RATE_LIMITED', retryAfter: concurrent ? 1 : 18 } });
      }
      return route.continue();
    });
    await send(a, 'first parcel');
    await expect.poll(() => hits.length).toBe(1);
    if (!concurrent) {
      await expect(a.locator('#b-msg-send')).toBeEnabled();
      await a.close();
    }
    await send(other, 'second parcel');
    await expect(other.locator('#b-msg-send')).toBeEnabled();
    await expect.poll(async () => (await pending()).filter(item => item.relayWait?.length && !item.attempts).length).toBe(2);
    if (concurrent) {
      await a.close();
      await other.reload();
      await openChat(other, pass);
    }
    await expect.poll(() => hits.length, { timeout: 35_000 }).toBeGreaterThan(1);
    expect(hits[1].at - limitedAt).toBeGreaterThanOrEqual(18_000);
    expect(hits[1].envelope).toBe(hits[0].envelope);
    await expect.poll(async () => (await readMessages(b)).map(m => m.text).sort(), { timeout: 25_000 })
      .toEqual(['first parcel', 'second parcel']);
    await expect.poll(pending).toEqual([]);
    expect(hits).toHaveLength(3);
  } finally { await ac.close(); await bc.close(); }
});

test('a vaulted personal outbox waits offline and resumes in the surviving tab without manual retry', async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = 193 + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'before disconnect');
    await expect(b.locator('#msg-messages')).toContainText('before disconnect', { timeout: 15_000 });
    const pass = await enableVault(a);
    const other = await ac.newPage();
    await other.goto('/');
    await openChat(other, pass);
    const pending = () => other.evaluate(async pub =>
      (await window.dbGetAll('settings')).find(row => Array.isArray(row?.[pub]))?.[pub] ?? [], bp);
    await ac.setOffline(true);
    await expect(a.locator('#offline-bar')).toHaveClass(/active/);
    for (const text of ['on the train', 'back soon']) {
      await send(a, text);
      await expect(a.locator('#b-msg-send')).toBeEnabled();
    }
    await expect.poll(async () => (await pending()).length).toBe(2);
    await a.close();
    // Cross two real retry ticks; the unit test advances through a full night.
    await other.waitForTimeout(11_000);
    const held = (await pending()).map(item => [item.text, item.attempts, !!item.failed]);
    await ac.setOffline(false);
    expect(held).toEqual([['on the train', 0, false], ['back soon', 0, false]]);
    await expect(other.locator('#offline-bar')).not.toHaveClass(/active/);
    await expect.poll(pending, { timeout: 12_000 }).toEqual([]);
    await expect.poll(async () => (await readMessages(b)).map(m => m.text).sort(), { timeout: 20_000 })
      .toEqual(['back soon', 'before disconnect', 'on the train']);
  } finally { await ac.close(); await bc.close(); }
});

test('a surviving vault tab takes over a manual retry of an already failed send', async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = 211 + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    await a.clock.install();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const pass = await enableVault(a);
    const pending = page => page.evaluate(async pub =>
      (await window.dbGetAll('settings')).find(row => Array.isArray(row?.[pub]))?.[pub] ?? [], bp);
    let blocked = true;
    const attempts = [];
    await ac.route('**/api/sealed/send', async route => {
      const { envelope } = route.request().postDataJSON();
      const target = attempts.length ? JSON.parse(attempts[0]).ts : (await pending(a))[0]?.ts;
      if (target !== JSON.parse(envelope).ts) return route.continue();
      attempts.push(envelope);
      if (!blocked) return route.continue();
      return route.fulfill({ status: 503, json: {} });
    });
    await send(a, 'please retry');
    await expect.poll(() => attempts.length).toBe(1);
    for (const [index, delay] of [5, 10, 20, 40].entries()) {
      await a.clock.fastForward((delay + 1) * 1000);
      // A tick can still be waiting for the previous 503 to commit to the vault.
      await expect.poll(async () => {
        if (attempts.length === index + 1) await a.clock.fastForward(5000);
        return attempts.length;
      }).toBe(index + 2);
    }
    const retry = page => page.locator('.msg.me', { hasText: 'please retry' }).locator('[data-action="retry-msg"]');
    await expect(retry(a)).toBeVisible();
    const other = await ac.newPage();
    await other.goto('/');
    await openChat(other, pass);
    await expect(retry(other)).toBeVisible();
    await ac.setOffline(true);
    await expect(a.locator('#offline-bar')).toHaveClass(/active/);
    await retry(a).click();
    await expect.poll(async () => (await pending(other))[0]).toMatchObject({ failed: false, attempts: 0 });
    await a.close();
    blocked = false;
    await ac.setOffline(false);
    await expect.poll(async () => (await pending(other)).length, { timeout: 12_000 }).toBe(0);
    await expect.poll(async () => (await readMessages(b)).map(m => m.text), { timeout: 15_000 }).toEqual(['please retry']);
    await expect(retry(other)).toHaveCount(0);
    expect(attempts).toHaveLength(6);
    expect(new Set(attempts).size).toBe(1);
  } finally { await ac.close(); await bc.close(); }
});

test('clearing history from another tab removes queued text and keeps future delivery working', async ({ browser }, testInfo) => {
  test.setTimeout(60_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = 186 + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const chat = '#msg-contacts .contact:not(.self-card)';
    let online = false;
    const deposits = [];
    await ac.route('**/api/sealed/send', route => {
      if (!online) return route.fulfill({ status: 503, json: {} });
      deposits.push(JSON.parse(route.request().postDataJSON().envelope).ts);
      return route.continue();
    });
    await send(a, 'private pending text');
    await expect.poll(async () => !!(await readOutbox(a))[bp]?.[0]?.wire, { timeout: 15_000 }).toBe(true);
    const [pending] = (await readOutbox(a))[bp];
    expect(JSON.parse(pending.env.payload).t).toBe('pkm');
    await expect(a.locator('#b-msg-send')).toBeEnabled();
    await a.locator('.msg.me').click({ button: 'right' });
    await a.getByRole('menuitem', { name: 'Reply', exact: true }).click();
    await expect(a.locator('.reply-preview')).toContainText('private pending text');
    await a.locator('#msg-input').fill('keep this draft');
    const other = await ac.newPage();
    await other.goto('/');
    await other.locator(chat).click();
    await expect(other.locator('#msg-messages')).toContainText('private pending text');
    await other.locator('#b-msg-clear').click();
    await other.locator('dialog[open] [value=ok]').click();
    await expect(other.locator('#msg-messages')).toBeEmpty();
    expect(await readMessages(a)).toEqual([]);
    expect((await readOutbox(a))[bp] || []).toEqual([]);
    await expect(a.locator('#msg-messages')).toBeEmpty();
    await expect(a.locator('.reply-preview')).toHaveCount(0);
    await expect(a.locator(chat)).not.toContainText('private pending text');
    await expect(a.locator('#msg-input')).toHaveValue('keep this draft');
    // The shared badge can still count independent profile updates.
    expect((await readSetting(a, 'retryQueue') || []).some(item => item.payload.ts === pending.ts)).toBe(false);
    await other.close();
    online = true;
    await a.reload();
    await a.locator(chat).click();
    await expect(a.locator('#msg-input')).toHaveValue('keep this draft');
    await expect(a.locator('.reply-preview')).toHaveCount(0);
    await send(a, 'new after clear');
    await expect(b.locator('#msg-messages')).toContainText('new after clear', { timeout: 15_000 });
    expect(deposits).not.toContain(pending.ts);
    expect((await readMessages(b)).map(m => m.text)).toEqual(['new after clear']);
    await expect.poll(async () => (await readOutbox(a))[bp] || []).toEqual([]);
  } finally { await ac.close(); await bc.close(); }
});

test('expiry of the first queued message does not strand the next one after reload', async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = 207 + 2 * testInfo.repeatEachIndex;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    let online = false;
    const deposits = [];
    await a.route('**/api/sealed/send', route => {
      if (!online) return route.fulfill({ status: 503, json: {} });
      deposits.push(JSON.parse(route.request().postDataJSON().envelope).ts);
      return route.continue();
    });
    const queue = async () => (await readOutbox(a))[bp] || [];
    for (const [i, body] of ['short lived', 'still current'].entries()) {
      await a.locator('#b-msg-timer').click();
      await expect(a.locator('#b-msg-timer')).toHaveText(i ? '5min' : '30s');
      await send(a, body);
      await expect.poll(async () => !!(await queue())[i]?.wire).toBe(true);
      await expect(a.locator('#b-msg-send')).toBeEnabled();
    }
    const [first, next] = await queue();
    expect(JSON.parse(first.env.payload).t).toBe('pkm');
    // Use wall time: on reload the relay clock corrects simulated jumps,
    // putting a retry scheduled during the jump back into the future.
    await expect.poll(async () => (await queue()).map(item => item.ts), { timeout: 45000 }).toEqual([next.ts]);
    await a.reload();
    online = true;
    await a.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect.poll(async () => (await queue()).length, { timeout: 45000 }).toBe(0);
    // Profile updates share this endpoint but have independent timestamps.
    expect(deposits.filter(ts => ts === first.ts || ts === next.ts)).toEqual([next.ts]);
    await expect(b.locator('#msg-messages')).toContainText('still current', { timeout: 15000 });
    expect(await readMessages(b)).toMatchObject([{ text: 'still current', msgId: next.meta.msgId, disappearAt: next.meta.disappearAt }]);
  } finally { await ac.close(); await bc.close(); }
});

for (const first of ['edit', 'delete']) test(`outbox recovery keeps only revised text after reload (first message: ${first})`, async ({ browser }) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ac = await context(first === 'edit' ? 244 : 246), bc = await context(first === 'edit' ? 245 : 247);
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await a.route('**/api/sealed/send', route => route.fulfill({ status: 503, json: {} }));
    const originals = first === 'edit' ? ['old address', 'cancel this'] : ['cancel this', 'old address'];
    for (const text of originals) {
      await send(a, text);
      await expect.poll(async () => !!(await readOutbox(a))[bp]?.find(item => item.text === text)?.wire).toBe(true);
      await expect(a.locator('#b-msg-send')).toBeEnabled();
    }
    const pending = (await readOutbox(a))[bp];
    expect(pending.map(item => item.text)).toEqual(originals);
    const rejected = new Set(pending.map(item => JSON.stringify(item.wire)));
    await edit(a, 'cancel this', 'also cancelled');
    const retries = async () => await readSetting(a, 'retryQueue') || [];
    await expect.poll(async () => (await retries()).some(item => item.edit)).toBe(true);
    rejected.add((await retries()).find(item => item.edit).wire);
    await remove(a, 'also cancelled');
    await expect(a.locator('#msg-messages')).toContainText('Message deleted');
    await edit(a, 'old address', 'new address');
    await expect(a.locator('#msg-messages')).toContainText('new address');
    await expect(a.locator('.msg.me', { hasText: 'new address' }).locator('.msg-status')).toBeVisible();
    await expect.poll(async () => (await readOutbox(a))[bp]?.map(item => item.text)).toEqual(['new address']);
    await a.reload();
    await a.locator('#msg-contacts .contact:not(.self-card)').click();
    const resent = [];
    await a.route('**/api/sealed/send', route => {
      if (rejected.has(route.request().postDataJSON().envelope)) resent.push('stale envelope');
      return route.continue();
    });
    await expect(b.locator('#msg-messages')).toContainText('new address', { timeout: 35_000 });
    await expect.poll(async () => (await retries()).length, { timeout: 30_000 }).toBe(0);
    await expect.poll(async () => (await readOutbox(a))[bp] || []).toEqual([]);
    expect(resent).toEqual([]);
    const rows = await readMessages(b);
    expect(rows.map(m => m.text)).not.toContain('cancel this');
    expect(rows.map(m => m.text)).not.toContain('old address');
    expect(rows.filter(m => m.text === 'new address')).toHaveLength(1);
    expect(rows.find(m => m.text === 'new address').msgId).toBe(pending.find(item => item.text === 'old address').meta.msgId);
  } finally { await ac.close(); await bc.close(); }
});

for (const unblock of [false, true]) test(`blocking a contact cancels a pending edit after reload and relay recovery (unblock: ${unblock})`, async ({ browser }) => {
  test.setTimeout(60_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ac = await context(unblock ? 218 : 216), bc = await context(unblock ? 219 : 217);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'original');
    await expect(b.locator('#msg-messages')).toContainText('original', { timeout: 15_000 });
    let recovered = false;
    const deposits = [];
    await ac.route('**/api/sealed/send', route => {
      if (!recovered) return route.fulfill({ status: 503, json: {} });
      deposits.push(route.request().postDataJSON().envelope);
      return route.continue();
    });
    await edit(a, 'original', 'private revision');
    const pending = async () => (await readSetting(a, 'retryQueue') || []).filter(item => item.edit);
    await expect.poll(async () => (await pending()).length).toBe(1);
    const [queued] = await pending();
    await send(a, 'private follow-up');
    await expect.poll(async () => (await readOutbox(a))[bp]?.some(item => !!item.wire)).toBe(true);
    const blocker = unblock ? await ac.newPage() : a;
    if (unblock) await blocker.goto(a.url());
    await blocker.locator('#msg-contacts .contact:not(.self-card)').click({ button: 'right' });
    await blocker.locator('.ctx-menu .ctx-item', { hasText: /^Block$/ }).click();
    await expect(blocker.locator('#msg-contacts .contact-blocked')).toBeVisible();
    await expect.poll(pending).toEqual([]);
    await expect.poll(async () => (await readOutbox(a))[bp] || []).toEqual([]);
    await expect(a.locator('#outbox-badge')).not.toHaveClass(/active/);
    if (unblock) {
      await blocker.locator('#msg-contacts .contact-blocked').click({ button: 'right' });
      await blocker.locator('.ctx-menu .ctx-item', { hasText: /^Unblock$/ }).click();
      await expect(blocker.locator('#msg-contacts .contact-blocked')).toHaveCount(0);
      await blocker.close();
    }
    recovered = true;
    await a.reload();
    await expect(a.locator('#msg-contacts .contact:not(.self-card)')).toBeVisible();
    if (unblock) {
      await a.locator('#msg-contacts .contact:not(.self-card)').click();
      await send(a, 'new after unblock');
      await expect(b.locator('#msg-messages')).toContainText('new after unblock', { timeout: 15_000 });
    } else {
      await expect(a.locator('#msg-contacts .contact-blocked')).toBeVisible();
      expect(deposits).toEqual([]);
    }
    expect(await pending()).toEqual([]);
    expect(deposits).not.toContain(queued.wire);
    await expect(b.locator('#msg-messages')).toContainText('original');
    await expect(b.locator('#msg-messages')).not.toContainText('private');
  } finally { await ac.close(); await bc.close(); }
});

for (const mode of ['block', 'vault rotation']) test(`a full relay queue keeps another chat’s edit and delete across reload (${mode})`, async ({ browser }) => {
  test.setTimeout(90_000);
  const ips = mode === 'block' ? [161, 162, 163] : [164, 165, 166];
  const contexts = await Promise.all(ips.map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    for (const ctx of contexts) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const [a, b, c] = await Promise.all(contexts.map(ctx => ctx.newPage()));
    const [ap, bp, cp] = await Promise.all([createIdentity(a, 'Alice'), createIdentity(b, 'Bob'), createIdentity(c, 'Carol')]);
    await addAndOpen(a, bp, 'Bob'); await addAndOpen(b, ap);
    for (const body of ['old address', 'private note']) {
      await send(a, body);
      await expect(b.locator('#msg-messages')).toContainText(body, { timeout: 15_000 });
    }
    await addAndOpen(a, cp, 'Carol'); await addAndOpen(c, ap);
    await send(a, 'busy conversation');
    await expect(c.locator('#msg-messages')).toContainText('busy conversation', { timeout: 15_000 });
    const pass = mode === 'vault rotation' && await enableVault(a, 'Carol');
    await contexts[0].setOffline(true);
    const id = await a.locator('.msg.me', { hasText: 'busy conversation' }).getAttribute('data-msgid');
    await a.evaluate(async id => {
      for (let i = 0; i < 50; i++) await window.toggleReaction(id, String.fromCodePoint(0x1f600 + i));
    }, id);
    const pending = async () => (await pendingSignals(a)).map(item => item.to);
    await expect.poll(async () => (await pending()).length).toBe(50);
    await openChat(a, undefined, 'Bob');
    await edit(a, 'old address', 'new address');
    await remove(a, 'private note');
    await expect.poll(async () => (await pending()).length).toBe(52);
    await contexts[0].setOffline(false);
    await a.reload();
    if (pass) await openChat(a, pass, 'Carol');
    await expect(a.locator('#msg-main')).toBeVisible();
    await expect.poll(async () => (await pending()).length).toBe(52);
    if (mode === 'block') {
      await a.locator('#msg-contacts .contact', { hasText: 'Carol' }).click({ button: 'right' });
      await a.locator('.ctx-menu .ctx-item', { hasText: /^Block$/ }).click();
      await expect.poll(pending).toEqual([bp.slice(0, 12), bp.slice(0, 12)]);
    }
    await expect(b.locator('#msg-messages')).toContainText('new address', { timeout: 25_000 });
    await expect(b.locator('#msg-messages')).toContainText('Message deleted', { timeout: 25_000 });
    if (mode === 'block') return await expect.poll(pending).toEqual([]);
    // Both chats made progress without waiting for Carol's entire backlog.
    await expect.poll(async () => (await pending()).includes(bp.slice(0, 12))).toBe(false);
    const remaining = await pending();
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.length).toBeLessThan(50);
    expect(new Set(remaining)).toEqual(new Set([cp.slice(0, 12)]));
  } finally { await Promise.all(contexts.map(ctx => ctx.close())); }
});

test('a throttled delete respects both relay cooldowns across vault reloads', async ({ browser }) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ac = await context(167), bc = await context(168);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'temporary address');
    await expect(b.locator('#msg-messages')).toContainText('temporary address', { timeout: 15_000 });
    const pass = await enableVault(a);
    const hits = [];
    let wire;
    await ac.route('**/api/sealed/send', route => {
      const envelope = route.request().postDataJSON().envelope;
      wire ??= envelope;
      if (envelope !== wire) return route.continue();
      hits.push(Date.now());
      if (hits.length === 1) return route.fulfill({ status: 429, headers: { 'Retry-After': '14' }, json: { code: 'RATE_LIMITED' } });
      if (hits.length === 2) return route.fulfill({ status: 429, json: { code: 'MAILBOX_RATE_LIMITED', retryAfter: 14 } });
      return route.continue();
    });
    await remove(a, 'temporary address');
    await expect.poll(async () => (await pendingSignals(a)).length).toBe(1);
    for (let round = 1; round <= 2; round++) {
      await a.reload();
      await openChat(a, pass);
      await expect.poll(() => hits.length, { timeout: 25_000 }).toBe(round + 1);
      expect(hits[round] - hits[round - 1]).toBeGreaterThanOrEqual(14_000);
      if (round === 1) await expect.poll(async () => (await pendingSignals(a))[0]?.attempts).toBe(0);
    }
    await expect(b.locator('#msg-messages')).toContainText('Message deleted', { timeout: 15_000 });
    await expect.poll(() => pendingSignals(a)).toEqual([]);
    expect(hits).toHaveLength(3);
  } finally { await ac.close(); await bc.close(); }
});

test('50 offline revisions do not crowd the final delete out of the relay queue', async ({ browser }) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ac = await context(159), bc = await context(160);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'revision 0');
    await expect(b.locator('#msg-messages')).toContainText('revision 0', { timeout: 15_000 });
    await ac.setOffline(true);
    let previous;
    for (let n = 1; n <= 50; n++) {
      await edit(a, 'revision ' + (n - 1), 'revision ' + n);
      await expect.poll(async () => {
        const id = (await pendingSignals(a)).at(-1)?.edit?.editId;
        if (!id || id === previous) return false;
        previous = id;
        return true;
      }, { intervals: [10, 50] }).toBe(true);
    }
    await remove(a, 'revision 50');
    await expect.poll(async () => (await pendingSignals(a)).map(item => !!item.edit)).toEqual([false]);
    await ac.setOffline(false);
    await a.reload();
    await expect(b.locator('#msg-messages')).toContainText('Message deleted', { timeout: 20_000 });
    await expect.poll(() => pendingSignals(a)).toEqual([]);
  } finally { await ac.close(); await bc.close(); }
});

for (const mode of ['reload', 'sender closes', 'vault sender closes']) test(`unconfirmed edits and deletes survive without replaying a superseded edit (${mode})`, async ({ browser }) => {
  test.setTimeout(90_000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const ip = mode === 'reload' ? 228 : mode === 'sender closes' ? 154 : 156;
  const ac = await context(ip), bc = await context(ip + 1);
  try {
    for (const ctx of [ac, bc]) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    for (const text of ['old address', 'private note']) {
      await send(a, text);
      await expect(b.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });
    }
    const originals = await readMessages(b);
    const pass = mode === 'vault sender closes' && await enableVault(a);
    const other = mode === 'reload' ? a : await ac.newPage();
    if (other !== a) {
      await other.goto('/');
      await openChat(other, pass);
      await expect(other.locator('#msg-messages')).toContainText('old address');
    }
    // Exercise handoff in both directions: to a follower and to the polling leader.
    const [sender, remaining] = pass ? [other, a] : [a, other];
    const refused = new Set(), accepted = [];
    let recovered = false;
    await ac.route('**/api/sealed/send', route => {
      const wire = route.request().postDataJSON().envelope;
      if (recovered) { accepted.push(wire); return route.continue(); }
      refused.add(wire);
      return route.fulfill({ json: { ok: true, dedup: true } });
    });
    await edit(sender, 'private note', 'withdrawn update');
    await expect.poll(() => refused.size).toBe(1);
    const [obsolete] = refused;
    await remove(sender, 'withdrawn update');
    await expect.poll(() => refused.size).toBe(2);
    await edit(sender, 'old address', 'correct address');
    await expect.poll(() => refused.size).toBe(3);
    const pending = async () => (await pendingSignals(remaining)).map(item => item.wire);
    const expected = [...refused].filter(wire => wire !== obsolete).sort();
    await expect.poll(async () => (await pending()).sort()).toEqual(expected);
    if (remaining !== sender) await sender.close();
    else { await a.reload(); await openChat(a); }
    recovered = true;
    await expect(b.locator('#msg-messages')).toContainText('Message deleted', { timeout: 35_000 });
    await expect(b.locator('#msg-messages')).toContainText('correct address', { timeout: 35_000 });
    await expect.poll(pending).toEqual([]);
    expect(accepted.sort()).toEqual(expected);
    const rows = await readMessages(b);
    expect(rows.filter(m => m.deleted && m.text === '').map(m => m.msgId))
      .toEqual([originals.find(m => m.text === 'private note').msgId]);
    expect(rows.filter(m => m.text === 'correct address').map(m => m.msgId))
      .toEqual([originals.find(m => m.text === 'old address').msgId]);
  } finally { await ac.close(); await bc.close(); }
});

test('sent replies follow edits and do not retain a deleted quote, even after reload', async ({ browser }) => {
  test.setTimeout(100_000);
  const ac = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.242' } });
  const bc = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.243' } });
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const original = 'private address', revised = 'updated address', answer = 'Thanks for the details';
    await send(a, original);
    await expect(b.locator('.msg.them')).toContainText(original, { timeout: 15_000 });
    await b.locator('.msg.them').dblclick();
    await expect(b.locator('.reply-preview')).toContainText(original);
    await send(b, answer);
    await expect(a.locator('.msg.them')).toContainText(answer, { timeout: 15_000 });
    const otherTab = await bc.newPage();
    await otherTab.goto('/');
    await otherTab.locator('#msg-contacts .contact:not(.self-card)').click();
    for (const page of [a, b, otherTab]) await expect(page.locator('.msg-quote')).toHaveText(original);
    await edit(a, original, revised);
    await expect(b.locator('.msg.them')).toContainText(revised, { timeout: 15_000 });
    for (const page of [a, b, otherTab]) await expect(page.locator('.msg-quote')).toHaveText(revised);
    await edit(b, answer, 'Thank you');
    await expect(a.locator('.msg.them')).toContainText('Thank you', { timeout: 15_000 });
    for (const page of [a, b, otherTab]) await expect(page.locator('.msg-quote')).toHaveText(revised);
    await remove(a, revised);
    await expect(b.locator('.msg.them')).toContainText('Message deleted', { timeout: 15_000 });
    for (const page of [a, b, otherTab]) await expect(page.locator('.msg-quote')).toHaveText('Message deleted');
    for (const page of [a, b]) {
      const rows = await readMessages(page);
      const reply = rows.find(m => m.text === 'Thank you');
      expect(reply.replyTo).toEqual({ msgId: rows.find(m => m.deleted).msgId });
      // Simulate an older client leaving an excerpt next to the sealed body.
      if (page === a) await page.evaluate(({ id, original }) => new Promise((resolve, reject) => {
        const req = indexedDB.open('breeze-messenger');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const tx = req.result.transaction('messages', 'readwrite');
          const store = tx.objectStore('messages'), get = store.get(id);
          get.onsuccess = () => {
            const record = get.result;
            record.replyTo.text = original;
            store.put(record);
          };
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => { req.result.close(); resolve(); };
        };
      }), { id: reply.msgId, original });
      await page.reload();
      await page.locator('#msg-contacts .contact:not(.self-card)').click();
      await expect(page.locator('#msg-messages')).toContainText('Thank you');
      await expect(page.locator('.msg-quote')).toHaveText('Message deleted');
      await expect.poll(async () => (await readMessages(page)).find(m => m.text === 'Thank you')?.replyTo,
        { timeout: 20_000 }).toEqual(reply.replyTo);
    }
  } finally { await ac.close(); await bc.close(); }
});

test('chat previews follow edits and deletion of the latest message on both sides, including after reload', async ({ browser }) => {
  test.setTimeout(90_000);
  const ac = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.239' } });
  const bc = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.240' } });
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const preview = page => page.locator('#msg-contacts .contact:not(.self-card) .preview');
    const listOnly = await bc.newPage();
    await listOnly.goto('/');
    await expect(preview(listOnly)).toHaveCount(1);
    const original = 'private appointment location', edited = 'corrected appointment location';
    await send(a, original);
    await expect(b.locator('.msg.them')).toContainText(original, { timeout: 15_000 });
    for (const page of [a, b]) await expect(preview(page)).toHaveText(original, { timeout: 8_000 });
    await edit(a, original, edited);
    await expect(b.locator('.msg.them')).toContainText(edited, { timeout: 15_000 });
    for (const page of [a, b, listOnly]) await expect(preview(page)).toHaveText(edited);
    await remove(a, edited);
    await expect(b.locator('.msg.them')).toContainText('Message deleted', { timeout: 15_000 });
    for (const page of [a, b, listOnly]) await expect(preview(page)).toHaveText('Message deleted');
    for (const page of [a, b]) {
      await page.reload();
      await expect(preview(page)).toHaveText('Message deleted');
    }
  } finally { await ac.close(); await bc.close(); }
});

test('message actions follow edits and stop using deleted text without reloading', async ({ browser }) => {
  test.setTimeout(90_000);
  const ac = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.237' } });
  const bc = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.238' } });
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    const original = 'before correction', edited = 'after correction';
    await send(a, original);
    const mine = a.locator('.msg.me').first(), theirs = b.locator('.msg.them').first();
    await expect(theirs).toContainText(original, { timeout: 15_000 });
    const otherTab = await bc.newPage();
    await otherTab.goto('/');
    await otherTab.locator('#msg-contacts .contact:not(.self-card)').click();
    const otherBubble = otherTab.locator('.msg.them').first();
    await expect(otherBubble).toContainText(original);
    await theirs.dblclick();
    await expect(b.locator('.reply-preview')).toContainText(original);
    await edit(a, original, edited);
    await expect(theirs).toContainText(edited, { timeout: 15_000 });
    await expect(otherBubble).toContainText(edited);
    await expect(b.locator('.reply-preview')).toContainText(edited);
    await b.evaluate(() => {
      navigator.clipboard.writeText = async text => { window.copied = text; };
    });
    await theirs.hover();
    await theirs.locator('.msg-copy').click();
    expect(await b.evaluate(() => window.copied)).toBe(edited);
    await mine.click({ button: 'right' });
    await a.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    const dialog = a.locator('dialog[open]');
    await expect(dialog.locator('.modal-input')).toHaveValue(edited);
    await dialog.locator('[value=cancel]').click();
    await theirs.click({ button: 'right' });
    await b.getByRole('menuitem', { name: 'Forward', exact: true }).click();
    await b.locator('#fwd-list input[type=checkbox]').check();
    await otherBubble.click({ button: 'right' });
    await otherTab.getByRole('menuitem', { name: 'Select', exact: true }).click();
    await expect(otherBubble).toHaveClass(/selected/);
    await otherBubble.click({ button: 'right' });
    await expect(otherTab.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await remove(a, edited);
    await expect(theirs).toContainText('Message deleted', { timeout: 15_000 });
    await expect(otherBubble).toContainText('Message deleted');
    await expect(otherTab.getByRole('menuitem')).toHaveCount(0);
    await expect(otherBubble).not.toHaveClass(/selected|selectable/);
    await b.locator('#fwd-send').click();
    await expect(b.locator('.toast-error').filter({ hasText: 'Forward failed' })).toBeVisible();
    await expect(b.locator('.reply-preview')).toHaveCount(0);
    for (const [page, bubble] of [[a, mine], [b, theirs]]) {
      await expect(bubble.locator('.msg-copy')).toHaveCount(0);
      await bubble.click({ button: 'right' });
      await expect(page.getByRole('menuitem')).toHaveCount(0);
      await page.keyboard.press('Escape');
    }
    await theirs.dblclick();
    await expect(b.locator('.reply-preview')).toHaveCount(0);
    expect((await readMessages(b)).filter(m => m.forwarded)).toHaveLength(0);
  } finally { await ac.close(); await bc.close(); }
});

async function withDirectPair(browser, baseURL, firstIP, run) {
  test.setTimeout(90_000);
  const contexts = [];
  try {
    for (const ip of [firstIP, firstIP + 1]) {
      const context = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
      contexts.push(context);
      await context.grantPermissions(['local-network-access'], { origin: baseURL });
    }
    const a = await contexts[0].newPage(), b = await contexts[1].newPage();
    const ap = await createIdentity(a, 'Direct Alice'), bp = await createIdentity(b, 'Direct Bob');
    await enableDirectConnections(a); await enableDirectConnections(b);
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    for (const page of [a, b]) await expect(page.locator('#msg-conv-status')).toContainText('Direct', { timeout: 30_000 });
    await run(a, b, bp);
  } finally { await Promise.all(contexts.map(c => c.close())); }
}

test('unacknowledged direct sends retry only the current text after relay recovery', async ({ browser, baseURL }) => {
  await withDirectPair(browser, baseURL, 248, async (a, b, bp) => {
    await send(a, 'ready');
    await expect(b.locator('#msg-messages')).toContainText('ready');
    await expect(a.locator('#b-msg-send')).toBeEnabled();
    const dropDirect = () => {
      const send = RTCDataChannel.prototype.send;
      window.dropped = [];
      RTCDataChannel.prototype.send = function(data) {
        const frame = typeof data === 'string' && data.startsWith('{') && JSON.parse(data);
        if (frame?.type === 'msg') return void window.dropped.push(frame.ts);
        if (frame?.type !== 'mutation') return send.call(this, data);
      };
    };
    await a.evaluate(dropDirect);
    await a.addInitScript(dropDirect);
    const blocked = new Set(), retries = [];
    let restored = false;
    await a.route('**/api/sealed/send', route => {
      const wire = route.request().postDataJSON().envelope;
      if (!restored) {
        blocked.add(wire);
        return route.fulfill({ status: 503, json: {} });
      }
      retries.push(wire);
      return route.continue();
    });
    for (const text of ['obsolete address', 'private address']) {
      await send(a, text);
      await expect.poll(async () => {
        const record = (await readMessages(a)).find(m => m.text === text);
        return record && [...blocked].some(wire => JSON.parse(wire).ts === record.ts);
      }, { timeout: 12_000 }).toBe(true);
      await expect(a.locator('#b-msg-send')).toBeEnabled({ timeout: 10_000 });
    }
    const obsolete = new Set(blocked);
    const originals = (await readMessages(a)).filter(m => m.text.endsWith('address'));
    const timestamps = originals.map(m => m.ts);
    expect(timestamps).toHaveLength(2);
    expect(await a.evaluate(() => [...new Set(window.dropped)])).toEqual(timestamps);
    await remove(a, 'private address');
    await edit(a, 'obsolete address', 'current address');
    await expect(a.locator('#msg-messages')).toContainText('current address');
    await a.reload();
    await a.locator('#msg-contacts .contact:not(.self-card)').click();
    restored = true;
    await expect.poll(async () => (await readSetting(a, 'retryQueue') || []).length, { timeout: 35_000 }).toBe(0);
    await expect.poll(async () => (await readOutbox(a))[bp] || [], { timeout: 25_000 }).toEqual([]);
    const resent = retries.filter(wire => timestamps.includes(JSON.parse(wire).ts));
    expect(resent.filter(wire => obsolete.has(wire))).toEqual([]);
    expect(resent).toHaveLength(1);
    await expect(b.locator('#msg-messages')).toContainText('current address', { timeout: 25_000 });
    const received = (await readMessages(b)).filter(m => timestamps.includes(m.ts));
    expect(received.map(m => m.text)).toEqual(['current address']);
    expect(received[0].msgId).toBe(originals.find(m => m.text === 'obsolete address').msgId);
  });
});

test('direct edits and deletes persist with the relay unavailable', async ({ browser, baseURL }) => {
  await exerciseDirectMutations(browser, baseURL, false);
});

test('edits and deletes fall back to the relay when the peer ignores mutation frames', async ({ browser, baseURL }) => {
  await exerciseDirectMutations(browser, baseURL, true);
});

async function exerciseDirectMutations(browser, baseURL, legacy) {
  await withDirectPair(browser, baseURL, legacy ? 235 : 233, async (a, b) => {
    await send(a, 'direct original');
    await expect(b.locator('#msg-messages')).toContainText('direct original');
    const { msgId } = (await readMessages(b)).find(m => m.text === 'direct original');
    if (!legacy) await a.route('**/api/**', route => route.abort('failed'));
    await a.evaluate(drop => {
      const send = RTCDataChannel.prototype.send;
      window.mutations = [];
      RTCDataChannel.prototype.send = function(data) {
        const frame = typeof data === 'string' && data.startsWith('{') && JSON.parse(data);
        if (frame?.type === 'mutation') {
          window.mutations.push(frame);
          if (drop) return;
        }
        return send.call(this, data);
      };
    }, legacy);
    const timeout = legacy ? 20_000 : 5_000;
    await edit(a, 'direct original', 'direct replacement');
    await expect(b.locator('#msg-messages')).toContainText('direct replacement', { timeout });
    await remove(a, 'direct replacement');
    await expect(b.locator('#msg-messages')).toContainText('Message deleted', { timeout });
    const frames = await a.evaluate(() => window.mutations);
    expect(frames).toHaveLength(2);
    expect(frames[0].id).not.toBe(frames[1].id);
    expect(JSON.stringify(frames)).not.toContain('direct replacement');
    await b.reload();
    await b.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect(b.locator('#msg-messages')).toContainText('Message deleted');
    expect((await readMessages(b)).find(m => m.msgId === msgId)).toMatchObject({ deleted: true, text: '' });
  });
}

test('an authenticated contact cannot edit our bubble or another conversation through the relay', async ({ browser }) => {
  test.setTimeout(90_000);
  const ac = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.231' } });
  const bc = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.232' } });
  try {
    const a = await ac.newPage(), b = await bc.newPage();
    const ap = await createIdentity(a, 'Alice'), bp = await createIdentity(b, 'Bob');
    await addAndOpen(a, bp); await addAndOpen(b, ap);
    await send(a, 'Alice original');
    await expect(b.locator('#msg-messages')).toContainText('Alice original', { timeout: 15_000 });
    await send(b, 'Bob original');
    await expect(a.locator('#msg-messages')).toContainText('Bob original', { timeout: 15_000 });
    const own = (await readMessages(b)).find(m => m.mine && m.text === 'Bob original');
    const foreignId = ap.slice(0, 12) + ':1234';
    await b.evaluate(({ id }) => new Promise((resolve, reject) => {
      const r = indexedDB.open('breeze-messenger');
      r.onsuccess = () => {
        const db = r.result, tx = db.transaction('messages', 'readwrite');
        tx.objectStore('messages').put({ msgId: id, contactId: 'another-contact', mine: false, ts: 1234, text: 'Foreign original' });
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
      r.onerror = () => reject(r.error);
    }), { id: foreignId });
    // Corrupt only the sender's mutation target, before the real session encrypts it.
    await a.evaluate(() => {
      const stringify = JSON.stringify;
      JSON.stringify = function(value, ...args) {
        if (window.__mutationTarget && value?.type === 'edit' && value.msgId) {
          value = { ...value, msgId: window.__mutationTarget };
        }
        return stringify.call(this, value, ...args);
      };
    });
    let previous = 'Alice original';
    for (const [id, text] of [[own.msgId, 'forged own'], [foreignId, 'forged foreign']]) {
      await a.evaluate(target => { window.__mutationTarget = target; }, id);
      const deposited = a.waitForResponse(r => r.url().endsWith('/api/sealed/send') && r.request().method() === 'POST');
      await edit(a, previous, text);
      expect((await deposited).ok()).toBe(true);
      await a.evaluate(() => { window.__mutationTarget = null; });
      const marker = text + ' authorized';
      await edit(a, text, marker);
      await expect(b.locator('#msg-messages')).toContainText(marker, { timeout: 20_000 });
      await expect(b.locator('#msg-messages .msg.me')).toContainText('Bob original');
      const records = await readMessages(b);
      expect(records.find(m => m.msgId === own.msgId).text).toBe('Bob original');
      expect(records.find(m => m.msgId === foreignId).text).toBe('Foreign original');
      previous = marker;
    }
    await b.reload();
    await b.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect(b.locator('#msg-messages')).toContainText(previous);
    await expect(b.locator('#msg-messages .msg.me')).toContainText('Bob original');
    expect((await readMessages(b)).find(m => m.msgId === foreignId).text).toBe('Foreign original');
    await a.route('**/api/sealed/send', route => route.fulfill({ json: { ack: false } }));
    await remove(a, previous);
    await expect(a.locator('.toast-error', { hasText: 'Delete: Send failed' })).toBeVisible();
    await expect(b.locator('#msg-messages')).toContainText(previous);
  } finally { await ac.close(); await bc.close(); }
});
