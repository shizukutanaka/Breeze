// Two-party 1:1 message exchange over the sealed-sender relay, using the REAL app UI
// (create identity, add contact via the real add-contact dialog, open the rendered
// contact-list item, type + click send) driven by two isolated browser contexts
// against the same server (shared in-memory Worker KV — mirrors two real devices
// talking through one deployment). This is the first test in the repo that exercises
// encryptFor/decryptFrom/relaySend/handleIncoming end to end through actual UI
// interaction rather than calling the extracted functions directly.
//
// P2P WebRTC signaling is not exercised here (flaky/slow in headless CI); the sealed-
// sender relay is the reliable fallback path and is what this test drives.
//
// NOTE: app internals (myPubB64, addContact, openConversation, dbGet, ...) are declared
// INSIDE initMessenger()'s closure, not at the script's top level, so they are not
// reachable from page.evaluate(). The identity's pubB64 is instead read directly out of
// IndexedDB (a standard Web API, unlike the app's own closure state) and every other
// step is driven through real clicks/inputs against the shipped UI.
import { test, expect } from '@playwright/test';
import { createIdentity, readMessages, openAddContact } from './helpers.mjs';
import { startServer } from './server.mjs';
import { createHash } from 'node:crypto';


// Drives the real add-contact panel (#b-msg-add -> _showAddContactPanel -> resolveAndAdd ->
// addContact -> renderContacts) and opens the resulting contact-list item by clicking it,
// exactly as a user would. resolveAndAdd() names a raw-pubkey add "Contact" (no name
// field in that flow) — each test page adds exactly one contact, so selecting the sole
// rendered .contact item is unambiguous without matching on name.
async function addContact(page, pubB64) {
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB64);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();
}

async function addAndOpen(page, pubB64) {
  await addContact(page, pubB64);
  const contact = page.locator('#msg-contacts .contact:not(.self-card)');
  await expect(contact).toBeVisible();
  await contact.click();
}

test('two browsers exchange a 1:1 message over the sealed-sender relay', async ({ browser }) => {
  // Distinct synthetic CF-Connecting-IP per context: in production each device has its own
  // IP and thus its own rate-limit bucket (_worker.js caps the IP-less 'unknown' bucket at
  // 5 rpm to stop it being monopolized — see _worker.js's rate limiter). Without this, both
  // browser contexts share one 'unknown' bucket here (no reverse proxy in the local harness)
  // and a two-party flow's combined request volume can trip that 5 rpm cap.
  const aliceCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.1' } });
  const bobCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.2' } });
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  const alicePub = await createIdentity(alice, 'Alice');
  const bobPub = await createIdentity(bob, 'Bob');

  await addAndOpen(alice, bobPub);
  await addAndOpen(bob, alicePub);

  const text = 'hello from Alice via E2E — ' + Date.now();
  await alice.locator('#msg-input').fill(text);
  await alice.locator('#b-msg-send').click();

  // Bob's poll loop (CONFIG.POLL_FAST_MS = 3s) picks it up via /sealed/poll or /msg/poll.
  await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });

  await aliceCtx.close();
  await bobCtx.close();
});

