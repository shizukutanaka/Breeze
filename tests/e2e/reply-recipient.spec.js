import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

async function add(page, pub, name) {
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  const link = new URL('/', page.url()); link.searchParams.set('add', pub); link.searchParams.set('name', name);
  await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
}
const row = (page, name) => page.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: name });
async function send(page, text) {
  await page.locator('#msg-input').fill(text); await page.locator('#b-msg-send').click();
}

test('an active reply survives a reload without switching chats; cancel and send stay cleared', async ({ browser }) => {
  test.setTimeout(60_000);
  const contexts = await Promise.all([223, 224].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob');
    await add(alice, bp, 'Bob'); await add(bob, ap, 'Alice');
    await row(alice, 'Bob').click(); await row(bob, 'Alice').click();
    const input = alice.locator('#msg-input'), quote = alice.locator('.reply-preview');
    const reopen = async () => { await alice.reload(); await row(alice, 'Bob').click(); };
    await send(bob, 'Leave at noon?');
    await alice.locator('.msg.them', { hasText: 'Leave at noon?' }).dblclick({ timeout: 15000 });
    await expect(quote).toContainText('Leave at noon?');
    const draft = '  First line\nSecond line ';
    await input.fill(draft);
    await reopen();
    await expect(input).toHaveValue(draft);
    await expect(quote).toContainText('Leave at noon?');
    await quote.locator('[data-action="close-reply"]').click();
    await input.fill('A newer draft');
    const records = () => alice.evaluate(() => Object.keys(localStorage)
      .filter(k => k.startsWith('brz-draft:')).map(k => JSON.parse(localStorage.getItem(k))));
    await expect.poll(records).toEqual([{ text: 'A newer draft' }]);
    await input.fill('/help');
    await row(alice, 'Bob').click();
    await expect(input).toHaveValue('/help');
    expect(await records()).toEqual([{ text: 'A newer draft' }]);
    await input.fill('');
    await reopen();
    await expect(input).toHaveValue('');
    await expect(quote).toHaveCount(0);
    await input.fill('Confirmed');
    await expect.poll(records).toEqual([{ text: 'Confirmed' }]);
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('.msg.them')).toContainText('Confirmed', { timeout: 15000 });
    await reopen();
    await expect(input).toHaveValue('');
    expect(await records()).toEqual([]);
  } finally { for (const c of contexts) await c.close(); }
});

async function addContact(page, name) {
  const pub = await page.evaluate(async () => {
    const keys = await crypto.subtle.generateKey('X25519', true, ['deriveBits']);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))));
  });
  await add(page, pub, name);
}

test('a group mention cannot move private text into a different chat via Tab or a stale click', async ({ page }) => {
  await createIdentity(page, 'Alice');
  await addContact(page, 'Bob');
  await openAddContact(page, 'group');
  const form = page.locator('dialog[open] .add-form-group');
  await form.locator('.modal-input').fill('Team');
  await form.locator('button.btn-g').click();
  await page.locator('dialog[aria-labelledby] .modal-input').fill('1');
  await page.locator('dialog[aria-labelledby] [value="ok"]').click();
  await expect(page.locator('#msg-conv-name')).toContainText('Team');
  await addContact(page, 'Carol');
  const input = page.locator('#msg-input'), option = page.locator('#mention-picker .mention-item');
  await row(page, 'Carol').click();
  await input.fill('Only for Carol');
  await row(page, 'Team').click();
  await input.fill('Team secret @B');
  await expect(option).toHaveText('Bob');
  const stale = await option.elementHandle();
  await row(page, 'Carol').click();
  await input.press('Tab');
  await expect(input).toHaveValue('Only for Carol');
  await expect(option).toHaveCount(0);
  await stale.evaluate(el => el.click());
  await expect(input).toHaveValue('Only for Carol');
  await row(page, 'Team').click();
  await expect(input).toHaveValue('Team secret @B');
  await input.fill('Team secret @Bo');
  await input.press('Tab');
  await expect(input).toHaveValue('Team secret @Bob ');
  await page.reload();
  await row(page, 'Carol').click();
  await expect(input).toHaveValue('Only for Carol');
  await row(page, 'Team').click();
  await expect(input).toHaveValue('Team secret @Bob ');
  await input.fill('New post @B');
  await expect(option).toBeVisible();
  await page.locator('#b-msg-send').click();
  await expect(option).toHaveCount(0);
  await input.press('Tab');
  await expect(input).toHaveValue('');
});

