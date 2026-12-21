import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { buildRelayEnv, createRelayServer } from '../../server/node-host.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
test.use({ serviceWorkers: 'block' });

test('browser fetch receives the Node relay size limit instead of a network error', async ({ page }) => {
  const db = new DatabaseSync(':memory:');
  const server = createRelayServer({ env: buildRelayEnv({ db, source: {} }) });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    // Use the actual Node HTTP adapter, not the Playwright worker fixture.
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    for (const route of ['upload', 'simple-upload']) {
      const result = await page.evaluate(async route => {
        const response = await fetch('/api/backup/' + route, {
          method: 'POST', body: new Uint8Array(6 * 1024 * 1024 + 1),
        });
        return { status: response.status, body: await response.json() };
      }, route);
      expect(result).toMatchObject({ status: 413, body: { code: 'BODY_TOO_LARGE', max: 6 * 1024 * 1024 } });
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
