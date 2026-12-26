// Slash commands are routed by a keydown listener on #msg-input, so pressing Enter runs
// them and never puts them on the wire — its sibling handler explicitly skips
// sendMessage() for '/' text, with a comment noting an E2E once found commands being
// "sent as literal text first". That fix only ever covered Enter. The send button — the
// big ↑ a beginner reaches for, and the only affordance on a touch keyboard that does not
// also insert a newline — called sendMessage() directly, so clicking it TRANSMITTED the
// command to the contact as an ordinary encrypted chat message.
//
// The privacy consequence is worse than the lost command: '/note <private note about this
// contact>' goes to that contact, '/searchall <query>' ships the query, and '/drop
// <secret>' — a feature that exists so a secret does NOT sit in a chat log — puts it
// straight into one. So this asserts the peer's own database, not just the sender's UI.
import { test, expect } from '@playwright/test';
import { createIdentity, readMessages, openAddContact } from './helpers.mjs';


// readMessages opens the at-rest-sealed bodies (D23) — raw `rec.text` is '' for every
// stored message, which would make the "never received /help" assertions below vacuous.
const messageTexts = async (page) => (await readMessages(page)).map((m) => (m.text || '').trim());

async function seedSearchHistory(page) {
  await createIdentity(page, 'Search owner');
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('breeze-messenger');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['contacts', 'messages'], 'readwrite');
    for (const name of ['Bob', 'Carol']) {
      const pubB64 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const id = pubB64.slice(0, 12);
      tx.objectStore('contacts').put({ id, pubB64, name });
      const count = name === 'Bob' ? 51 : 1;
      for (let i = 0; i < count; i++) tx.objectStore('messages').put({
        msgId: name + i, contactId: id, text: name + ' private ' + i, mine: true, ts: Date.now() - count + i,
        pinned: name === 'Bob' && i === 1, bookmarked: name === 'Carol',
      });
    }
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
    const contacts = await window.dbGetAll('contacts');
    window.openChat = name => window.openConversation(contacts.find(c => c.name === name));
  });
}

// Hold one completed history read, without blocking other IndexedDB requests.
async function holdBobRead(page, count) {
  await page.evaluate(count => {
    const open = window._msgOpenAll;
    const gate = new Promise(resolve => { window.releaseRead = resolve; });
    window.readHeld = new Promise(held => {
      window._msgOpenAll = async (...args) => {
        const rows = await open(...args);
        if (rows.length === count && rows.some(m => m.msgId === 'Bob50')) {
          window._msgOpenAll = open;
          held();
          await gate;
        }
        return rows;
      };
    });
  }, count);
}

async function runCommand(page, command) {
  await page.locator('#msg-input').fill(command);
  await page.locator('#msg-input').press('Enter');
}

test('an aborted history clear rolls back without repeating the deletion outside the lock', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await page.evaluate(() => {
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function(key) {
      const req = remove.call(this, key);
      if (this.name === 'messages' && key === 'Bob0') {
        IDBObjectStore.prototype.delete = remove;
        req.onsuccess = () => this.transaction.abort();
      }
      return req;
    };
  });
  await runCommand(page, '/clear');
  await page.locator('dialog[open] [value=ok]').click();
  await expect(page.locator('.toast-error')).toBeVisible();
  await expect(page.locator('#msg-messages')).toContainText('Bob private');
  expect(await readMessages(page)).toHaveLength(52);
});

test('a cross-tab clear invalidates pending global results and preserves the other chat', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Carol'));
  const other = await page.context().newPage();
  await other.goto('/');
  await other.locator('#msg-contacts .contact', { hasText: 'Bob' }).click();
  await expect(other.locator('#msg-messages')).toContainText('Bob private');
  await holdBobRead(page, 52);
  await runCommand(page, '/searchall Bob');
  await page.evaluate(() => window.readHeld);
  await page.locator('#msg-input').fill('Carol draft');
  await runCommand(other, '/clear');
  await other.locator('dialog[open] [value=ok]').click();
  await expect(other.locator('#msg-messages')).toBeEmpty();
  await page.evaluate(async () => { window.releaseRead(); await window.dbGetAll('contacts'); });
  await expect(page.locator('#msg-messages')).toContainText('Carol private');
  await expect(page.locator('#msg-messages')).not.toContainText('Bob private');
  await expect(page.locator('#msg-input')).toHaveValue('Carol draft');
  expect((await readMessages(page)).map(m => m.msgId)).toEqual(['Carol0']);
});

