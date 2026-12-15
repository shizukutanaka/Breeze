import { test, expect } from '@playwright/test';
import { createIdentity, enableDirectConnections, readMessages } from './helpers.mjs';
import jsQR from 'jsqr';

const readContact = (page, peer) => page.evaluate(peer => new Promise((resolve, reject) => {
  const req = indexedDB.open('breeze-messenger');
  req.onerror = () => reject(req.error);
  req.onsuccess = async () => {
    let db = req.result;
    const vault = window.__breezeVault.getVault();
    if (vault.enabled()) {
      try { db = await vault.database(db); }
      catch (error) { db.close(); reject(error); return; }
    }
    const tx = db.transaction(['identity', 'contacts'], 'readonly');
    tx.onabort = () => { db.close(); reject(tx.error); };
    const contact = tx.objectStore('contacts').get(peer.slice(0, 12));
    const session = tx.objectStore('identity').get('sess:' + peer.slice(0, 12));
    tx.oncomplete = () => { resolve({ contact: contact.result, session: !!session.result, pq: !!session.result?.pq, revision: session.result?.writeId }); db.close(); };
  };
}), peer);
const direct = page => page.evaluate(() => JSON.parse(localStorage.getItem('brz-p2p-direct') || '{}').directAck || 0);
const readOutbox = page => page.evaluate(() => new Promise((resolve, reject) => {
  const req = indexedDB.open('breeze-messenger');
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result, tx = db.transaction('settings', 'readonly');
    const get = tx.objectStore('settings').get('outbox');
    tx.oncomplete = () => { resolve(get.result || {}); db.close(); };
    tx.onerror = () => reject(tx.error);
  };
}));
async function send(from, to, text) {
  const before = await direct(from);
  await from.locator('#msg-input').fill(text); await from.locator('#b-msg-send').click();
  await expect(to.locator('#msg-messages')).toContainText(text);
  await expect.poll(() => direct(from)).toBe(before + 1);
}
async function decodeInvite(page) {
  const code = await page.locator('[data-op="output"]').inputValue();
  const data = await page.locator('[data-op="qr"] canvas').evaluate(c => ({ w: c.width, h: c.height, pixels: Array.from(c.getContext('2d').getImageData(0, 0, c.width, c.height).data) }));
  expect(jsQR(new Uint8ClampedArray(data.pixels), data.w, data.h)?.data).toBe(code);
  return code;
}

async function connect(a, b, ap, bp, blockedStun = false) {
  await a.locator('[data-rv="offer"]').click();
  await expect(a.locator('[data-rv="output"]')).toHaveValue(/^breeze-sdp1z:/, { timeout: 65000 });
  if (blockedStun) {
    expect(await a.evaluate(() => window.__icePeers.at(-1).getConfiguration().iceCandidatePoolSize)).toBe(0);
    expect(await a.evaluate(() => window.__icePeers.at(-1).iceGatheringState)).toBe('gathering');
  }
  const offer = await a.locator('[data-rv="output"]').inputValue();
  await b.locator('[data-rv="input"]').fill(offer); await b.locator('[data-rv="apply"]').click();
  await expect(b.locator('[data-rv="output"]')).toHaveValue(/^breeze-sdp1z:/, { timeout: 65000 });
  await a.locator('[data-rv="input"]').fill(await b.locator('[data-rv="output"]').inputValue()); await a.locator('[data-rv="apply"]').click();
  for (const [page, peer] of [[a, bp], [b, ap]]) {
    await expect.poll(async () => (await readContact(page, peer)).contact?.offlinePairing.state, { timeout: 30000 }).toBe('paired');
    expect((await readContact(page, peer)).pq).toBe(true);
    await page.locator('[data-rv="close"]').click();
    await expect(page.locator('#msg-conv-status')).toContainText('Direct');
  }
}

const vaultPass = 'offline receiver test passphrase';
async function unlock(page) {
  await page.locator('#vault-gate input').fill(vaultPass);
  await page.locator('#vault-gate button').click();
  await expect(page.locator('#vault-gate')).toHaveCount(0);
  await expect(page.locator('#msg-main')).toBeVisible();
}

async function reconnect(a, b, ap, bp) {
  for (const page of [a, b]) {
    await page.locator('#msg-contacts .contact:not(.self-card)').click();
    await page.locator('#msg-input').fill('/rendezvous');
    await page.locator('#msg-input').press('Enter');
    await expect(page.locator('.rendezvous-dialog')).toBeVisible();
  }
  await connect(a, b, ap, bp);
}

