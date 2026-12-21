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
import { createIdentity, readMessages, readOutbox, openAddContact } from './helpers.mjs';
import { createHash } from 'node:crypto';


// Drives the real add-contact panel (#b-msg-add -> _showAddContactPanel -> resolveAndAdd ->
// addContact -> renderContacts) and opens the resulting contact-list item by clicking it,
// exactly as a user would. resolveAndAdd() names a raw-pubkey add "Contact" (no name
// field in that flow) — each test page adds exactly one contact, so selecting the sole
// rendered .contact item is unambiguous without matching on name.
async function addAndOpen(page, pubB64) {
  await openAddContact(page);
  const dialog = page.locator('dialog[open] .add-form-contact');
  await dialog.locator('.modal-input').fill(pubB64);
  await dialog.locator('button.btn-g').click();
  await expect(dialog).toBeHidden();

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

test('send takes only the submitted text, never the next draft typed during verification', async ({ browser }) => {
  const contexts = [228, 229].map(ip => browser.newContext({
    serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
  }));
  const [ac, bc] = await Promise.all(contexts);
  try {
    const [alice, bob] = await Promise.all([ac.newPage(), bc.newPage()]);
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob');
    await addAndOpen(alice, bp);
    await addAndOpen(bob, ap);
    const input = alice.locator('#msg-input');
    await input.fill('confirmed text');
    // Submit and start a new draft in one task, before IndexedDB verification can return.
    await input.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      el.value = 'private draft';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(bob.locator('.msg.them')).toHaveCount(1, { timeout: 15_000 });
    await expect(bob.locator('.msg.them')).toContainText('confirmed text');
    await expect(input).toHaveValue('private draft');
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('.msg.them')).toHaveCount(2, { timeout: 15_000 });
    for (const page of [alice, bob]) {
      const records = await readMessages(page);
      expect(records.sort((a, b) => a.ts - b.ts).map(m => m.text)).toEqual(['confirmed text', 'private draft']);
    }
  } finally { await ac.close(); await bc.close(); }
});

test('a relay HTTP success without a storage receipt survives reload and retries the same message', async ({ browser }) => {
  test.setTimeout(60_000);
  const contexts = [];
  try {
    for (const ip of [226, 227]) contexts.push(await browser.newContext({
      serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.' + ip },
    }));
    for (const ctx of contexts) await ctx.route('**/api/signal', route => route.fulfill({ json: { messages: [] } }));
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    const ap = await createIdentity(alice, 'Alice'), bp = await createIdentity(bob, 'Bob');
    await addAndOpen(alice, bp);
    await addAndOpen(bob, ap);
    let restored = false;
    const refused = [], accepted = [];
    await alice.route('**/api/sealed/send', route => {
      const wire = route.request().postDataJSON().envelope;
      if (restored) { accepted.push(wire); return route.continue(); }
      refused.push(wire);
      return route.fulfill({ status: 200, json: { ok: true, dedup: true } });
    });
    const text = 'keep until stored';
    await alice.locator('#msg-input').fill(text);
    await alice.locator('#b-msg-send').click();
    await expect.poll(() => refused.length).toBeGreaterThan(0);
    await expect(alice.locator('#b-msg-send')).toBeEnabled();
    const [sent] = (await readMessages(alice)).filter(m => m.text === text);
    expect(sent.dep).not.toBe(true);
    expect(sent.ack).not.toBe(true);
    expect((await readOutbox(alice))[bp]).toMatchObject([{ meta: { msgId: sent.msgId } }]);
    await alice.reload();
    await alice.locator('#msg-contacts .contact:not(.self-card)').click();
    restored = true;
    await expect.poll(() => accepted.length, { timeout: 25_000 }).toBe(1);
    await expect.poll(async () => (await readOutbox(alice))[bp] || []).toEqual([]);
    await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });
    expect(accepted).toEqual([refused[0]]);
    expect((await readMessages(bob)).filter(m => m.text === text).map(m => m.msgId)).toEqual([sent.msgId]);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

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
