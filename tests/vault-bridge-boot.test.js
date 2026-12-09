import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const init = html.slice(html.indexOf('async function initMessenger(dbName)'));
const waitLoop = init.match(/for \(let _vaultWait[^\n]+/)[0];

describe('vault bridge boot guard', () => {
  it('waits for the deferred vault module before judging it missing', () => {
    expect(init.indexOf(waitLoop)).toBeLessThan(init.indexOf("if (!globalThis.__breezeVault) throw"));
  });
  it('reports a missing vault bridge as a module load failure, not a vault failure', () => {
    const guard = init.slice(init.indexOf(waitLoop), init.indexOf('getVault({'));
    expect(guard).toContain("throw new Error(t('toastModulesFailed'))");
    expect(guard).not.toContain("t('vaultFailed')");
  });
  it('proceeds when the bridge arrives during the wait', async () => {
    const context = { globalThis: {}, MS: { SEC: 10 }, setTimeout };
    setTimeout(() => { context.globalThis.__breezeVault = {}; }, 20);
    const arrived = await runInNewContext(`(async () => { ${waitLoop}; return !!globalThis.__breezeVault; })()`, context);
    expect(arrived).toBe(true);
  });
  it('gives up after the bounded wait when the bridge never arrives', async () => {
    const context = { globalThis: {}, MS: { SEC: 10 }, setTimeout };
    const arrived = await runInNewContext(`(async () => { ${waitLoop}; return !!globalThis.__breezeVault; })()`, context);
    expect(arrived).toBe(false);
  });
});