test('command suggestions cannot replace another conversation draft', async ({ page }) => {
  await createIdentity(page, 'Alice');
  for (const name of ['Bob', 'Carol']) await addContact(page, name);
  const input = page.locator('#msg-input'), option = page.locator('#slash-picker [data-cmd="/help"]');
  await row(page, 'Carol').click();
  await input.fill('Only for Carol');
  await row(page, 'Bob').click();
  await input.fill('/he');
  await expect(option).toBeVisible();
  const stale = await option.elementHandle();
  await row(page, 'Carol').click();
  await input.press('Tab');
  await expect(input).toHaveValue('Only for Carol');
  await expect(option).toHaveCount(0);
  await stale.evaluate(el => el.click());
  await expect(input).toHaveValue('Only for Carol');
  await input.fill('/he');
  await input.press('Escape');
  await expect(option).toHaveCount(0);
  await expect(input).toHaveValue('/he');
  await input.fill('/hel');
  await input.press('Tab');
  await expect(input).toHaveValue('/help ');
});

test('deleting the open chat never hands its draft to the next contact', async ({ page }) => {
  await createIdentity(page, 'Alice');
  for (const name of ['Bob', 'Carol']) await addContact(page, name);
  const input = page.locator('#msg-input');
  await row(page, 'Bob').click();
  await input.fill('Only for Bob');
  await row(page, 'Carol').click();
  await input.fill('Only for Carol');
  await row(page, 'Bob').click();
  await expect(input).toHaveValue('Only for Bob');
  await row(page, 'Bob').click({ button: 'right' });
  await page.locator('.ctx-menu .ctx-item', { hasText: /^Delete$/ }).click();
  await page.locator('dialog[aria-labelledby] [value="ok"]').click();
  await expect(row(page, 'Bob')).toHaveCount(0);
  await row(page, 'Carol').click();
  await expect(input).toHaveValue('Only for Carol');
  expect(await page.evaluate(() => Object.values(localStorage).join(' '))).not.toContain('Only for Bob');
});

test('two tabs keep independent drafts and quotes after switching and reloading', async ({ browser }) => {
  const contexts = await Promise.all([220, 221, 222].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob'), cp = await createIdentity(carol, 'Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol');
    for (const peer of [bob, carol]) {
      await add(peer, ap, 'Alice'); await row(peer, 'Alice').click();
    }
    await row(alice, 'Bob').click();
    await send(bob, 'Question from Bob');
    await expect(alice.locator('.msg.them')).toContainText('Question from Bob', { timeout: 15000 });
    await row(alice, 'Carol').click();
    await send(carol, 'Question from Carol');
    await expect(alice.locator('.msg.them')).toContainText('Question from Carol', { timeout: 15000 });
    const second = await contexts[0].newPage();
    await second.goto('/');
    await row(second, 'Bob').click();
    for (const [tab, name] of [[alice, 'Carol'], [second, 'Bob']]) {
      await tab.locator('.msg.them', { hasText: 'Question from ' + name }).dblclick();
      await expect(tab.locator('.reply-preview')).toContainText('Question from ' + name);
      await tab.locator('#msg-input').fill('Answer for ' + name);
    }
    await row(alice, 'Bob').click();
    await row(second, 'Carol').click();
    await alice.reload();
    for (const name of ['Carol', 'Bob']) {
      await row(alice, name).click();
      await expect(alice.locator('#msg-input')).toHaveValue('Answer for ' + name);
      await expect(alice.locator('.reply-preview')).toContainText('Question from ' + name);
    }
    await expect(second.locator('#msg-input')).toHaveValue('Answer for Carol');
    await expect(second.locator('.reply-preview')).toContainText('Question from Carol');
  } finally { for (const c of contexts) await c.close(); }
});