test('a slow first page cannot replace newer global search results', async ({ page }) => {
  await seedSearchHistory(page);
  await holdBobRead(page, 50);
  await page.evaluate(() => { window.opening = window.openChat('Bob'); return window.readHeld; });
  await runCommand(page, '/searchall Carol');
  await expect(page.locator('.help-header')).toHaveText('Carol');
  await page.evaluate(() => { window.releaseRead(); return window.opening; });
  await expect(page.locator('.help-header')).toHaveText('Carol');
  await expect(page.locator('#msg-messages')).not.toContainText('Bob private');
});

test('paging an older message cannot prepend it in another chat', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await holdBobRead(page, 51);
  await page.evaluate(() => {
    window.older = window._ensureMsgRendered(window._getActiveContact().id, 'Bob0');
    return window.readHeld;
  });
  await page.evaluate(() => window.openChat('Carol'));
  await expect(page.locator('#msg-messages')).toContainText('Carol private');
  await expect(page.locator('#pin-banner')).toBeHidden();
  expect(await page.evaluate(async () => { window.releaseRead(); return await window.older === null; })).toBe(true);
  await expect(page.locator('#msg-messages')).not.toContainText('Bob private');
  await page.evaluate(() => window.openChat('Bob'));
  await page.evaluate(async () => { await window._ensureMsgRendered(window._getActiveContact().id, 'Bob0'); });
  await expect(page.locator('#msg-messages [data-msgid="Bob0"]')).toHaveCount(1);
});

test('a newer query wins even on the same contact, including empty results', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await holdBobRead(page, 52);
  await runCommand(page, '/searchall Bob');
  await page.evaluate(() => window.readHeld);
  await runCommand(page, '/searchall Carol');
  await expect(page.locator('.help-header')).toHaveText('Carol');
  await page.evaluate(async () => { window.releaseRead(); await window.dbGetAll('contacts'); });
  await expect(page.locator('.help-header')).toHaveText('Carol');
  await runCommand(page, '/searchall nonexistent');
  await expect(page.locator('#msg-messages .empty-state')).toContainText('nonexistent');
  await expect(page.locator('.help-header')).toHaveCount(0);
});

test('late contact search cannot overwrite another chat, pins or bookmarks', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await holdBobRead(page, 51);
  await runCommand(page, '/search Bob');
  await page.evaluate(() => window.readHeld);
  await page.evaluate(() => window.openChat('Carol'));
  await page.evaluate(async () => { window.releaseRead(); await window.dbGetAll('contacts'); });
  const box = page.locator('#msg-messages');
  await expect(box).toContainText('Carol private');
  await expect(box).not.toContainText('Bob private');
  await page.evaluate(() => window.openChat('Bob'));
  await runCommand(page, '/pins');
  await expect(box.locator('.msg')).toHaveCount(1);
  await expect(box).toContainText('Bob private 1');
  await runCommand(page, '/bookmarks');
  await expect(box).toContainText('Carol private');
  await expect(box).not.toContainText('Bob private');
});

test('switching chats dismisses a pending in-chat search and forgets its text', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await holdBobRead(page, 51);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('Bob private');
  await page.evaluate(() => window.readHeld);
  await page.evaluate(() => window.openChat('Carol'));
  await page.evaluate(async () => { window.releaseRead(); await window.dbGetAll('contacts'); });
  await expect(page.locator('#search-bar')).toBeHidden();
  await expect(page.locator('#search-chat-input')).toHaveValue('');
  await expect(page.locator('#msg-messages')).toContainText('Carol private');
  await expect(page.locator('#msg-messages .highlight-mark')).toHaveCount(0);
});

test('clearing history invalidates an in-flight older page', async ({ page }) => {
  await seedSearchHistory(page);
  await page.evaluate(() => window.openChat('Bob'));
  await holdBobRead(page, 51);
  await page.evaluate(() => {
    window.older = window._ensureMsgRendered(window._getActiveContact().id, 'Bob0');
    return window.readHeld;
  });
  await runCommand(page, '/clear');
  await page.locator('dialog[open] button[value="ok"]').click();
  await expect(page.locator('#msg-messages')).toBeEmpty();
  await page.evaluate(async () => { window.releaseRead(); await window.older; });
  await expect(page.locator('#msg-messages')).toBeEmpty();
  expect((await readMessages(page)).map(m => m.msgId)).toEqual(['Carol0']);
});

async function trustSender(page, pub) {
  await openAddContact(page);
  const form = page.locator('dialog[open] .add-form-contact');
  await form.locator('.modal-input').fill(pub);
  await form.locator('button.btn-g').click();
  await expect(form).toBeHidden();
}