async function retryAfterReload(a, b, ap, bp, scenario) {
  const vault = scenario === 'vault abort';
  const failure = vault ? 'abort' : scenario;
  if (vault) {
    // Enabling the vault reloads the app. Complete the in-memory pairing first.
    await b.locator('#msg-input').fill('/vault enable');
    await b.locator('#msg-input').press('Enter');
    await b.locator('dialog[open] button[value="ok"]').click();
    for (const value of [vaultPass, vaultPass, '']) {
      await b.locator('dialog[open] .modal-input').fill(value);
      await b.locator('dialog[open] button[value="ok"]').click();
    }
    await Promise.all([a.reload(), unlock(b)]);
    await reconnect(a, b, ap, bp);
  }
  // Start in the durable outbox so the retry after restart uses the original ciphertext.
  await a.evaluate(() => {
    const ready = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'readyState');
    window.__holdOutbox = true;
    Object.defineProperty(RTCDataChannel.prototype, 'readyState', {
      ...ready, get() { return window.__holdOutbox ? 'closed' : ready.get.call(this); },
    });
  });
  const text = 'Retry after ' + failure;
  await a.locator('#msg-input').fill(text);
  await a.locator('#b-msg-send').click();
  await expect.poll(async () => (await readOutbox(a))[bp]?.length).toBe(1);
  const [queued] = (await readOutbox(a))[bp];
  const id = ap.slice(0, 12) + ':' + queued.ts;
  expect(queued.meta.msgId).toBe(id);
  const copies = async page => (await readMessages(page, { vault: vault && page === b })).filter(m => m.msgId === id);
  const before = await direct(a);
  const revision = async () => (await readContact(b, ap)).revision;
  const previous = await revision();
  expect(previous).toBeTruthy();
  await b.evaluate(({ failure, id, ts, vault }) => {
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.startsWith('{')) {
        const msg = JSON.parse(data);
        if (msg.type === 'ack' && Number(msg.i) === ts) {
          window.__receipt = 'lost ACK';
          return;
        }
      }
      return send.call(this, data);
    };
    if (failure !== 'abort') return;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (this.name === 'messages' && (vault ? args[0].vaultV === 1 : args[0].msgId === id)) {
        this.transaction.addEventListener('abort', () => { window.__receipt = 'abort'; });
        request.addEventListener('success', () => this.transaction.abort());
      }
      return request;
    };
  }, { failure, id, ts: queued.ts, vault });
  await a.evaluate(() => { window.__holdOutbox = false; });
  await expect.poll(() => b.evaluate(() => window.__receipt), { timeout: 30000 }).toBe(failure);
  expect(await copies(b)).toHaveLength(failure === 'abort' ? 0 : 1);
  await expect(b.locator('#msg-messages .msg').filter({ hasText: text })).toHaveCount(failure === 'abort' ? 0 : 1);
  if (failure === 'abort') expect(await revision()).toBe(previous);
  else expect(await revision()).not.toBe(previous);
  expect(await direct(a)).toBe(before);
  expect((await readOutbox(a))[bp][0].env.payload).toBe(queued.env.payload);

  await Promise.all([a.reload(), b.reload()]);
  if (vault) await unlock(b);
  await a.evaluate(({ ts, payload }) => {
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && data.startsWith('{')) {
        const msg = JSON.parse(data);
        if (msg.type === 'msg' && msg.ts === ts) window.__samePayload = msg.payload === payload;
      }
      return send.call(this, data);
    };
  }, queued.env);
  await reconnect(a, b, ap, bp);
  await expect.poll(() => a.evaluate(() => window.__samePayload), { timeout: 40000 }).toBe(true);
  await expect.poll(async () => (await readOutbox(a))[bp]?.length || 0, { timeout: 15000 }).toBe(0);
  expect(await direct(a)).toBe(before + 1);
  expect((await copies(a))[0].ack).toBe(true);
  expect((await copies(b)).map(m => m.text)).toEqual([text]);
  await send(a, b, 'New message after retry');
  expect(await copies(b)).toHaveLength(1);
  await expect(b.locator('#msg-messages .msg').filter({ hasText: text })).toHaveCount(1);
  if (vault) {
    await b.reload();
    await unlock(b);
    await b.locator('#msg-contacts .contact:not(.self-card)').click();
    await expect(b.locator('#msg-messages .msg').filter({ hasText: text })).toHaveCount(1);
  }
}

