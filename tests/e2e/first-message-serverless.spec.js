// Distribution-mode E2E (serverless in-person path):
// Serves the real `tools/package-release.sh` distribution artifact where
// `window.__BREEZE_NO_DEFAULT_SERVER__ === true`, clears the server gate on the
// host via "Start a server on this device" and on the guest via the host's
// invite landing (`?add=...` -> "Join <Host> — no server needed"), completes
// mutual in-person pairing + manual WebRTC rendezvous with zero /api/ calls,
// and asserts that the first message and reply actually render on the peer.
import { test, expect } from '@playwright/test';
import { startServer } from './server.mjs';
import {
  seedConsent,
  readMyPub,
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

const readContact = (page, peer) => page.evaluate((peerPub) => new Promise((resolve, reject) => {
  const req = indexedDB.open('breeze-messenger');
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction(['identity', 'contacts'], 'readonly');
    const contact = tx.objectStore('contacts').get(peerPub.slice(0, 12));
    const session = tx.objectStore('identity').get('sess:' + peerPub.slice(0, 12));
    tx.oncomplete = () => {
      resolve({ contact: contact.result, session: !!session.result, pq: !!session.result?.pq });
      db.close();
    };
  };
}), peer);

test('a new phone can restore a file from Settings without creating an account first', async ({ browser }) => {
  const phone = { viewport: { width: 320, height: 568 }, locale: 'ja-JP', isMobile: true, hasTouch: true };
  const source = await browser.newPage(phone);
  const target = await browser.newPage(phone);
  const pass = crypto.randomUUID();
  try {
    for (const page of [source, target]) {
      await page.goto(releaseServer.url);
      await page.locator('.consent-banner button').tap();
    }
    await source.locator('#msg-server-gate-panel .server-gate-local').tap();
    await expect(source.locator('#msg-main')).toBeVisible();
    const original = await readMyPub(source);
    expect(original).toBeTruthy();
    await source.locator('#b-msg-settings').tap();
    await source.locator('[data-action="backup-file"]').tap();
    await source.locator('dialog[open] .modal-input').fill(pass);
    const download = source.waitForEvent('download');
    await source.locator('dialog[open] [value="ok"]').tap();
    const file = await (await download).path();

    await target.locator('#gate-customize').tap();
    await target.locator('#b-msg-setup-restore-toggle').tap();
    expect(await readMyPub(target)).toBeFalsy();
    const picker = target.waitForEvent('filechooser');
    await target.locator('#b-msg-setup-restore').tap();
    await (await picker).setFiles(file);
    await target.locator('dialog[open] .modal-input').fill(pass);
    await target.locator('dialog[open] [value="ok"]').tap();
    await expect(target.locator('#msg-main')).toBeVisible({ timeout: 10_000 });
    expect(await readMyPub(target)).toBe(original);
  } finally {
    await source.close();
    await target.close();
  }
});

test('fresh phones can host and join in one tap after consent, with no account form or notification prompt', async ({ browser }) => {
  const phone = { viewport: { width: 320, height: 568 }, locale: 'ja-JP', isMobile: true, hasTouch: true };
  const host = await browser.newPage(phone);
  const guest = await browser.newPage(phone);
  let inviteUrl, hostName;
  try {
    for (const page of [host, guest]) {
      await page.goto(page === host ? releaseServer.url : inviteUrl);
      const gate = page.locator('#msg-server-gate-panel');
      const start = gate.locator(page === host ? '.server-gate-local' : '.server-gate-join');
      await expect(start).toBeInViewport({ ratio: 1 });
      const consent = page.locator('.consent-banner button');
      await expect(consent).toHaveText('承認');
      await consent.tap();
      const name = await page.locator('#msg-name-random').inputValue();
      expect(name).toBeTruthy();
      await expect(gate).toContainText(name);
      await start.tap();
      await expect(page.locator('#msg-main')).toBeVisible();
      await expect(page.locator('#msg-my-name')).toHaveText(name);
      await expect(gate).toBeHidden();
      await expect(page.locator('#msg-server-banner')).toBeHidden();
      expect(await readMyPub(page)).toBeTruthy();
      if (page === host) {
        hostName = name;
        await host.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: releaseServer.url });
        await host.bringToFront();
        const share = host.locator('#msg-contacts .empty-actions button');
        const pair = host.locator('#msg-host-pair');
        await expect(share).toBeInViewport({ ratio: 1 });
        await expect(pair).toBeInViewport({ ratio: 1 });
        await share.tap();
        const invite = await host.evaluate(() => navigator.clipboard.readText());
        inviteUrl = invite.split('\n').find(line => line.startsWith(releaseServer.url));
        expect(inviteUrl).toBeTruthy();
        expect(new URL(inviteUrl).searchParams.get('name')).toBe(hostName);
        expect(new URL(inviteUrl).searchParams.get('add')).toBe(await readMyPub(host));
        await pair.tap();
        await expect(host.locator('[data-op="output"]')).toHaveValue(/^breeze-inv1z:/);
        await guest.bringToFront();
      }
    }
    await expect(guest.locator('#msg-conv-name')).toContainText(hostName);
    await expect(guest.locator('#msg-input')).toBeVisible();
    await expect(guest.locator('dialog[open]')).toHaveCount(0);
    await guest.locator('#msg-delivery-hint button').tap();
    await expect(guest.locator('[data-op="output"]')).toHaveValue(/^breeze-inv1z:/);
    const pub = await readMyPub(guest);
    await guest.reload();
    await expect(guest.locator('#msg-main')).toBeVisible();
    await expect(guest.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1);
    await expect(guest.locator('.consent-banner')).toHaveCount(0);
    expect(await readMyPub(guest)).toBe(pub);
  } finally {
    await host.close();
    await guest.close();
  }
});