test('an offline recipient gets both deposits when two Workers read the same mailbox', async ({ browser }) => {
  test.setTimeout(60000);
  const first = await startServer();
  const shared = first.env.KV;
  const second = await startServer({ env: { ...first.env, KV: { ...shared } } });
  const context = ip => browser.newContext({
    baseURL: first.url, serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  });
  const a = await context(231), b = await context(232), c = await context(233);
  const snapshotRead = Promise.withResolvers();
  const resume = Promise.withResolvers();
  try {
    const [alice, bob, carol] = await Promise.all([a.newPage(), b.newPage(), c.newPage()]);
    const alicePub = await createIdentity(alice, 'Alice');
    const bobPub = await createIdentity(bob, 'Bob');
    const carolPub = await createIdentity(carol, 'Carol');
    await addAndOpen(alice, carolPub);
    await addAndOpen(bob, carolPub);
    await addContact(carol, alicePub);
    await addContact(carol, bobPub);
    await expect(carol.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(2);
    await carol.close();

    // One public relay origin, two backend instances. Route Bob's
    // deposit to the second instance and pause its first mailbox read.
    await bob.route('**/sealed/send', async route => {
      const key = 'sealed:' + route.request().postDataJSON().to;
      second.env.KV.get = async k => {
        if (k !== key) return shared.get(k);
        const snapshot = await shared.get(k);
        second.env.KV.get = shared.get.bind(shared);
        snapshotRead.resolve();
        await resume.promise;
        return snapshot;
      };
      const url = new URL(route.request().url());
      url.port = String(second.port);
      await route.fulfill({ response: await route.fetch({ url: url.href }) });
    }, { times: 1 });
    await bob.locator('#msg-input').fill('from Bob');
    await bob.locator('#b-msg-send').click();
    await snapshotRead.promise;
    await alice.locator('#msg-input').fill('from Alice');
    await alice.locator('#b-msg-send').click();
    await expect(alice.locator('.msg-status.deposited')).toHaveCount(1);
    resume.resolve();
    await expect(bob.locator('.msg-status.deposited')).toHaveCount(1);

    const inbox = await c.newPage();
    const confirmed = inbox.waitForResponse('**/sealed/ack');
    await inbox.goto('/');
    expect((await confirmed).ok()).toBe(true);
    const received = async () => (await readMessages(inbox)).map(row => row.text).sort();
    expect(await received()).toEqual(['from Alice', 'from Bob']);
    await inbox.reload();
    await expect(inbox.locator('#msg-main')).toBeVisible();
    expect(await received()).toEqual(['from Alice', 'from Bob']);
  } finally {
    resume.resolve();
    await Promise.all([a.close(), b.close(), c.close()]);
    await Promise.all([first.close(), second.close()]);
  }
});

test('sealed mailbox keeps a second reader’s new message across a delayed confirmation', async ({ browser }) => {
  test.setTimeout(60000);
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const sender = await context(245), receiver = await context(246);
  const secondPoll = Promise.withResolvers();
  const firstAck = Promise.withResolvers();
  try {
    const alice = await sender.newPage(), bob = await receiver.newPage();
    const alicePub = await createIdentity(alice, 'Writer');
    const bobPub = await createIdentity(bob, 'Reader');
    await addAndOpen(alice, bobPub);
    await addAndOpen(bob, alicePub);
    await bob.close();
    const send = async text => {
      await alice.locator('#msg-input').fill(text);
      await alice.locator('#b-msg-send').click();
    };
    await send('original');
    await expect(alice.locator('.msg-status.deposited')).toHaveCount(1);
    const a = await receiver.newPage(), b = await receiver.newPage();
    // Two independent poll loops for the same account. Share history so the
    // second reader must also recognize the first reader's committed copy.
    await b.addInitScript(() => {
      const request = navigator.locks.request.bind(navigator.locks);
      navigator.locks.request = (name, ...args) => request(name === 'breeze-leader' ? 'reader-b' : name, ...args);
    });
    await a.route('**/sealed/ack', async route => {
      await secondPoll.promise;
      const response = await route.fetch();
      firstAck.resolve(await response.json());
      await route.fulfill({ response });
    }, { times: 1 });
    await b.route('**/sealed/poll', async route => {
      const response = await route.fetch();
      secondPoll.resolve((await response.json()).messages.map(m => m.ackId));
      await firstAck.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    const pending = a.waitForRequest('**/sealed/ack');
    await a.goto('/');
    const originalIds = (await pending).postDataJSON().ackIds;
    expect(originalIds.length).toBeGreaterThan(0);
    await send('later');
    await expect(alice.locator('.msg-status.deposited')).toHaveCount(2);
    const done = b.waitForResponse('**/sealed/ack');
    await b.goto('/');
    const ids = await secondPoll.promise;
    expect(ids).toHaveLength(originalIds.length + 1);
    expect(ids.slice(0, -1)).toEqual(originalIds);
    expect(await firstAck.promise).toEqual({ ok: true, kept: 1 });
    const response = await done;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON().ackIds).toEqual(ids);
    expect((await readMessages(b)).map(m => m.text).sort()).toEqual(['later', 'original']);
  } finally {
    secondPoll.resolve();
    firstAck.resolve();
    await receiver.close();
    await sender.close();
  }
});

for (const target of ['attachment', 'first message']) {
  test('sealed mailbox retries an aborted ' + target + ' without repeating unread alerts',
    async ({ browser }) => retryMailboxBatch(browser, target));
}

test('sealed mailbox retries a lost confirmation without repeating unread alerts',
  async ({ browser }) => retryMailboxBatch(browser, 'lost confirmation'));

async function retryMailboxBatch(browser, target) {
  test.setTimeout(90000);
  const first = target === 'first message';
  const lostAck = target === 'lost confirmation';
  const context = ip => browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip } });
  const sender = await context(lostAck ? 247 : first ? 243 : 241);
  const receiver = await context(lostAck ? 248 : first ? 244 : 242);
  try {
    const alice = await sender.newPage(), bob = await receiver.newPage();
    const alicePub = await createIdentity(alice, 'Sender');
    const bobPub = await createIdentity(bob, 'Receiver');
    await addAndOpen(alice, bobPub);
    await addAndOpen(bob, alicePub);
    // Accumulate one batch while the recipient is away.
    await bob.close();
    const deposited = alice.locator('.msg-status.deposited');
    await alice.locator('#msg-input').fill('before attachment');
    await alice.locator('#b-msg-send').click();
    await expect(deposited).toHaveCount(1);
    await alice.locator('#msg-file').setInputFiles({ name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('retry bytes') });
    await alice.locator('.file-preview .btn-g').click();
    await expect(deposited).toHaveCount(2);
    await alice.locator('#msg-input').fill('after attachment');
    await alice.locator('#b-msg-send').click();
    await expect(deposited).toHaveCount(3);
    // Exercise three subsequent messages that depend on the first message's session bootstrap.
    if (first) {
      await alice.locator('#msg-input').fill('last message');
      await alice.locator('#b-msg-send').click();
      await expect(deposited).toHaveCount(4);
    }
    const sent = (await readMessages(alice)).filter(m => m.mine);
    const fileId = sent.find(m => m.fileData).msgId;
    const abortId = first ? sent.find(m => m.text === 'before attachment').msgId : fileId;
    const inbox = await receiver.newPage();
    await inbox.addInitScript(id => {
      window.alertCount = 0;
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (this.name !== 'messages' || args[0].mine !== false) return request;
        if (!window.observedAlerts) {
          window.observedAlerts = true;
          const sound = window.__breezeSound;
          const notify = sound.playNotif;
          sound.playNotif = () => { window.alertCount++; notify(); };
        }
        if (args[0].msgId === id && !window.writeAborted) {
          this.transaction.addEventListener('abort', () => { window.writeAborted = true; });
          request.addEventListener('success', () => this.transaction.abort());
        }
        return request;
      };
    }, lostAck ? null : abortId);
    // Control envelopes can share this mailbox. Match chat rows by the
    // original sender timestamp carried in the sealed envelope.
    const batches = [];
    const chatIds = new Map();
    const confirmations = [];
    let lostIds;
    await inbox.route('**/sealed/{poll,ack}', async route => {
      if (lostAck && !lostIds && route.request().url().endsWith('/sealed/ack')) {
        lostIds = route.request().postDataJSON().ackIds;
        return route.abort();
      }
      const response = await route.fetch();
      const data = await response.json();
      if (route.request().url().endsWith('/sealed/poll')) {
        const { messages } = data;
        if (messages?.length) {
          batches.push(messages.map(m => m.ackId));
          for (const m of messages) {
            const ts = JSON.parse(m.envelope).ts;
            if (sent.some(row => row.ts === ts)) chatIds.set(ts, m.ackId);
          }
        }
      } else {
        confirmations.push({ batch: batches.length, ids: route.request().postDataJSON().ackIds, kept: data.kept, status: response.status() });
      }
      await route.fulfill({ response });
    });
    await inbox.goto('/');
    if (!lostAck) await expect.poll(() => inbox.evaluate(() => window.writeAborted), { timeout: 15000 }).toBe(true);
    await expect.poll(() => confirmations.at(-1)?.kept, { timeout: 30000 }).toBe(0);
    expect(chatIds.size).toBe(sent.length);
    const failed = chatIds.get(sent.find(m => m.msgId === abortId).ts);
    expect(confirmations.find(c => c.ids.includes(failed)).batch).toBeGreaterThan(1);
    expect(confirmations.every(c => c.status === 200)).toBe(true);
    expect(confirmations.flatMap(c => c.ids).sort()).toEqual([...batches[0]].sort());
    if (lostAck) {
      expect(lostIds).toEqual(batches[0]);
      expect(batches[1]).toEqual(lostIds);
      expect(confirmations[0].ids).toEqual(lostIds);
    } else if (!first) {
      const saved = [...chatIds.values()].filter(id => id !== failed);
      expect(confirmations[0]).toMatchObject({ batch: 1, kept: batches[0].length - saved.length, ids: saved });
      expect(batches[1].filter(id => [...chatIds.values()].includes(id))).toEqual([failed]);
    }
    const received = (await readMessages(inbox)).filter(m => !m.mine);
    expect(received.map(m => m.msgId).sort()).toEqual(sent.map(m => m.msgId).sort());
    expect(JSON.parse(received.find(m => m.msgId === fileId).fileData).data).toBe(Buffer.from('retry bytes').toString('base64'));
    await expect(inbox.locator('.contact .bdg-row')).toHaveText(first ? '4' : '3');
    expect(await inbox.evaluate(() => window.alertCount)).toBe(first ? 4 : 3);
    await expect(inbox.locator('.contact.unread .preview')).toHaveText(first ? 'last message' : 'after attachment');
  } finally {
    await sender.close();
    await receiver.close();
  }
}