test('smart replies stay in their original chat and never replace a draft', async ({ browser }) => {
  const contexts = await Promise.all([225, 226, 227].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob'), cp = await createIdentity(carol, 'Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol');
    await add(bob, ap, 'Alice'); await add(carol, ap, 'Alice');
    await row(bob, 'Alice').click(); await row(carol, 'Alice').click();
    const input = alice.locator('#msg-input'), bar = alice.locator('#smart-reply-bar');
    await input.fill('Carol draft');
    await row(alice, 'Bob').click();
    await input.fill('Bob draft');
    await send(bob, 'When are we meeting?');
    const chip = bar.locator('button').first();
    await expect(chip).toBeVisible({ timeout: 15000 });
    const oldChip = await chip.elementHandle();
    await row(alice, 'Carol').click();
    await expect(input).toHaveValue('Carol draft');
    await expect(bar).toBeHidden();
    await oldChip.evaluate(el => el.click());
    await expect(input).toHaveValue('Carol draft');
    await row(alice, 'Bob').click();
    await expect(input).toHaveValue('Bob draft');
    await oldChip.evaluate(el => el.click());
    await send(bob, 'How are you?');
    await expect(chip).toBeVisible({ timeout: 15000 });
    await alice.locator('.msg.them', { hasText: 'When are we meeting?' }).dblclick();
    await expect(alice.locator('.reply-preview')).toContainText('When are we meeting?');
    const answer = await chip.textContent();
    await chip.click();
    await expect(bob.locator('.msg.them')).toContainText(answer, { timeout: 15000 });
    await expect(bob.locator('.msg-quote')).toHaveCount(0);
    await expect(alice.locator('.reply-preview')).toContainText('When are we meeting?');
    await expect(input).toHaveValue('Bob draft');
    await row(alice, 'Carol').click();
    await expect(input).toHaveValue('Carol draft');
    expect((await readMessages(alice)).filter(m => m.mine).map(m => m.text)).toEqual([answer]);
    expect(await readMessages(carol)).toEqual([]);
  } finally { for (const c of contexts) await c.close(); }
});

test('a safety acknowledgement quotes the card without taking an unrelated draft', async ({ browser }) => {
  const contexts = await Promise.all([223, 224].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob');
    await add(alice, bp, 'Bob'); await add(bob, ap, 'Alice');
    await row(alice, 'Bob').click(); await row(bob, 'Alice').click();
    await alice.locator('#msg-input').fill('private draft');
    await bob.locator('#b-msg-safety').click();
    await bob.locator('dialog[open] .safety-actions [value="safe"]').click();
    const ack = alice.locator('.safety-ack');
    await expect(ack).toBeVisible({ timeout: 15000 });
    const id = await ack.getAttribute('data-msgid');
    await ack.click();
    await expect(bob.locator('.msg.them')).toContainText("glad you're safe", { timeout: 15000 });
    expect((await readMessages(bob)).find(m => !m.mine)?.replyTo?.msgId).toBe(id);
    await expect(alice.locator('#msg-input')).toHaveValue('private draft');
  } finally { for (const c of contexts) await c.close(); }
});

test('a chat switch immediately isolates drafts even while a send is being verified', async ({ browser }) => {
  const contexts = await Promise.all([231, 232, 233].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  })));
  try {
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob'), cp = await createIdentity(carol, 'Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol');
    await add(bob, ap, 'Alice'); await row(bob, 'Alice').click();
    const input = alice.locator('#msg-input');
    await row(alice, 'Carol').click();
    await input.fill('private to Carol');
    await row(alice, 'Bob').click();
    await expect(input).toHaveValue('');
    await input.fill('send to Bob');
    const switchedDraft = await row(alice, 'Carol').evaluate(contact => {
      document.querySelector('#b-msg-send').click();
      const composer = document.querySelector('#msg-input');
      composer.value = 'next Bob draft';
      contact.click();
      return composer.value;
    });
    expect(switchedDraft).toBe('private to Carol');
    await expect(bob.locator('.msg.them')).toContainText('send to Bob', { timeout: 15_000 });
    await expect(input).toHaveValue('private to Carol');
    await row(alice, 'Bob').click();
    await expect(input).toHaveValue('next Bob draft');
    expect((await readMessages(alice)).filter(m => m.mine).map(m => m.text)).toEqual(['send to Bob']);
  } finally { for (const c of contexts) await c.close(); }
});

