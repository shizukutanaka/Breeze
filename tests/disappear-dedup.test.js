import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

// Expired disappearing messages must be swept by exactly one periodic timer. For a
// while a 30s duplicate shadowed the canonical 10s sweep, doubling full-store scans
// and making deletion timing depend on which timer happened to fire first. The sweep
// is now a self-rescheduling timeout chain so it can honour the power-mode floor.
function cleanupBlock() {
  return readFileSync(new URL('../src/app/disappearing.js', import.meta.url), 'utf8');
}
const sweepLines = () => [...html.matchAll(/_expiry\?\.start\(\)/g)];

describe('disappearing-message cleanup deduplication', () => {
  it('has exactly one periodic disappearAt expiry sweep', () => {
    expect(sweepLines()).toHaveLength(1);
    expect(cleanupBlock()).toContain('await D.del(r.msgId)');
    expect(html).toContain("all: () => dbGetAll('messages', true)");
  });

  it('keeps the surviving sweep power-aware and registered with CONFIG.DISAPPEAR_CHECK_MS', () => {
    const block = cleanupBlock();
    expect(html).toContain('checkMs: CONFIG.DISAPPEAR_CHECK_MS');
    expect(block).toContain('Math.max(D.checkMs, D.floor())');
    expect(block).toContain('D.schedule(() => tick(gen), Math.max(D.checkMs, D.floor()))');
    expect(block).toContain('gen === generation');
    expect(block).toContain('D.cancel(timer)');
    expect(block).not.toContain('_intervals.push(setInterval(');
  });

  it('removes the duplicate cleanup debug tag', () => {
    expect(html.includes('disappear-cleanup')).toBe(false);
  });

  it('tears down factory timers and chunks on account switch and never references the removed chunk map', () => {
    expect(html).not.toContain('_fileChunks');
    const cleanup = html.slice(html.indexOf('function _registerMessengerCleanup()'), html.indexOf('// Everything a live session needs'));
    expect(cleanup).toContain('_expiry?.clear(); _files?.clear();');
  });

  it('preserves stored authenticated content and its deadline for a manual retry', () => {
    const retry = html.slice(html.indexOf("if (e.target.closest('[data-action=\"retry-msg\"]'))"), html.indexOf('// Backup/Restore'));
    expect(retry).toContain("_expiryModule.encodeExpiry(stored.text, stored, 'text')");
    expect(retry).toContain("queueOutbox(retryContact.pubB64, _expiryModule.encodeExpiry(stored.text, stored, 'text'), stored)");
    const outbox = readFileSync(new URL('../src/app/outbox.js', import.meta.url), 'utf8');
    expect(outbox).toContain('disappearAt: item.meta?.disappearAt');
  });
});
