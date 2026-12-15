// Distribution-mode E2E (explicit relay path):
// Serves the real `tools/package-release.sh` distribution artifact where
// `window.__BREEZE_NO_DEFAULT_SERVER__ === true`, verifies the server gate
// blocks first run with zero implicit /api/ traffic, adds the harness Worker
// as each user's own relay (with real Ed25519 attestation + fingerprint),
// creates identities, pairs, and asserts that the first message and reply
// actually arrive and render on the peer.
import { test, expect } from '@playwright/test';
import { startServer } from './server.mjs';
import {
  seedConsent,
  addServerViaGate,
  createRandomIdentity,
  openAddContact,
} from './helpers.mjs';

let releaseServer;

test.beforeAll(async () => {
  releaseServer = await startServer({ mode: 'release', port: 0 });
});

test.afterAll(async () => {
  await releaseServer?.close();
});

async function addAndOpenContact(page, pubB64) {
  await openAddContact(page);
  const input = page.locator('dialog[open] .add-form-contact .modal-input');
  await input.fill(pubB64);
  await input.press('Enter');
  const contact = page.locator('#msg-contacts .contact:not(.self-card)');
  await expect(contact).toBeVisible();
  await expect(page.locator('#msg-input')).toBeVisible();
  if (await page.evaluate(() => Notification.permission === 'default')) {
    const explanation = page.getByRole('dialog', { name: 'Turn on notifications?' });
    await explanation.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
}

async function say(page, text) {
  await page.locator('#msg-input').fill(text);
  await page.locator('#b-msg-send').click();
}

test('distribution build: server gate -> add own relay -> pair -> first message and reply delivered', async ({ browser }) => {
  test.setTimeout(90_000);
  const aliceCtx = await browser.newContext({
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.211' },
  });
  const bobCtx = await browser.newContext({
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.212' },
  });
  try {
    const alice = await aliceCtx.newPage();
    const bob = await bobCtx.newPage();
    await seedConsent(alice);
    await seedConsent(bob);

    const aliceApiBeforeGate = [];
    const bobApiBeforeGate = [];
    const trackAlice = (req) => { if (new URL(req.url()).pathname.startsWith('/api/')) aliceApiBeforeGate.push(req.url()); };
    const trackBob = (req) => { if (new URL(req.url()).pathname.startsWith('/api/')) bobApiBeforeGate.push(req.url()); };
    alice.on('request', trackAlice);
    bob.on('request', trackBob);

    // 1. Alice boots the distribution artifact: no-default-server flag active, gate visible, setup blocked.
    await alice.goto(releaseServer.url + '/');
    expect(await alice.evaluate(() => window.__BREEZE_NO_DEFAULT_SERVER__)).toBe(true);
    await expect(alice.locator('#msg-server-gate-panel')).toBeVisible();
    await expect(alice.locator('#msg-server-banner')).toBeVisible();
    await expect(alice.locator('#b-msg-setup-random')).toBeHidden();
    await expect(alice.locator('#b-msg-setup')).toBeHidden();
    expect(aliceApiBeforeGate, 'no implicit /api/ traffic before user adds a server').toEqual([]);
    alice.off('request', trackAlice);

    // 2. Alice explicitly adds the harness Worker as her own relay and creates her identity.
    await addServerViaGate(alice, releaseServer.url, {
      expectedFingerprint: releaseServer.relayId.fingerprint,
    });
    const alicePub = await createRandomIdentity(alice, 'Alice', { navigate: false });
    expect(alicePub).toBeTruthy();

    // 3. Bob boots the same distribution artifact, sees the gate, adds the relay, and creates his identity.
    await bob.goto(releaseServer.url + '/');
    expect(await bob.evaluate(() => window.__BREEZE_NO_DEFAULT_SERVER__)).toBe(true);
    await expect(bob.locator('#msg-server-gate-panel')).toBeVisible();
    await expect(bob.locator('#b-msg-setup-random')).toBeHidden();
    expect(bobApiBeforeGate, 'no implicit /api/ traffic before Bob adds a server').toEqual([]);
    bob.off('request', trackBob);

    await addServerViaGate(bob, releaseServer.url, {
      expectedFingerprint: releaseServer.relayId.fingerprint,
    });
    const bobPub = await createRandomIdentity(bob, 'Bob', { navigate: false });
    expect(bobPub).toBeTruthy();

    // 4. Pair both sides over the explicit relay.
    await addAndOpenContact(alice, bobPub);
    await addAndOpenContact(bob, alicePub);

    // 5. Pass/fail bar: the first message actually renders on Bob's screen, and Bob's reply on Alice's.
    await say(alice, 'First message over explicit relay');
    await bob.bringToFront();
    await expect(bob.locator('#msg-messages')).toContainText('First message over explicit relay', { timeout: 25_000 });

    await say(bob, 'First reply over explicit relay');
    await alice.bringToFront();
    await expect(alice.locator('#msg-messages')).toContainText('First reply over explicit relay', { timeout: 25_000 });
  } finally {
    await aliceCtx.close();
    await bobCtx.close();
  }
});