test('distribution build: server gate -> local room + invite landing -> in-person pairing -> first message delivered without any relay', async ({ browser }) => {
  test.setTimeout(180_000);
  const hostCtx = await browser.newContext({
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.213' },
  });
  const guestCtx = await browser.newContext({
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'CF-Connecting-IP': '203.0.113.214' },
  });
  await hostCtx.grantPermissions(['local-network-access', 'clipboard-read', 'clipboard-write'], { origin: releaseServer.url });
  await guestCtx.grantPermissions(['local-network-access'], { origin: releaseServer.url });

  const apiRequests = [];
  try {
    const host = await hostCtx.newPage();
    const guest = await guestCtx.newPage();
    await seedConsent(host);
    await seedConsent(guest);
    for (const p of [host, guest]) {
      p.on('request', (req) => {
        if (new URL(req.url()).pathname.startsWith('/api/')) apiRequests.push(req.url());
      });
    }

    // Use the custom-name route for both peers. It must allow restore before creating any ID.
    await host.goto(releaseServer.url + '/');
    expect(await host.evaluate(() => window.__BREEZE_NO_DEFAULT_SERVER__)).toBe(true);
    await expect(host.locator('#msg-server-gate-panel')).toBeVisible();
    await expect(host.locator('#b-msg-setup-random')).toBeHidden();
    await expect(host.locator('#msg-server-gate-panel .server-gate-local')).toBeVisible();
    await host.locator('#gate-customize').click();
    await expect(host.locator('#msg-server-gate-panel')).toBeHidden();
    await expect(host.locator('#msg-server-banner')).toBeHidden();
    await expect(host.locator('#b-msg-setup-random')).toBeVisible();
    await host.locator('#b-msg-setup-restore-toggle').click();
    await expect(host.locator('#b-msg-setup-restore')).toBeVisible();
    expect(await readMyPub(host)).toBeFalsy();

    const hostPub = await createRandomIdentity(host, 'Host Alice', { navigate: false });
    expect(hostPub).toBeTruthy();
    await expect(host.locator('#msg-host-hint')).toBeVisible();

    // Host copies her invite link through the real UI.
    await openAddContact(host, 'invite');
    const inviteMsg = await host.evaluate(() => navigator.clipboard.readText());
    const urlMatch = inviteMsg.match(/https?:\/\/[^\s\\]+\?add=[^\s\\]+/);
    expect(urlMatch, `invite message should contain an ?add= URL: ${inviteMsg}`).toBeTruthy();
    const inviteUrl = urlMatch[0];

    // 2. Guest opens Host's invite landing URL, sees the gate's "Join Host Alice" button, joins without a server.
    await guest.goto(inviteUrl);
    expect(await guest.evaluate(() => window.__BREEZE_NO_DEFAULT_SERVER__)).toBe(true);
    await expect(guest.locator('#msg-server-gate-panel')).toBeVisible();
    const joinBtn = guest.locator('#msg-server-gate-panel .server-gate-join');
    await expect(joinBtn).toBeVisible();
    await expect(joinBtn).toContainText('Host Alice');
    await guest.locator('#gate-customize').click();
    await expect(guest.locator('#msg-server-gate-panel')).toBeHidden();
    await expect(guest.locator('#msg-server-banner')).toBeHidden();
    await expect(guest.locator('#b-msg-setup-random')).toBeVisible();
    expect(await readMyPub(guest)).toBeFalsy();

    const guestPub = await createRandomIdentity(guest, 'Guest Bob', { navigate: false });
    expect(guestPub).toBeTruthy();
    await expect(guest.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1);

    // 3. Both peers have a pairing entry before sending any messages.
    await host.locator('#msg-host-hint button').click();
    await guest.locator('#msg-delivery-hint button').click();

    for (const p of [host, guest]) {
      await expect(p.locator('[data-op="output"]')).toHaveValue(/^breeze-inv1z:/);
      await expect(p.locator('[data-op="confirm"]')).toBeDisabled();
    }

    const hostCode = await host.locator('[data-op="output"]').inputValue();
    const guestCode = await guest.locator('[data-op="output"]').inputValue();
    for (const [p, peerCode] of [[host, guestCode], [guest, hostCode]]) {
      await p.locator('[data-op="input"]').fill(peerCode);
      await p.locator('[data-op="import"]').click();
      await expect(p.locator('[data-op="fingerprint"]')).toHaveText(/^(\d{5} ){5}\d{5}$/);
    }
    expect(await host.locator('[data-op="fingerprint"]').textContent())
      .toBe(await guest.locator('[data-op="fingerprint"]').textContent());

    for (const [p, peerPub] of [[host, guestPub], [guest, hostPub]]) {
      await p.locator('[data-op="matches"]').check();
      await p.locator('[data-op="confirm"]').click();
      await expect(p.locator('[data-op="status"]')).toContainText('Contact verified');
      const state = await readContact(p, peerPub);
      expect(state.contact?.offlineVerified).toBe(true);
      expect(state.contact?.offlinePairing?.state).toBe('pending');
      const connect = p.locator('[data-op="connect"]');
      const relayOnly = p.locator('[data-op="relay-only"]');
      await expect(relayOnly).toBeChecked();
      await expect(connect).toBeDisabled();
      await relayOnly.uncheck();
      await expect(connect).toBeEnabled();
      await connect.click();
      await expect(p.locator('[data-rv="offer"]')).toBeVisible();
      await expect(p.locator('.rendezvous-dialog')).toBeVisible();
    }

    // 4. Manual WebRTC SDP exchange (zero relay signaling).
    await host.locator('[data-rv="offer"]').click();
    await expect(host.locator('[data-rv="output"]')).toHaveValue(/^breeze-sdp1z:/, { timeout: 65_000 });
    const offer = await host.locator('[data-rv="output"]').inputValue();
    await guest.locator('[data-rv="input"]').fill(offer);
    await guest.locator('[data-rv="apply"]').click();
    await expect(guest.locator('[data-rv="output"]')).toHaveValue(/^breeze-sdp1z:/, { timeout: 65_000 });
    const answer = await guest.locator('[data-rv="output"]').inputValue();
    await host.locator('[data-rv="input"]').fill(answer);
    await host.locator('[data-rv="apply"]').click();

    for (const [p, peerPub] of [[host, guestPub], [guest, hostPub]]) {
      await expect.poll(async () => (await readContact(p, peerPub)).contact?.offlinePairing?.state, { timeout: 30_000 }).toBe('paired');
      await p.locator('[data-rv="close"]').click();
      await expect(p.locator('#msg-conv-status')).toContainText('Direct');
    }

    // 5. Pass/fail bar: the first message actually renders on Guest's screen, and Guest's reply on Host's.
    await host.locator('#msg-input').fill('First in-person message from Host');
    await host.locator('#b-msg-send').click();
    await expect(guest.locator('#msg-messages')).toContainText('First in-person message from Host', { timeout: 20_000 });

    await guest.locator('#msg-input').fill('First in-person reply from Guest');
    await guest.locator('#b-msg-send').click();
    await expect(host.locator('#msg-messages')).toContainText('First in-person reply from Guest', { timeout: 20_000 });

    expect(apiRequests, 'serverless in-person flow must make zero /api/ requests').toEqual([]);
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
});
