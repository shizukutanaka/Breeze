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
  createRandomIdentity,
  enableDirectConnections,
  openAddContact,
  readMessages,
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

    // 1. Host boots the distribution build, sees the gate, starts a local room ("on this device").
    await host.goto(releaseServer.url + '/');
    expect(await host.evaluate(() => window.__BREEZE_NO_DEFAULT_SERVER__)).toBe(true);
    await expect(host.locator('#msg-server-gate-panel')).toBeVisible();
    await expect(host.locator('#b-msg-setup-random')).toBeHidden();
    await host.locator('#msg-server-gate-panel .server-gate-local').click();
    await expect(host.locator('#msg-server-gate-panel')).toBeHidden();
    await expect(host.locator('#msg-server-banner')).toBeHidden();
    await expect(host.locator('#b-msg-setup-random')).toBeVisible();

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
    await joinBtn.click();
    await expect(guest.locator('#msg-server-gate-panel')).toBeHidden();
    await expect(guest.locator('#msg-server-banner')).toBeHidden();
    await expect(guest.locator('#b-msg-setup-random')).toBeVisible();

    const guestPub = await createRandomIdentity(guest, 'Guest Bob', { navigate: false });
    expect(guestPub).toBeTruthy();
    await expect(guest.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(1);

    // 3. Both sides allow direct WebRTC connections and open in-person pairing.
    await enableDirectConnections(host);
    await enableDirectConnections(guest);

    // Host opens pairing directly from the host waiting hint; Guest opens via /offlinepair.
    await host.locator('#msg-host-hint button').click();
    await guest.locator('#contact-filter').fill('/offlinepair');
    await guest.locator('#contact-filter').press('Enter');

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
      await p.locator('[data-op="close"]').click();
      await p.locator('#msg-contacts .contact:not(.self-card)').first().click();
      await p.locator('#msg-input').fill('/rendezvous');
      await p.locator('#msg-input').press('Enter');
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

    // With no configured mailbox, a missing direct ACK must still trigger a retry.
    await guest.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (this.name === 'messages' && args[0].mine === false) {
          IDBObjectStore.prototype.put = put;
          this.transaction.addEventListener('abort', () => { window.__abortedId = args[0].msgId; });
          request.addEventListener('success', () => this.transaction.abort());
        }
        return request;
      };
    });
    const retryText = 'Retry direct without a mailbox';
    await host.locator('#msg-input').fill(retryText);
    await host.locator('#b-msg-send').click();
    await expect.poll(() => guest.evaluate(() => window.__abortedId)).toBeTruthy();
    const msgId = await guest.evaluate(() => window.__abortedId);
    await expect(guest.locator('#msg-messages')).toContainText(retryText, { timeout: 20_000 });
    await expect.poll(async () => (await readMessages(host)).find(m => m.msgId === msgId)?.ack).toBe(true);
    expect((await readMessages(guest)).filter(m => m.text === retryText).map(m => m.msgId)).toEqual([msgId]);

    expect(apiRequests, 'serverless in-person flow must make zero /api/ requests').toEqual([]);
  } finally {
    await hostCtx.close();
    await guestCtx.close();
  }
});
