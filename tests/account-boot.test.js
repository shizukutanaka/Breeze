import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const source = html.match(/  dbName = dbName \|\| getAccounts\(\)[^\n]+/)[0];
const accounts = [{ id: '0', dbName: 'breeze-messenger' }, { id: 'second', dbName: 'breeze-acc-second' }];

describe('initial account database selection', () => {
  it.each([
    [undefined, accounts, 'second', 'breeze-acc-second'],
    [undefined, accounts, '0', 'breeze-messenger'],
    ['explicit-db', accounts, 'second', 'explicit-db'],
    [undefined, [], '0', 'breeze-messenger'],
    [undefined, accounts, 'missing', 'breeze-messenger'],
  ])('resolves %j with active account %s', (dbName, rows, active, expected) => {
    const context = { dbName, getAccounts: () => rows, getActiveAccountId: () => active };
    runInNewContext(source, context);
    expect(context.dbName).toBe(expected);
  });
  it('reads the persisted account only after vault boot unlocks browser metadata', () => {
    const init = html.slice(html.indexOf('async function initMessenger(dbName)'));
    expect(init.indexOf('await _vault.boot();')).toBeLessThan(init.indexOf(source));
    expect(init.indexOf(source)).toBeLessThan(init.indexOf('indexedDB.open('));
  });
});
