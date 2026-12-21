import { test, expect } from '@playwright/test';
import { createIdentity, openAddContact, readMessages } from './helpers.mjs';

test('changing chats cancels dictation and recording; a fresh recording still sends', async ({ browser }) => {
  test.setTimeout(120000);
  const contexts = [];
  try {
    for (const n of [221, 222, 223]) contexts.push(await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'CF-Connecting-IP': `203.0.113.${n}` } }));
    const [alice, bob, carol] = await Promise.all(contexts.map(c => c.newPage()));
    await alice.addInitScript(() => {
      window.micStops = 0;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
        getUserMedia: async () => ({ getTracks: () => [{ stop() { window.micStops++; } }] }),
      } });
      window.SpeechRecognition = class {
        start() {
          const result = this.onresult;
          window.dictate = transcript => result({ results: [{ isFinal: true, 0: { transcript } }] });
        }
        stop() {}
        abort() { window.dictationAborted = true; }
      };
      window.AudioContext = undefined; window.webkitAudioContext = undefined;
      window.MediaRecorder = class {
        static isTypeSupported() { return true; }
        constructor(stream, opts) { this.stream = stream; this.mimeType = opts.mimeType; this.state = 'inactive'; }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(256)]) }); queueMicrotask(() => this.onstop?.()); }
      };
    });
    await createIdentity(alice, 'Voice Alice');
    const bp = await createIdentity(bob, 'Voice Bob'), cp = await createIdentity(carol, 'Voice Carol');
    async function add(pub, name) {
      await openAddContact(alice);
      const input = alice.locator('dialog[open] .add-form-contact .modal-input');
      const link = new URL('/', alice.url()); link.searchParams.set('add', pub); link.searchParams.set('name', name);
      await input.fill(link.href); await input.press('Enter'); await expect(input).toBeHidden();
    }
    const row = name => alice.locator('#msg-contacts .contact:not(.self-card)').filter({ has: alice.locator('.name', { hasText: name }) });
    await add(bp, 'Bob'); await add(cp, 'Carol');
    const input = alice.locator('#msg-input'), dictation = alice.locator('#b-msg-stt');
    await row('Carol').click();
    await input.fill('Only for Carol');
    await row('Bob').click();
    await dictation.dispatchEvent('click');
    await alice.evaluate(() => window.dictate('Only for Bob'));
    await expect(input).toHaveValue('Only for Bob');
    await row('Carol').click();
    await alice.evaluate(() => window.dictate('Late private text for Bob'));
    await expect(input).toHaveValue('Only for Carol');
    expect(await alice.evaluate(() => window.dictationAborted)).toBe(true);
    await expect(dictation).toHaveAttribute('aria-pressed', 'false');
    await row('Bob').click();
    await expect(input).toHaveValue('Only for Bob');
    await alice.locator('#b-msg-voice').dispatchEvent('click');
    await expect(alice.locator('#b-msg-voice')).toHaveAttribute('aria-pressed', 'true');
    await row('Carol').click();
    expect(await alice.evaluate(() => window.micStops)).toBe(1);
    await expect(alice.locator('#voice-rec-indicator')).toHaveCount(0);
    await expect(alice.locator('#b-msg-voice')).toHaveAttribute('aria-pressed', 'false');
    expect((await readMessages(alice)).filter(m => m.mine && m.fileData)).toEqual([]);
    await row('Bob').click();
    await alice.locator('#b-msg-voice').dispatchEvent('click');
    await expect(alice.locator('#b-msg-voice')).toHaveAttribute('aria-pressed', 'true');
    await alice.locator('#b-msg-voice').dispatchEvent('click');
    await expect.poll(async () => (await readMessages(alice)).filter(m => m.mine && m.fileData).length).toBe(1);
    const sent = (await readMessages(alice)).find(m => m.mine && m.fileData);
    expect(sent.contactId).toBe(bp.slice(0, 12));
    expect(JSON.parse(sent.fileData).mime).toContain('audio/webm');
    await alice.reload(); await row('Bob').click();
    expect((await readMessages(alice)).filter(m => m.mine && m.fileData)).toHaveLength(1);
    expect((await readMessages(carol)).filter(m => m.fileData)).toEqual([]);
  } finally { for (const c of contexts) await c.close(); }
});
