import { test, expect } from '@playwright/test';
import { createIdentity } from './helpers.mjs';

const bob = { id: 'bob-history', name: 'Bob', pubB64: Buffer.alloc(32, 17).toString('base64') };
const carol = { id: 'carol-history', name: 'Carol', pubB64: Buffer.alloc(32, 23).toString('base64') };

test.beforeEach(async ({ page }) => {
  await createIdentity(page, 'Alice');
  await page.evaluate(([bob, carol]) => new Promise((resolve, reject) => {
    const db = indexedDB.open('breeze-messenger');
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction(['contacts', 'messages'], 'readwrite');
      for (const c of [bob, carol]) tx.objectStore('contacts').put(c);
      const messages = tx.objectStore('messages');
      const ts = Date.now() - 1000;
      for (let i = 0; i < 51; i++) {
        messages.put({ contactId: bob.id, msgId: 'bob-' + i, ts: ts + i, mine: false,
          text: i === 0 ? 'earliest message' : 'Bob message ' + i, pinned: i === 50 });
      }
      messages.put({ contactId: carol.id, msgId: 'carol-0', ts, mine: false, text: 'Carol message' });
      tx.oncomplete = () => { db.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), [bob, carol]);
});

// Delay just the delivery of the next completed history read. Other requests
// (including the second conversation's real IndexedDB reads) run normally.
async function delayHistory(page, skip = 0) {
  await page.evaluate(skip => {
    const method = IDBIndex.prototype.getAllRecords ? 'getAllRecords' : 'getAll';
    const original = IDBIndex.prototype[method];
    IDBIndex.prototype[method] = function (...args) {
      const request = original.apply(this, args);
      if (this.name !== 'contact_ts' || skip-- > 0) return request;
      IDBIndex.prototype[method] = original;
      request.addEventListener('success', event => {
        event.stopImmediatePropagation();
        window.resumeHistory = () => request.onsuccess(event);
      }, { once: true });
      return request;
    };
  }, skip);
}

test('switching chats while finding the first unread leaves the new chat at its own position', async ({ page }) => {
  await delayHistory(page, 1);
  await page.evaluate(contact => { window.firstOpen = window.openConversation(contact); }, { ...bob, unread: 51 });
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.evaluate(() => { window.resumeHistory(); return window.firstOpen; });
  await expect(page.locator('#msg-messages .msg')).toHaveAttribute('data-msgid', 'carol-0');
  await expect(page.locator('.unread-sep')).toHaveCount(0);
  await expect(page.locator('#scroll-fab')).toBeHidden();
  await expect(page.locator('#msg-messages')).toHaveAttribute('aria-busy', 'false');
});

test('a late first page cannot replace the newly opened conversation', async ({ page }) => {
  await delayHistory(page);
  await page.evaluate(contact => { window.firstOpen = window.openConversation(contact); }, bob);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await page.evaluate(() => { window.resumeHistory(); return window.firstOpen; });
  await expect(page.locator('#msg-conv-name')).toContainText('Carol');
  await expect(page.locator('#msg-messages .msg')).toHaveCount(1);
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await expect(page.locator('#pin-banner')).toBeHidden();
});

test('an older search result cannot be prepended to a different chat', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), bob);
  await expect(page.locator('#msg-messages')).not.toContainText('earliest message');
  await delayHistory(page);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('earliest');
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.locator('#msg-contacts .contact').filter({ hasText: 'Carol' }).click();
  await expect(page.locator('#msg-messages')).toContainText('Carol message');
  await page.evaluate(() => window.resumeHistory());
  await expect(page.locator('#msg-messages .msg')).toHaveCount(1);
  await expect(page.locator('#search-bar')).toBeHidden();
  await expect(page.locator('#search-chat-input')).toHaveValue('');
  await expect(page.locator('#search-match-count')).toBeEmpty();
  await page.evaluate(contact => window.openConversation(contact), bob);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('earliest');
  await expect(page.locator('#search-match-count')).toHaveText('1/1');
  await expect(page.locator('#msg-messages .i-search-hl-current')).toHaveText('earliest');
});