// Serve-time patch flipping one CONFIG flag for a single browser context, without touching the
// committed file — simulates real client-version skew (an upgraded client talking to a legacy
// one). CONFIG is a plain top-level const, not runtime-toggleable, so a text patch is the only way.
// script-src is hash-pinned (no 'unsafe-inline'), and the E2E server computed that hash for the
// body IT served. Patching CONFIG here changes those bytes, so the pinned hash no longer matches
// and the browser refuses the whole bundle. Re-pin for the patched body — same security property
// (hash-pinned, no 'unsafe-inline'), digest just tracks what we actually serve.
function repinnedCspHeaders(resp, body) {
  const csp = resp.headers()['content-security-policy'];
  if (!csp) return resp.headers();
  const hashes = [...body.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  if (!hashes.length) return resp.headers();
  return { ...resp.headers(), 'content-security-policy': csp.replace(/script-src [^;]+/, `script-src 'self' ${hashes.join(' ')}`) };
}

async function withConfigFlagDisabled(context, flag) {
  await context.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const resp = await route.fetch();
    const body = (await resp.text()).replace(`${flag}: true,`, `${flag}: false,`);
    if (!body.includes(`${flag}: false,`)) throw new Error(`withConfigFlagDisabled: '${flag}: true,' marker not found — CONFIG moved or the default changed; update this test`);
    await route.fulfill({ response: resp, body, headers: repinnedCspHeaders(resp, body) });
  });
}

