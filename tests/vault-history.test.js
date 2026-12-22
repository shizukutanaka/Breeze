import { beforeAll, describe, expect, it } from 'vitest';
import { newVault, openVaultRecord, sealVaultRecord } from '../src/app/vault.js';
import { inspectHistory, stageHistory, filterHistoryExpiry } from '../src/app/vault-history.js';

function database(records, name = 'breeze-messenger') {
  const names = Object.keys(records);
  names.contains = name => names.includes(name);
  const request = value => { const r = {}; queueMicrotask(() => { r.result = structuredClone(value); r.onsuccess?.(); }); return r; };
  return { name, objectStoreNames: names, transaction: store => ({ objectStore: () => ({ getAllKeys: () => request(records[store].map(([key]) => key)), getAll: () => request(records[store].map(([, value]) => value)) }) }) };
}

describe('history format and authenticated inventory', () => {
  let codec;
  beforeAll(async () => {
    const { key, manifest } = await newVault('a separate strong vault passphrase');
    codec = { seal: (...args) => sealVaultRecord(key, manifest, ...args), open: (...args) => openVaultRecord(key, manifest, ...args) };
  });
  const records = () => ({ identity: [['msgkey', { key: 'local-key' }]], contacts: [['alice', { id: 'alice', name: 'Private Name', lastMsg: 'Private preview' }]], messages: [['message-id', { msgId: 'message-id', contactId: 'alice', text: 'Private message', fileData: 'Private file', ts: 123 }]], settings: [['app', { privacy: true }]], audit: [], calls: [] });

  it('encrypts values, primary keys, file bodies, previews and the old message key', async () => {
    const input = records(), db = database(input), staged = await stageHistory(db, codec);
    const raw = JSON.stringify(staged);
    for (const secret of ['local-key', 'alice', 'Private Name', 'Private preview', 'message-id', 'Private message', 'Private file', 'contactId']) expect(raw).not.toContain(secret);
    const opened = await inspectHistory(db, staged, codec);
    for (const [name, rows] of Object.entries(input)) expect([...opened.stores.get(name).values()].map(({ key, value }) => [key, value])).toEqual(rows);
  });

  it('handles empty accounts without skipping their stores', async () => {
    const db = database({ identity: [], contacts: [], messages: [] });
    const staged = await stageHistory(db, codec), opened = await inspectHistory(db, staged, codec);
    expect(staged.stores).toHaveLength(3);
    expect([...opened.stores.values()].every(rows => rows.size === 0)).toBe(true);
  });

  it('keeps only the public first-send header with the live queued message during restore', async () => {
    const input = records();
    const header = { v: 5, t: 'pkm', ik: [1], ek: [2] };
    const msg = JSON.stringify({ v: 4, rk: [3], d: 'live' });
    input.settings.push(['outbox', { peer: [
      { ts: 1, meta: { disappearAt: 20 }, text: 'expired', env: { payload: JSON.stringify({ ...header, msg: JSON.stringify({ v: 4, rk: [3], d: 'expired' }) }) } },
      { ts: 2, meta: { disappearAt: 30 }, text: 'live', env: { payload: msg }, wire: { sealed: 'stale' } },
    ] }]);
    const db = database(input), snapshot = await stageHistory(db, codec);
    const opened = await inspectHistory(db, await filterHistoryExpiry(db, snapshot, codec, 20), codec);
    const { peer } = [...opened.stores.get('settings').values()].find(r => r.key === 'outbox').value;
    expect(peer).toEqual([{ ts: 2, meta: { disappearAt: 30 }, text: 'live', env: { payload: JSON.stringify({ ...header, msg }) } }]);
  });

  it('authenticates before filtering expired files, excerpts and queued sends, then rebuilds inventories', async () => {
    const input = records();
    Object.assign(input.messages[0][1], { disappearAt: 2000 });
    input.messages.push(['live', { msgId: 'live', replyTo: { msgId: 'message-id', text: 'Private excerpt' } }]);
    Object.assign(input.contacts[0][1], { lastMsgAt: 123, lastDisappearAt: 2000 });
    input.settings.push(['retryQueue', [{ payload: { disappearAt: 2000 } }, { payload: { disappearAt: 2001 } }]]);
    const db = database(input), original = await stageHistory(db, codec);
    const filtered = await filterHistoryExpiry(db, original, codec, 2000), opened = await inspectHistory(db, filtered, codec);
    expect([...opened.stores.get('messages').values()].map(r => r.value)).toEqual([{ msgId: 'live' }]);
    expect([...opened.stores.get('contacts').values()][0].value.lastMsg).toBe('');
    expect([...opened.stores.get('settings').values()].find(r => r.key === 'retryQueue').value).toHaveLength(1);
    expect((await inspectHistory(db, original, codec)).stores.get('messages').size).toBe(2);
    original.stores.find(([name]) => name === 'messages')[1].pop();
    await expect(filterHistoryExpiry(db, original, codec, 2000)).rejects.toThrow();
  });

  it('strips legacy quote text from a vault snapshot even without expired messages', async () => {
    const input = records();
    input.messages.push(['reply', { msgId: 'reply', replyTo: { msgId: 'message-id', text: 'Old content' } }]);
    const db = database(input), snapshot = await stageHistory(db, codec);
    const opened = await inspectHistory(db, await filterHistoryExpiry(db, snapshot, codec), codec);
    expect([...opened.stores.get('messages').values()].find(r => r.key === 'reply').value.replyTo).toEqual({ msgId: 'message-id' });
  });

  it('leaves an authenticated snapshot byte-identical if no content has expired', async () => {
    const db = database(records()), snapshot = await stageHistory(db, codec);
    expect(await filterHistoryExpiry(db, snapshot, codec, 2000)).toBe(snapshot);
  });

  it('uses the legacy decoder before sealing and preserves typed arrays', async () => {
    const db = database({ identity: [['sess:a', { old: true }]] });
    const staged = await stageHistory(db, codec, (_store, _key, value) => value.old ? { chain: new Uint8Array([1, 2]) } : value);
    const opened = await inspectHistory(db, staged, codec);
    expect([...opened.stores.get('identity').values()][0].value.chain).toEqual(new Uint8Array([1, 2]));
  });

  it.each(['missing-row', 'extra-row', 'duplicate-row', 'missing-store', 'plaintext', 'wrong-account'])('fails closed on %s', async damage => {
    const db = database(records()), staged = await stageHistory(db, codec);
    const messages = staged.stores.find(([name]) => name === 'messages')[1];
    if (damage === 'missing-row') messages.pop();
    if (damage === 'extra-row') messages.push(['unlisted', messages[0][1]]);
    if (damage === 'duplicate-row') {
      const second = structuredClone(messages[0]); second[0] = 'other'; messages.push(second);
      const catalog = await codec.open(db.name, 'identity', 'vault:manifest', staged.marker);
      catalog.stores.messages.keys.push('other');
      staged.marker = await codec.seal(db.name, 'identity', 'vault:manifest', catalog);
      messages[1] = messages[0];
    }
    if (damage === 'missing-store') staged.stores.pop();
    if (damage === 'plaintext') messages[0][1] = { text: 'plaintext' };
    await expect(inspectHistory(damage === 'wrong-account' ? database(records(), 'breeze-acc-other') : db, staged, codec)).rejects.toThrow();
  });
});