test('clicking send on a slash command runs it instead of messaging it to the contact', async ({ browser }) => {
  const ctxA = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.84' } });
  const ctxB = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.85' } });
  const A = await ctxA.newPage(), B = await ctxB.newPage();

  const pubA = await createIdentity(A, 'Sender');
  const pubB = await createIdentity(B, 'Receiver');
  await trustSender(B, pubA);

  await openAddContact(A);
  const dialog = A.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await A.locator('#msg-contacts .contact:not(.self-card)').click();
  await expect(A.locator('#msg-input-bar')).toBeVisible();

  // The obvious action: type a command, click the send button.
  await A.locator('#msg-input').fill('/help');
  await A.locator('#b-msg-send').click();

  // The command ran: /help renders its panel into the message list.
  await expect(A.locator('#msg-messages .cmd-panel, #msg-messages .cmd-panel-mono').first()).toBeVisible();
  await expect(A.locator('#msg-input')).toHaveValue('');

  // And nothing went out. Poll the receiver for longer than a delivery would take, then
  // assert its store never held the command text — the sender's own UI cannot show this.
  await B.waitForTimeout(9000);
  expect(await messageTexts(B), 'the contact never received the command as a message').not.toContain('/help');
  expect(await messageTexts(A), 'the sender did not store it as an outgoing message either').not.toContain('/help');

  await ctxA.close();
  await ctxB.close();
});

test('the send button still sends ordinary text that merely mentions a command', async ({ browser }) => {
  // Guard against over-correcting: only a LEADING slash is a command. Text containing a
  // slash anywhere else must still send, or the fix would silently eat real messages.
  const ctxA = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.86' } });
  const ctxB = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.87' } });
  const A = await ctxA.newPage(), B = await ctxB.newPage();

  const pubA = await createIdentity(A, 'Sender2');
  const pubB = await createIdentity(B, 'Receiver2');
  await trustSender(B, pubA);

  await openAddContact(A);
  const dialog = A.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await A.locator('#msg-contacts .contact:not(.self-card)').click();
  await expect(A.locator('#msg-input-bar')).toBeVisible();

  const text = 'run /help to see the commands';
  await A.locator('#msg-input').fill(text);
  await A.locator('#b-msg-send').click();

  await expect.poll(async () => (await messageTexts(B)).includes(text), {
    message: 'an ordinary message containing a slash still reaches the contact',
    timeout: 30000,
  }).toBe(true);

  await ctxA.close();
  await ctxB.close();
});

// /searchall's per-contact group headers ("Alice", click to jump to that conversation)
// had an onclick and no tabIndex anywhere — found by the same mechanical sweep that
// caught showMsgMenu's original keyboard-access bug and two more instances after it. A
// keyboard-only user browsing global search results had no way to open a result.
test('/searchall result headers are keyboard-reachable and jump to the conversation on Enter', async ({ browser }) => {
  const ctxA = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.160' } });
  const A = await ctxA.newPage();
  await createIdentity(A, 'SearchAll A11y');

  await openAddContact(A);
  const dialog = A.locator('dialog[open] .add-form-contact');
  const fakePub = await A.evaluate(() => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  await dialog.locator('.modal-input').fill(fakePub);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
  await expect(A.locator('#msg-contacts .contact:not(.self-card)')).toBeVisible();
  const contactId = await A.evaluate(() => new Promise((r) => {
    const q = indexedDB.open('breeze-messenger');
    q.onsuccess = () => { q.result.transaction('contacts', 'readonly').objectStore('contacts').getAll().onsuccess = (e) => r(e.target.result[0].id); };
  }));
  await A.evaluate((cid) => new Promise((resolve, reject) => {
    const req = indexedDB.open('breeze-messenger');
    req.onsuccess = () => {
      const tx = req.result.transaction('messages', 'readwrite');
      tx.objectStore('messages').put({ msgId: 'searchall-probe', contactId: cid, text: 'a needle in a haystack', mine: true, ts: Date.now() });
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    };
  }), contactId);

  await A.locator('#msg-input').fill('/searchall needle');
  await A.locator('#msg-input').press('Enter');
  const header = A.locator('.help-header');
  await expect(header).toBeVisible();
  await expect(header).toHaveAttribute('tabindex', '0');
  await expect(header).toHaveAttribute('role', 'button');

  await header.focus();
  await expect(header).toBeFocused();
  await A.keyboard.press('Enter');
  // Activating the header opens that conversation — the composer becomes reachable and
  // the conversation header shows the contact rather than "Select a contact".
  await expect(A.locator('#msg-input-bar')).toBeVisible();
  await expect(A.locator('#msg-conv-name')).not.toHaveText('Select a contact');

  await ctxA.close();
});