for (const scenario of ['normal', 'blocked STUN', 'abort', 'lost ACK', 'vault abort']) {
  const blockedStun = scenario === 'blocked STUN';
  const retry = scenario !== 'normal' && !blockedStun;
  const title = retry ? 'offline outbox retries identical ciphertext after reload and ' + scenario
    : `fresh contacts pair, confirm and exchange direct messages with all API access blocked before identity creation${blockedStun ? ' and unreachable STUN' : ''}`;
  test(title, async ({ browser }) => runPair(browser, scenario, blockedStun, retry));
}

async function runPair(browser, scenario, blockedStun, retry) {
  test.setTimeout(240000);
  const contexts = [], pages = [], successes = [], signals = [];
  try {
    for (let i = 0; i < 2; i++) {
      const context = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${191 + i}` } });
      await context.grantPermissions(['local-network-access'], { origin: `http://127.0.0.1:${process.env.E2E_PORT || 8787}` });
      contexts.push(context);
      if (retry) await context.addInitScript(() => localStorage.setItem('brz-hide-typing', '1'));
      await context.addInitScript(blockedStun => {
        const Native = window.RTCPeerConnection;
        window.__iceTrace = []; window.__icePeers = [];
        window.RTCPeerConnection = class extends Native {
          constructor(config) {
            if (blockedStun) config = { ...config, iceServers: [{ urls: 'stun:192.0.2.1:3478' }] };
            super(config);
            const pc = window.__icePeers.push(this) - 1;
            const types = () => (this.localDescription?.sdp.match(/ typ (\w+)/g) || []).map(s => s.slice(5));
            const record = (event, detail = {}) => window.__iceTrace.push({ pc, ms: Math.round(performance.now()), event, state: this.iceGatheringState, types: types(), ...detail });
            record('created', { servers: config.iceServers.map(s => s.urls), pool: config.iceCandidatePoolSize });
            this.addEventListener('icegatheringstatechange', () => record('gathering'));
            this.addEventListener('icecandidate', e => record('candidate', { candidateType: e.candidate?.type || null }));
            this.addEventListener('icecandidateerror', e => record('candidate-error', { url: e.url, code: e.errorCode, text: e.errorText }));
            const apply = this.setLocalDescription;
            this.setLocalDescription = async (...args) => { record('set-local'); const r = await apply.apply(this, args); record('local-set', { kind: this.localDescription.type }); return r; };
          }
        };
      }, blockedStun);
      const page = await context.newPage(); pages.push(page);
      page.on('response', r => { if (r.url().includes('/api/') && r.ok()) successes.push(r.url()); });
      await context.route('**/api/**', async route => { if (new URL(route.request().url()).pathname === '/api/signal') signals.push(route.request().postData()); await route.abort('failed'); });
      await page.goto('/');
    }
    const [a, b] = pages;
    const ap = await createIdentity(a, 'Offline Alice', { navigate: false }), bp = await createIdentity(b, 'Offline Bob', { navigate: false });
    for (const page of pages) {
      await enableDirectConnections(page);
      await page.locator('#contact-filter').fill('/offlinepair'); await page.locator('#contact-filter').press('Enter');
      await expect(page.locator('[data-op="output"]')).toHaveValue(/^breeze-inv1z:/);
      await expect(page.locator('[data-op="confirm"]')).toBeDisabled();
    }
    const ac = await decodeInvite(a), bc = await decodeInvite(b);
    for (const [page, code, peer] of [[a, bc, bp], [b, ac, ap]]) {
      await page.locator('[data-op="input"]').fill(code); await page.locator('[data-op="import"]').click();
      await expect(page.locator('[data-op="fingerprint"]')).toHaveText(/^(\d{5} ){5}\d{5}$/);
      expect((await readContact(page, peer)).contact).toBeUndefined();
      await expect(page.locator('[data-op="confirm"]')).toBeDisabled();
    }
    expect(await a.locator('[data-op="fingerprint"]').textContent()).toBe(await b.locator('[data-op="fingerprint"]').textContent());
    for (const [page, peer] of [[a, bp], [b, ap]]) {
      await page.locator('[data-op="matches"]').check(); await page.locator('[data-op="confirm"]').click();
      await expect(page.locator('[data-op="status"]')).toContainText('Contact verified');
      const state = await readContact(page, peer);
      expect(state.session).toBe(false); expect(state.contact.offlinePairing.state).toBe('pending'); expect(state.contact.offlineVerified).toBe(true);
      await page.locator('[data-op="close"]').click();
      await page.locator('#msg-contacts .contact:not(.self-card)').click();
      await page.locator('#msg-input').fill('/rendezvous'); await page.locator('#msg-input').press('Enter');
      await expect(page.locator('.rendezvous-dialog')).toBeVisible();
    }
    await connect(a, b, ap, bp, blockedStun);
    await send(a, b, 'New offline contact: hello'); await send(b, a, 'New offline contact: reply');
    if (retry) await retryAfterReload(a, b, ap, bp, scenario);
    else if (!blockedStun) {
      await a.locator('#b-msg-timer').click();
      await expect(a.locator('#b-msg-timer')).toHaveText('30s');
      await a.evaluate(() => {
        const ready = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'readyState');
        window.__holdOutbox = true;
        Object.defineProperty(RTCDataChannel.prototype, 'readyState', { ...ready, get() { return window.__holdOutbox ? 'closed' : ready.get.call(this); } });
      });
      const before = await direct(a);
      const text = 'Queued without relay, recovered by ACK';
      await a.locator('#msg-input').fill(text); await a.locator('#b-msg-send').click();
      await expect.poll(async () => (await readOutbox(a))[bp]?.length).toBe(1);
      const queued = (await readOutbox(a))[bp][0];
      expect(queued.meta.msgId).toBe(ap.slice(0, 12) + ':' + queued.ts);
      expect(queued.meta.disappearAt - queued.ts).toBe(30000);
      expect(queued.env.ts).toBe(queued.ts);
      await expect(b.locator('#msg-messages')).not.toContainText(text);
      await a.evaluate(() => { window.__holdOutbox = false; });
      await expect(b.locator('#msg-messages')).toContainText(text, { timeout: 20000 });
      await expect.poll(() => direct(a), { timeout: 10000 }).toBe(before + 1);
      await expect.poll(async () => (await readOutbox(a))[bp]?.length || 0).toBe(0);
      const received = (await readMessages(b)).filter(m => m.msgId === queued.meta.msgId);
      expect(received).toHaveLength(1);
      expect(received[0].disappearAt).toBe(queued.meta.disappearAt);
      const stored = (await readMessages(a)).find(m => m.msgId === queued.meta.msgId);
      expect(stored.ack).toBe(true);
      expect(stored.disappearAt).toBe(queued.meta.disappearAt);

      // A request can succeed before the transaction aborts. Exercise this
      // ordering on the real receiver DB and check both ends of the channel.
      await b.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          const request = put.apply(this, args);
          if (this.name === 'messages' && args[0].mine === false) {
            IDBObjectStore.prototype.put = put;
            this.transaction.addEventListener('abort', () => { window.__abortedReceipt = true; });
            request.addEventListener('success', () => this.transaction.abort());
          }
          return request;
        };
      });
      const uncommitted = 'Transaction aborted after write';
      const previous = await direct(a);
      const missed = () => a.evaluate(() => JSON.parse(localStorage.getItem('brz-p2p-direct') || '{}').directNoAck || 0);
      const beforeAbort = await missed();
      await a.locator('#msg-input').fill(uncommitted);
      await a.locator('#b-msg-send').click();
      await expect.poll(() => b.evaluate(() => window.__abortedReceipt)).toBe(true);
      await expect.poll(missed, { timeout: 10000 }).toBe(beforeAbort + 1);
      await send(a, b, 'Next write commits');
      expect((await readMessages(b)).some(m => m.text === uncommitted)).toBe(false);
      const original = (await readMessages(a)).find(m => m.text === uncommitted);
      expect(original).toBeDefined();
      expect(original.ack).not.toBe(true);
      expect(await direct(a)).toBe(previous + 1);
      await expect(b.locator('#msg-messages')).not.toContainText(uncommitted);
    }
    expect(signals).toEqual([]); expect(successes).toEqual([]);
    console.log('offline before identity setup: mutual fingerprint confirmation + PQXDH + bidirectional DC/direct ACK; zero signal requests and successful relay responses');
  } finally {
    for (const [i, page] of pages.entries()) {
      console.log('offline ICE ' + i + ': ' + JSON.stringify(await page.evaluate(() => window.__iceTrace)));
    }
    for (const context of contexts) await context.close();
  }
}