test('switching back mid-load keeps the outgoing draft with its authoring chat', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.locator('#msg-input').fill('For Carol');
  await delayHistory(page);
  await page.evaluate(contact => { window.firstOpen = window.openConversation(contact); }, bob);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.locator('#msg-input').fill('Revised for Carol');
  await page.evaluate(() => { window.resumeHistory(); return window.firstOpen; });
  await expect(page.locator('#msg-input')).toHaveValue('Revised for Carol');
  await page.evaluate(contact => window.openConversation(contact), bob);
  await expect(page.locator('#msg-input')).toHaveValue('');
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(page.locator('#msg-input')).toHaveValue('Revised for Carol');
});

test('a previous visit cannot prepend a duplicate page after returning to the same contact', async ({ page }) => {
  await page.evaluate(contact => window.openConversation(contact), bob);
  await delayHistory(page);
  await page.evaluate(id => { window.previousPage = window._ensureMsgRendered(id, 'bob-0'); }, bob.id);
  await page.waitForFunction(() => !!window.resumeHistory);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await page.evaluate(contact => window.openConversation(contact), bob);
  await page.evaluate(id => window._ensureMsgRendered(id, 'bob-0'), bob.id);
  const first = page.locator('#msg-messages [data-msgid="bob-0"]');
  await expect(first).toHaveCount(1);
  await page.evaluate(async () => { window.resumeHistory(); await window.previousPage; });
  await expect(first).toHaveCount(1);
  await expect(page.locator('#msg-messages .msg')).toHaveCount(51);
});

