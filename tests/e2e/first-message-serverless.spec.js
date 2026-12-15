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
  enableDirectConnections,
  readMessages,
  readOutbox,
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

// A and C already know each other. D declines pickup. B carries both
// messages, pairing with C only after the sender has left.
test('offline relay falls back after a refusal and resumes without duplicate delivery', async ({ browser }) => {
  test.setTimeout(180_000);
  const contexts = [];
  const apiCalls = [];
  async function phone(name, locale = 'en-US') {
    const context = await browser.newContext({ serviceWorkers: 'block', locale });
    contexts.push(context);
    context.setDefaultTimeout(10_000);
    await context.grantPermissions(['local-network-access', 'notifications'], { origin: releaseServer.url });
    context.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/api/')) apiCalls.push(path);
    });
    const page = await context.newPage();
    await seedConsent(page);
    await page.goto(releaseServer.url);
    await page.locator('#gate-customize').click();
    const pub = await createRandomIdentity(page, name, { navigate: false });
    await enableDirectConnections(page);
    return { context, page, pub, locale };
  }

  async function pair(left, right) {
    for (const { page } of [left, right]) {
      const search = page.locator('#contact-filter');
      await search.fill('/offlinepair');
      await search.press('Enter');
      await expect(page.locator('[data-op="output"]')).toHaveValue(/^breeze-inv1z:/);
    }
    const sides = [[left, right], [right, left]];
    for (const [{ page }, other] of sides) {
      const code = await other.page.locator('[data-op="output"]').inputValue();
      await page.locator('[data-op="input"]').fill(code);
      await page.locator('[data-op="import"]').click();
      await expect(page.locator('[data-op="fingerprint"]')).toHaveText(/^(\d{5} ){5}\d{5}$/);
      await expect(page.locator('[data-op="matches"]')).toBeVisible();
    }
    expect(await left.page.locator('[data-op="fingerprint"]').textContent())
      .toBe(await right.page.locator('[data-op="fingerprint"]').textContent());
    for (const { page } of [left, right]) {
      await page.locator('[data-op="matches"]').check();
      await page.locator('[data-op="confirm"]').click();
      await page.locator('[data-op="connect"]').click();
    }
    await connect(left, right);
  }

  async function connect(left, right) {
    const sides = [[left, right], [right, left]];
    await left.page.locator('[data-rv="offer"]').click();
    for (const [{ page }, other] of sides) {
      const output = page.locator('[data-rv="output"]');
      await expect(output).toHaveValue(/^breeze-sdp1z:/, { timeout: 65_000 });
      await other.page.locator('[data-rv="input"]').fill(await output.inputValue());
      await other.page.locator('[data-rv="apply"]').click();
    }
    for (const [{ page, locale }, other] of sides) {
      await expect.poll(async () => (await readContact(page, other.pub)).contact?.offlinePairing?.state,
        { timeout: 30_000 }).toBe('paired');
      await page.locator('[data-rv="close"]').click();
      await expect(page.locator('#msg-conv-status')).toContainText(locale === 'ja-JP' ? /直接接続|P2P 直接/ : 'Direct');
    }
  }

  try {
    const sender = await phone('Alice', 'ja-JP');
    const holder = await phone('Bob');
    const recipient = await phone('Carol');
    await pair(sender, recipient);
    await recipient.page.goto('about:blank');
    await sender.page.reload();
    await expect(sender.page.locator('#msg-main')).toBeVisible();
    const selectRecipient = () => sender.page.locator('#msg-contacts .contact').filter({ hasText: 'Carol' }).click();
    const send = async text => {
      await sender.page.locator('#msg-input').fill(text);
      await sender.page.locator('#b-msg-send').click();
      await expect.poll(async () => (await readMessages(sender.page)).some(m => m.text === text)).toBe(true);
      return (await readMessages(sender.page)).find(m => m.text === text);
    };
    await selectRecipient();
    const first = await send('Are you on the train?');
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('Carolさんへの配達確認待ち（1件）');
    const paused = await phone('Dana');
    await paused.page.locator('#b-msg-settings').click();
    await paused.page.locator('[data-setting="mesh-relay-enabled"]').uncheck();
    await paused.page.locator('#b-settings-back').click();
    await pair(sender, paused);
    await expect.poll(async () => (await readOutbox(sender.page))[recipient.pub]?.[0]?.meshOffers,
      { timeout: 12_000 }).toEqual([{ pub: paused.pub, held: false }]);
    await paused.page.locator('#b-msg-settings').click();
    await expect(paused.page.locator('[data-mesh-relay-held]')).toHaveText(/: 0$/);
    await selectRecipient();
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('Breezeを開いておくと自動で再試行します');
    await paused.page.close();
    await sender.page.reload();
    await expect(sender.page.locator('#msg-main')).toBeVisible();
    await holder.page.locator('#b-msg-settings').click();
    const count = holder.page.locator('[data-mesh-relay-held]');
    await expect(count).toHaveText(/: 0$/);
    const persist = holder.page.locator('[data-setting="mesh-relay-persist"]');
    await expect(persist).not.toBeChecked();
    await holder.page.locator('#b-settings-back').click();
    await pair(sender, holder);
    await holder.page.locator('#b-msg-settings').click();
    await expect(count).toHaveText(/: 1$/, { timeout: 12_000 });
    await selectRecipient();
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('うち1件は中継端末が受け付けました');

    // B closes before meeting C. A must recover the same ciphertext
    // when the two reconnect, even after both have restarted.
    const beforeRestart = (await readOutbox(sender.page))[recipient.pub][0];
    await holder.page.reload();
    await holder.page.locator('#b-msg-settings').click();
    await expect(count).toHaveText(/: 0$/);
    await persist.check();
    await holder.page.locator('#b-settings-back').click();
    await sender.page.reload();
    for (const [phone, name] of [[sender, 'Bob'], [holder, 'Alice']]) {
      await phone.page.locator('#msg-contacts .contact').filter({ hasText: name }).click();
      await phone.page.locator('#msg-input').fill('/rendezvous');
      await phone.page.locator('#msg-input').press('Enter');
    }
    await connect(sender, holder);
    await holder.page.locator('#b-msg-settings').click();
    await expect(count).toHaveText(/: 1$/, { timeout: 15_000 });
    await expect.poll(async () => (await readOutbox(sender.page))[recipient.pub][0].meshOffers)
      .toEqual(beforeRestart.meshOffers);
    expect((await readOutbox(sender.page))[recipient.pub][0].env).toEqual(beforeRestart.env);
    await selectRecipient();
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('うち1件は中継端末が受け付けました');
    const enabled = holder.page.locator('[data-setting="mesh-relay-enabled"]');
    await enabled.uncheck();
    const second = await send('See you at the station');
    await expect.poll(async () => (await readOutbox(sender.page))[recipient.pub]?.[1]?.meshOffers,
      { timeout: 12_000 }).toEqual([{ pub: holder.pub, held: false }]);
    await expect(count).toHaveText(/: 1$/);
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('配達確認待ち（2件）。うち1件は中継端末が受け付けました');
    await enabled.check();
    await expect(count).toHaveText(/: 2$/, { timeout: 12_000 });
    await expect(sender.page.locator('#msg-delivery-hint')).toContainText('うち2件は中継端末が受け付けました');
    expect((await readMessages(holder.page)).some(m => [first.text, second.text].includes(m.text))).toBe(false);
    await sender.page.close();
    await holder.page.reload();
    await holder.page.locator('#b-msg-settings').click();
    await expect(count).toHaveText(/: 2$/);
    await holder.page.locator('#b-settings-back').click();
    await recipient.page.goto(releaseServer.url);
    await pair(holder, recipient);
    await recipient.page.locator('#msg-contacts .contact').filter({ hasText: 'Alice' }).click();
    for (const sent of [first, second]) {
      await expect(recipient.page.locator('#msg-messages')).toContainText(sent.text);
      const received = (await readMessages(recipient.page)).filter(m => m.text === sent.text);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ msgId: sent.msgId, ts: sent.ts, contactId: sender.pub.slice(0, 12) });
    }
    await holder.page.locator('#b-msg-settings').click();
    await expect(count).toHaveText(/: 0$/);

    // A carrier cannot confirm delivery. Once A and C meet again, C
    // should acknowledge both originals without creating another copy.
    sender.page = await sender.context.newPage();
    await sender.page.setViewportSize({ width: 320, height: 568 });
    await sender.page.goto(releaseServer.url);
    await selectRecipient();
    const ids = [first.msgId, second.msgId];
    const confirmed = async () => (await readMessages(sender.page)).filter(m => ids.includes(m.msgId) && m.ack).length;
    expect(await confirmed()).toBe(0);
    const hint = sender.page.locator('#msg-delivery-hint');
    await expect(hint).toContainText('うち2件は中継端末が受け付けました');
    await expect(hint).toBeInViewport({ ratio: 1 });
    await expect(sender.page.locator('#msg-input')).toBeInViewport({ ratio: 1 });
    await hint.getByRole('button', { name: '接続コードを交換' }).click();
    await recipient.page.locator('#msg-input').fill('/rendezvous');
    await recipient.page.locator('#msg-input').press('Enter');
    await connect(sender, recipient);
    await expect.poll(confirmed, { timeout: 15_000 }).toBe(2);
    await expect(sender.page.locator('#msg-delivery-hint')).toBeHidden();
    const history = await readMessages(recipient.page);
    for (const sent of [first, second]) {
      expect(history.filter(m => m.text === sent.text).map(m => m.msgId)).toEqual([sent.msgId]);
    }
    expect(apiCalls).toEqual([]);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});