test('X3DH v5 interop: a v5-enabled client and a legacy client still exchange a 1:1 message', async ({ browser }) => {
  // Alice runs the shipped default (authenticated X3DH v5 ON); Bob is patched down to a LEGACY
  // client that never advertises the x3dh-v5 capability. This is the safety
  // property that must hold before X3DH_V5_ENABLED can ever default on: _peerSupportsX3dhV5 gates
  // on BOTH the local flag AND the peer's advertised caps, so Alice's initSessionV5Initiator sees
  // Bob has no x3dh-v5 cap, returns null, and falls back to the legacy initSession — the message
  // must still decrypt end to end. A drift here (v5 initiation without fallback) would silently
  // break first contact against every not-yet-upgraded contact.
  const aliceCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.30' } });
  const bobCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.31' } });
  await withConfigFlagDisabled(bobCtx, 'X3DH_V5_ENABLED');
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  const alicePub = await createIdentity(alice, 'Alice');
  const bobPub = await createIdentity(bob, 'Bob');
  await addAndOpen(alice, bobPub);
  await addAndOpen(bob, alicePub);

  // Alice (v5) -> Bob (legacy): Alice's session-init must fall back to the legacy path.
  const t1 = 'v5->legacy — ' + Date.now();
  await alice.locator('#msg-input').fill(t1);
  await alice.locator('#b-msg-send').click();
  await expect(bob.locator('#msg-messages')).toContainText(t1, { timeout: 15_000 });

  // Bob (legacy) -> Alice (v5): the reverse direction must interoperate too. (Bob typing here is
  // exactly what the smart-reply CSS bug used to block — receiving t1 collapsed his compose
  // textarea to 0px; see the dedicated regression test below.)
  const t2 = 'legacy->v5 — ' + Date.now();
  await bob.locator('#msg-input').fill(t2);
  await bob.locator('#b-msg-send').click();
  await expect(alice.locator('#msg-messages')).toContainText(t2, { timeout: 15_000 });

  await aliceCtx.close();
  await bobCtx.close();
});