async function storeMessages(page, rows) {
  await page.evaluate(rows => new Promise((resolve, reject) => {
    const db = indexedDB.open('breeze-messenger');
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction('messages', 'readwrite');
      for (const row of rows) tx.objectStore('messages').put(row);
      tx.oncomplete = () => { db.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), rows);
}

test('a new message saved after opening a chat cannot displace the oldest search result', async ({ page }) => {
  const older = Array.from({ length: 49 }, (_, i) => ({
    contactId: bob.id, msgId: 'older-' + i, ts: Date.now() - 10000 + i, text: i ? 'older' : 'start of history',
  }));
  await storeMessages(page, older);
  await page.evaluate(contact => window.openConversation(contact), bob);
  await storeMessages(page, [{ contactId: bob.id, msgId: 'new', ts: Date.now(), text: 'just arrived' }]);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('start of history');
  await expect(page.locator('#search-match-count')).toHaveText('1/1');
  const ids = await page.locator('#msg-messages .msg').evaluateAll(nodes => nodes.map(n => n.dataset.msgid));
  expect(ids).toEqual([...older.map(row => row.msgId), ...Array.from({ length: 51 }, (_, i) => 'bob-' + i)]);
  await expect(page.locator('#msg-messages .i-search-hl-current')).toHaveText('start of history');
  await expect(page.locator('#load-more-hint')).toHaveCount(0);
});

for (const fallback of [false, true]) {
  test(`paging through identical timestamps keeps the IndexedDB order (${fallback ? 'getAll' : 'getAllRecords'})`, async ({ page }) => {
    if (fallback) await page.evaluate(() => { IDBIndex.prototype.getAllRecords = undefined; });
    const ts = Date.now() - 10000;
    const rows = Array.from({ length: 103 }, (_, i) => ({
      contactId: carol.id, msgId: 'tie-' + String(i).padStart(3, '0'), ts, text: 'message ' + i,
    }));
    await storeMessages(page, rows);
    await page.evaluate(contact => window.openConversation(contact), carol);
    const hint = page.locator('#load-more-hint');
    await expect(hint).toContainText('54');
    await storeMessages(page, [{ contactId: carol.id, msgId: 'tie-999', ts, text: 'same timestamp, later key' }]);
    await page.evaluate(id => window._ensureMsgRendered(id, 'tie-020'), carol.id);
    await expect(hint).toHaveText(/\b4\b/);
    await expect(page.locator('#msg-messages > :first-child')).toHaveId('load-more-hint');
    await page.evaluate(id => window._ensureMsgRendered(id, 'tie-000'), carol.id);
    const ids = await page.locator('#msg-messages .msg').evaluateAll(nodes => nodes.map(n => n.dataset.msgid));
    expect(ids).toEqual([...rows.map(row => row.msgId), 'carol-0']);
    await expect(hint).toHaveCount(0);
  });
}

test('loading older messages crosses a full page of expired records', async ({ page }) => {
  const ts = Date.now() - 10000;
  const rows = Array.from({ length: 100 }, (_, i) => ({
    contactId: carol.id, msgId: 'history-' + i, ts: ts + i, text: 'history ' + i,
    ...(i > 0 && i <= 50 ? { disappearAt: ts + 1000 } : {}),
  }));
  await storeMessages(page, rows);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(page.locator('#msg-messages .msg')).toHaveCount(50);
  await page.locator('#load-more-hint').evaluate(hint => hint.click());
  await expect(page.locator('#msg-messages .msg').first()).toHaveAttribute('data-msgid', 'history-0');
  await expect(page.locator('#msg-messages .msg')).toHaveCount(51);
  await expect(page.locator('#load-more-hint')).toHaveCount(0);
  await page.evaluate(contact => window.openConversation(contact), { ...carol, unread: 51 });
  await expect(page.locator('.unread-sep + .msg')).toHaveAttribute('data-msgid', 'history-0');
  await expect(page.locator('.unread-sep')).toBeInViewport();
});

test('opening a chat marks the first unread message before clearing the badge', async ({ page }) => {
  await page.evaluate(contact => window.openConversation({ ...contact, unread: 3 }), bob);
  const boundary = page.locator('#msg-messages .unread-sep');
  await expect(boundary).toBeInViewport();
  await expect(page.locator('.unread-sep + .msg')).toHaveAttribute('data-msgid', 'bob-48');
  await page.evaluate(contact => window.openConversation(contact), bob);
  await expect(boundary).toHaveCount(0);
});

for (const unread of [50, 51]) {
  test(`the first unread is visible when ${unread} messages span the opening page`, async ({ page }) => {
    await page.evaluate(contact => window.openConversation(contact), { ...bob, unread });
    const first = page.locator('.unread-sep + .msg');
    await expect(first).toHaveAttribute('data-msgid', 'bob-' + (51 - unread));
    await expect(first).toBeInViewport();
    await expect(first).not.toHaveClass(/grouped/);
    await expect(page.locator('.unread-sep')).toBeInViewport();
    await page.locator('#scroll-fab').click({ timeout: 3000 });
    await expect(page.locator('[data-msgid="bob-50"]')).toBeInViewport();
    await expect(page.locator('#scroll-fab')).toBeHidden();
  });
}

test('the unread boundary counts incoming messages across pages, excluding quiet and outgoing rows', async ({ page }) => {
  const ts = Date.UTC(2025, 4, 10, 12);
  const rows = Array.from({ length: 120 }, (_, i) => ({
    contactId: carol.id, msgId: 'mixed-' + i, ts: ts + i, text: 'message ' + i,
    senderName: 'Carol', mine: i === 79, nrn: i === 104,
  }));
  rows.push({ contactId: carol.id, msgId: 'carol-0', ts: ts + 120, text: 'Carol message' });
  await storeMessages(page, rows);
  // 121 messages minus the outgoing and no-reply-needed messages.
  await page.evaluate(contact => window.openConversation(contact), { ...carol, unread: 102 });
  const first = page.locator('.unread-sep + .msg');
  await expect(first).toHaveAttribute('data-msgid', 'mixed-17');
  await expect(first.locator('.msg-sender')).toHaveText('Carol');
  await expect(page.locator('[data-msgid="mixed-104"] .msg-nrn')).toContainText('no reply needed');
  await expect(first).toBeInViewport();
  await expect(page.locator('#msg-messages .msg')).toHaveCount(121);
  await expect(page.locator('.date-sep')).toHaveCount(1);
});

test('a second tab keeps the unread boundary in view through incoming messages and a long backlog', async ({ page, context }) => {
  const ts = Date.now() - 10000;
  const rows = Array.from({ length: 220 }, (_, i) => ({
    contactId: carol.id, msgId: 'backlog-' + i, ts: ts + i, text: 'message ' + i,
  }));
  await storeMessages(page, rows);
  const reader = await context.newPage();
  await reader.goto('/');
  await expect(reader.locator('#msg-main')).toBeVisible();
  await reader.evaluate(contact => window.openConversation(contact), { ...carol, unread: 210 });
  const older = reader.locator('#load-more-hint');
  await expect(older).toBeInViewport();
  await expect(older).toContainText('10 unread');
  await expect(reader.locator('#msg-messages .msg')).toHaveCount(200);
  await older.click();
  const first = reader.locator('.unread-sep + .msg');
  await expect(first).toHaveAttribute('data-msgid', 'backlog-11');
  await expect(first).toBeInViewport();
  const receive = async (msgId, text) => {
    const incoming = { contactId: carol.id, msgId, text, mine: false, ts: Date.now() };
    await storeMessages(page, [incoming]);
    await page.evaluate(data => {
      const channel = new BroadcastChannel('breeze-sync');
      channel.postMessage({ type: 'new-message', data });
      channel.close();
    }, incoming);
  };
  await first.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  const position = await first.evaluate(el => el.getBoundingClientRect().top);
  await receive('arrival', 'just arrived');
  const newest = reader.locator('[data-msgid="arrival"]');
  await expect(newest).toHaveCount(1);
  await expect(first).toHaveAttribute('data-msgid', 'backlog-11');
  await expect(first).toBeInViewport();
  expect(await first.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(position, 0);
  await expect(reader.locator('#scroll-fab .scroll-count')).toHaveText('1');
  await reader.locator('#scroll-fab').click();
  await expect(newest).toBeInViewport();
  await expect(reader.locator('#scroll-fab')).toBeHidden();

  // Once following live again, pruning must leave the older pages reachable.
  await receive('following', 'line\n'.repeat(30));
  await expect(reader.locator('[data-msgid="following"]')).toBeInViewport();
  await expect(reader.locator('#scroll-fab')).toBeHidden();
  await reader.evaluate(id => window._ensureMsgRendered(id, 'backlog-11'), carol.id);
  await expect(first).toHaveAttribute('data-msgid', 'backlog-11');
  await expect(reader.locator('#msg-messages .msg')).toHaveCount(223);
});

test.describe('touch search', () => {
  test.use({ hasTouch: true, isMobile: true, reducedMotion: 'reduce', locale: 'ja-JP' });
  for (const width of [320, 375, 768]) {
    test(`chat actions and search results stay reachable at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 795 });
      await page.evaluate(contact => {
        document.documentElement.dataset.fontScale = 'xlarge';
        return window.openConversation({ ...contact, name: '山田 ゆうこ' });
      }, bob);
      const trigger = page.locator('#b-msg-search');
      const input = page.locator('#search-chat-input');
      const counter = page.locator('#search-match-count');
      const next = page.locator('#search-chat-next');
      const prev = page.locator('#search-chat-prev');
      for (const button of await page.locator('.conv-header button:visible').all()) {
        await expect(button).toBeInViewport({ ratio: 1 });
      }
      await trigger.tap();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(input).toBeFocused();
      await expect(next).toBeDisabled();
      await input.fill('message');
      await expect(counter).toHaveText('1/51');
      await expect(page.locator('[data-msgid="bob-0"] .i-search-hl-current')).toBeInViewport();
      for (const control of await page.locator('#search-bar :is(input, button)').all()) {
        await expect(control).toBeInViewport({ ratio: 1 });
        const rect = await control.boundingBox();
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
      }
      await prev.tap();
      await expect(counter).toHaveText('51/51');
      await expect(page.locator('[data-msgid="bob-50"] .i-search-hl-current')).toBeInViewport();
      await next.tap();
      await expect(counter).toHaveText('1/51');
      // Repeated navigation at the same coordinates is a normal search
      // interaction, even when the user taps faster than the panic shortcut.
      for (let i = 0; i < 5; i++) await next.tap();
      await expect(counter).toHaveText('6/51');
      await input.fill('earliest');
      await expect(counter).toHaveText('1/1');
      await expect(prev).toBeDisabled();
      await expect(next).toBeDisabled();
      await page.locator('#search-chat-close').tap();
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#search-bar')).toBeHidden();
      await expect(page.locator('.highlight-mark')).toHaveCount(0);
      await expect(page.locator('#b-msg-send')).toBeInViewport();
      const draft = '明日の予定です。\n朝は駅前で集合。\nお昼はどうしますか？';
      await page.locator('#msg-input').fill(draft);
      const jump = page.locator('#scroll-fab');
      await expect(jump).toBeInViewport({ ratio: 1 });
      const bounds = await jump.boundingBox();
      const history = await page.locator('#msg-messages').boundingBox();
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(history.y + history.height);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      await jump.tap();
      await expect(jump).toBeHidden();
      await expect(page.locator('[data-msgid="bob-50"]')).toBeInViewport();
      await expect(page.locator('#msg-input')).toHaveValue(draft);
      await page.reload();
      await page.locator('#msg-contacts .contact').filter({ hasText: '山田 ゆうこ' }).click({ timeout: 5000 });
      await expect(page.locator('[data-msgid="bob-50"]')).toBeVisible();
    });
  }
});

test('an older search hit supports copying and replying from the message menu', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(contact => window.openConversation(contact), bob);
  await page.locator('#b-msg-search').click();
  await page.locator('#search-chat-input').fill('earliest');
  const hit = page.locator('.msg[data-msgid="bob-0"]');
  await expect(hit.locator('.i-search-hl-current')).toHaveText('earliest');
  await hit.hover();
  await hit.locator('.msg-copy').click({ timeout: 3000 });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('earliest message');
  await hit.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Reply', exact: true }).click();
  await expect(page.locator('.reply-preview')).toContainText('earliest message');
  expect(await page.evaluate(() => window._breezeReplyTo.msgId)).toBe('bob-0');
  const jump = page.locator('#scroll-fab');
  await expect(jump).toBeVisible();
  const bounds = await jump.boundingBox();
  expect(bounds.y + bounds.height).toBeLessThanOrEqual((await page.locator('#msg-input-bar').boundingBox()).y);
  await page.evaluate(contact => window.openConversation(contact), carol);
  await expect(jump).toBeHidden();
});

test('older pages render deleted messages, formatting, reactions and cross-page quotes', async ({ page }) => {
  const ts = new Date(2024, 2, 1, 12).getTime();
  const rows = Array.from({ length: 53 }, (_, i) => ({
    contactId: carol.id, msgId: 'old-' + i, text: 'text ' + i, ts: ts + i,
  }));
  rows[0] = { ...rows[0], deleted: true, text: '' };
  rows[1] = { ...rows[1], text: 'A **bold** word', reactions: { '👍': ['carol'] }, bookmarked: true };
  rows[2] = { ...rows[2], fileData: { name: 'note.txt', mime: 'text/plain', data: btoa('note') } };
  rows[4].replyTo = { msgId: 'old-1', text: rows[1].text };
  await storeMessages(page, rows);
  await page.evaluate(contact => window.openConversation(contact), carol);
  const box = page.locator('#msg-messages');
  await expect(box.locator('.msg').first()).toHaveAttribute('data-msgid', 'old-4');
  await box.evaluate(node => { node.scrollTop = 0; });
  const deleted = box.locator('.msg[data-msgid="old-0"]');
  await expect(deleted).toHaveCount(1);
  await expect(deleted.locator('.msg-deleted')).toHaveText('Message deleted');
  await expect(deleted.locator('.msg-copy')).toHaveCount(0);
  const original = box.locator('.msg[data-msgid="old-1"]');
  await expect(original).toHaveClass(/msg-bookmarked/);
  await expect(original.locator('strong')).toHaveText('bold');
  await expect(original.locator('.msg-react .rn')).toHaveText('1');
  await expect(original.locator('.reply-count')).toContainText('1');
  await expect(box.locator('.msg-quote')).toHaveText('A **bold** word');
  await expect(box.locator('a.msg-file')).toHaveAttribute('download', 'note.txt');
  await expect(box.locator('.date-sep')).toHaveCount(2);
  await expect(box.locator('.msg[data-msgid="old-4"]')).toHaveClass(/grouped/);
});
