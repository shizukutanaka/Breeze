import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from './e2e/server.mjs';

describe('tests/e2e/server.mjs harness', () => {
  it('source mode serves index.html (200) with local API rewrite, 404 for missing files, and an attestable relay key', async () => {
    const srv = await startServer({ mode: 'source', port: 0 });
    try {
      const rootRes = await fetch(srv.url + '/');
      expect(rootRes.status).toBe(200);
      const html = await rootRes.text();
      expect(html).toContain("const API = globalThis.__BREEZE_NO_DEFAULT_SERVER__ === true ? '' : '/api';");
      expect(rootRes.headers.get('content-security-policy')).toContain("script-src 'self' 'sha256-");

      const missingRes = await fetch(srv.url + '/does-not-exist-e2e-check.txt');
      expect(missingRes.status).toBe(404);

      const healthRes = await fetch(srv.url + '/api/health');
      expect(healthRes.status).toBe(200);
      const health = await healthRes.json();
      expect(health.relayKey).toBe(srv.relayId.publicKey);

      const attestRes = await fetch(srv.url + '/api/relay/attest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nonce: 'e2e_test_nonce_1234' }),
      });
      expect(attestRes.status).toBe(200);
      const attest = await attestRes.json();
      expect(attest.ok).toBe(true);
      expect(attest.relayKey).toBe(srv.relayId.publicKey);
      expect(typeof attest.sig).toBe('string');
    } finally {
      await srv.close();
    }
  });

  it('returns HTTP 500 with an explicit error message (never 404) when index.html API line fails to match API_LINE_RE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'breeze-e2e-mismatch-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><script>const API = "/changed";</script>');
    const srv = await startServer({ mode: 'source', port: 0, serveRoot: dir });
    try {
      const res = await fetch(srv.url + '/');
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(body).toContain('API_LINE_RE');
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('release mode serves tools/package-release.sh output with no-default-server-flag.js enabled', async () => {
    const srv = await startServer({ mode: 'release', port: 0 });
    try {
      const rootRes = await fetch(srv.url + '/');
      expect(rootRes.status).toBe(200);
      const html = await rootRes.text();
      expect(html).toContain('src="./no-default-server-flag.js"');
      // Release mode must NOT rewrite the API line — the flag keeps API === ''.
      expect(html).toContain("location.hostname === 'localhost' || location.hostname === '127.0.0.1'");

      const flagRes = await fetch(srv.url + '/no-default-server-flag.js');
      expect(flagRes.status).toBe(200);
      expect(await flagRes.text()).toContain('window.__BREEZE_NO_DEFAULT_SERVER__ = true;');
    } finally {
      await srv.close();
    }
  }, 30_000);
});