test('receiving a message keeps the compose box usable (smart replies do not squeeze it)', async ({ browser }) => {
  // Regression for a real, default-path UX break: .smart-reply-bar is width:100% INSIDE the flex
  // .input-bar row. Without flex-wrap on the bar (and flex-basis:100% on the smart-reply row) it
  // became a same-row sibling and squeezed #msg-input from 660px to 0px — so the instant a user
  // received a message that triggers smart replies, they could no longer type a reply.
  const aliceCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.32' } });
  const bobCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.33' } });
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  const alicePub = await createIdentity(alice, 'Alice');
  const bobPub = await createIdentity(bob, 'Bob');
  await addAndOpen(alice, bobPub);
  await addAndOpen(bob, alicePub);

  // A question reliably triggers the local smart-reply generator.
  const text = 'hey what do you think about this plan? — ' + Date.now();
  await alice.locator('#msg-input').fill(text);
  await alice.locator('#b-msg-send').click();
  await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });

  // The smart-reply bar is showing on the receiver...
  await expect(bob.locator('#smart-reply-bar')).toBeVisible();
  // ...and the compose textarea must still be usable (visible + real width), not collapsed to 0.
  await expect(bob.locator('#msg-input')).toBeVisible();
  const width = await bob.locator('#msg-input').evaluate(el => el.getBoundingClientRect().width);
  expect(width).toBeGreaterThan(100);
  // Strongest proof: the user can actually type and send a reply.
  await bob.locator('#msg-input').fill('yes, sounds good');
  await bob.locator('#b-msg-send').click();
  await expect(alice.locator('#msg-messages')).toContainText('yes, sounds good', { timeout: 15_000 });

  await aliceCtx.close();
  await bobCtx.close();
});

test('franking (I17): a received message can be reported and the relay verifies it', async ({ browser }) => {
  // The whole point of franking: the relay can confirm a reported message was GENUINELY sent,
  // without ever seeing un-reported messages. Sender records HMAC(Kf, plaintext) under a random
  // frankId at send time; the recipient re-derives Kf from the message key (it is never
  // transmitted) and reveals (frankId, plaintext, Kf) to report.
  const aliceCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.34' } });
  const bobCtx = await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.35' } });
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  const alicePub = await createIdentity(alice, 'Alice');
  const bobPub = await createIdentity(bob, 'Bob');
  await addAndOpen(alice, bobPub);
  await addAndOpen(bob, alicePub);

  const abusive = 'abusive content ' + Date.now();
  await alice.locator('#msg-input').fill(abusive);
  await alice.locator('#b-msg-send').click();
  await expect(bob.locator('#msg-messages')).toContainText(abusive, { timeout: 15_000 });

  // Bob's stored copy must carry the frankId and the derived opening.
  const stored = (await readMessages(bob)).filter((m) => m.frankId);
  expect(stored.length, 'received message carries franking material').toBeGreaterThan(0);
  const rec = stored.find((m) => m.text === abusive);
  expect(rec, 'the abusive message itself is frankable').toBeTruthy();
  expect(typeof rec.frankOpening).toBe('string');

  // The relay verifies a genuine report...
  const good = await bob.request.post('/api/abuse/report', {
    data: { frankId: rec.frankId, message: rec.text, opening: rec.frankOpening },
  });
  expect(good.status()).toBe(200);
  expect((await good.json()).verified).toBe(true);

  // ...and rejects a report that claims a DIFFERENT message under the same frankId (binding).
  const forged = await bob.request.post('/api/abuse/report', {
    data: { frankId: rec.frankId, message: 'something he never sent', opening: rec.frankOpening },
  });
  expect(forged.status()).toBe(400);
  expect((await forged.json()).code).toBe('FRANK_MISMATCH');

  await aliceCtx.close();
  await bobCtx.close();
});