test('reply quotes cannot follow the composer into a different chat', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = [];
  try {
    for (const n of [239, 240, 241]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      let replying = false;
      window.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.id === 'msg-input' && event.target.value.startsWith('/reply ')) {
          replying = true;
        }
      }, true);
      window.addEventListener('keydown', () => { replying = false; });
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function(...args) {
        const request = getAll.apply(this, args);
        if (!replying || this.name !== 'contact' || this.objectStore.name !== 'messages' || args[0] !== window.holdReplyLookup) return request;
        window.holdReplyLookup = null;
        return new Proxy(request, {
          get: (target, key) => Reflect.get(target, key, target),
          set(target, key, value) {
            if (key === 'onsuccess') {
              target.onsuccess = event => { window.replyLookupReady = true; window.releaseReplyLookup = () => value.call(target, event); };
            } else Reflect.set(target, key, value);
            return true;
          },
        });
      };
    });
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob'), cp = await createIdentity(carol, 'Carol');
    await add(alice, bp, 'Bob'); await add(alice, cp, 'Carol');
    await add(bob, ap, 'Alice'); await add(carol, ap, 'Alice');
    await row(alice, 'Bob').click(); await row(bob, 'Alice').click(); await row(carol, 'Alice').click();
    await send(bob, 'Bob private medical result');
    await expect(alice.locator('#msg-messages')).toContainText('Bob private medical result', { timeout: 20_000 });
    const original = () => alice.locator('#msg-messages .msg.them', { hasText: 'Bob private medical result' });
    await original().click({ button: 'right' });
    await alice.locator('.ctx-menu .ctx-item').filter({ hasText: /^Reply$/ }).click();
    await expect(alice.locator('.reply-preview')).toContainText('Bob private medical result');
    await send(alice, 'Acknowledged Bob');
    await expect(bob.locator('.msg-quote')).toContainText('Bob private medical result', { timeout: 20_000 });
    await original().dblclick();
    await expect(alice.locator('.reply-preview')).toContainText('Bob private medical result');
    await row(alice, 'Carol').click();
    await expect(alice.locator('.reply-preview')).toHaveCount(0);
    await send(alice, 'Hello Carol');
    await expect(carol.locator('#msg-messages')).toContainText('Hello Carol', { timeout: 20_000 });
    const record = (await readMessages(carol)).find(m => m.text === 'Hello Carol');
    expect(record.replyTo).toBeUndefined();
    await expect(carol.locator('.msg-quote')).toHaveCount(0);
    await row(alice, 'Bob').click();
    await alice.locator('#msg-input').fill('/reply answer that must not reach Carol');
    await alice.evaluate(id => { window.holdReplyLookup = id; }, bp.slice(0, 12));
    await alice.locator('#msg-input').press('Enter');
    await expect.poll(() => alice.evaluate(() => !!window.replyLookupReady)).toBe(true);
    await row(alice, 'Carol').click(); await alice.locator('#msg-input').fill('Carol draft remains');
    await alice.evaluate(() => window.releaseReplyLookup());
    await expect(alice.locator('.toast-error')).toBeVisible();
    await expect(alice.locator('#msg-input')).toHaveValue('Carol draft remains');
    expect((await readMessages(alice)).filter(m => m.mine && m.contactId === cp.slice(0, 12)).map(m => m.text)).toEqual(['Hello Carol']);
    await row(alice, 'Bob').click(); await alice.locator('#msg-input').fill('/reply Thanks Bob');
    await alice.locator('#msg-input').press('Enter');
    await expect(bob.locator('#msg-messages')).toContainText('Thanks Bob', { timeout: 20_000 });
    const messages = await readMessages(bob);
    expect(messages.find(m => m.text === 'Thanks Bob').replyTo).toEqual({ msgId: messages.find(m => m.text === 'Bob private medical result').msgId });
    await expect(bob.locator('.msg.them', { hasText: 'Thanks Bob' }).locator('.msg-quote')).toHaveText('Bob private medical result');
  } finally { for (const c of contexts) await c.close(); }
});
