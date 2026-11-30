// SHARE_PLAN stage 4 step 3 — history transfer wiring pins.
// The pure packing/validation logic is unit-tested in
// tests/history-sync.test.js (including the byte-identity round trip).
// These pins hold the deployed wiring to the design: chunks ride the
// self-sync channel, the receiver is gated on the verified device
// registry, and the import never overwrites local records.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

describe('history sync wiring (deployed inline)', () => {
  it('bridges the module and defines the sender/collection once', () => {
    expect(html).toContain("window.__breezeHistory = { chunkHistoryRecords, parseHistoryChunk, planHistoryImport, createHistorySender, createHistoryReceiver, insertHistoryRecord, HISTORY_MAX_CHUNKS }");
    expect(html.match(/const _sendHistoryTo = /g)).toHaveLength(1);
    expect(html.match(/async function _collectHistory\(/g)).toHaveLength(1);
  });

  it('the sender encrypts chunks to the device and tags them historySync', () => {
    // The sender body lives in src/app/history-sync.js since the stage 5
    // step 3 line-budget move; the design pins follow it there.
    const mod = readFileSync(new URL('../src/app/history-sync.js', import.meta.url), 'utf8');
    const start = mod.indexOf('export function createHistorySender(');
    const body = mod.slice(start);
    expect(body).toContain('D.encryptFor(packed.chunks[i], devPub)');
    expect(body).toContain('selfSync: true, historySync: true');
    expect(body).toContain('hTid: tid, hIdx: i, hTotal: packed.chunks.length');
    expect(body).toContain('groupHistoryAllowed(group, devPub, D)');
    expect(html).toContain('createHistorySender({ collect: _collectHistory, dbGetAll, encryptFor, relaySend,');
  });

  it('the receiver branch is gated on the verified registry and imports via the module', () => {
    const body = readFileSync(new URL('../src/app/history-sync.js', import.meta.url), 'utf8');
    expect(html).toContain('return _historyReceiver?.receive(msg)');
    expect(html).toContain('devices: _myOtherDevices, authority: _deviceRevocation');
    expect(body).toContain('(await D.devices()).includes(msg.fromPub)');
    expect(body).toContain('parseHistoryChunk(text)');
    expect(body).toContain('planHistoryImport(all, target.id, existing)');
    expect(body).toContain("D.dbPut('settings', asm, key)");
    expect(html).toContain('insertHistoryRecord(db, await _msgSealRecord(r))');
  });

  it('the link flow offers the transfer and /history re-offers it', () => {
    // The offer lives in the device-link module since the stage 5 step 5 move.
    const dl = readFileSync(new URL('../src/app/device-link.js', import.meta.url), 'utf8');
    expect(dl).toContain("if (await D.showConfirm(D.t('histSendAsk')))");
    expect(html).toContain("if (val === '/history') {");
  });

  it('the new strings exist in English and Japanese', () => {
    for (const key of ['histSendAsk', 'histSent', 'histEmpty', 'histNoDevices', 'histReceived']) {
      expect(html, `en ${key}`).toContain(key + ':');
    }
    const ja = JSON.parse(readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8'));
    for (const key of ['histSendAsk', 'histSent', 'histEmpty', 'histNoDevices', 'histReceived']) {
      expect(typeof ja[key], `ja ${key}`).toBe('string');
      expect(ja[key].length, `ja ${key}`).toBeGreaterThan(3);
    }
  });

  it('the service worker precaches the module', () => {
    expect(sw).toContain("'/src/app/history-sync.js'");
  });
});
