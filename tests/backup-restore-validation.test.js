import { mockDb } from './helpers/mockIDB.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackupTools } from '../src/app/backup.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(HERE, '..', 'index.html'), 'utf8');

function sliceHtml(startMarker, endMarker) {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error(`slice markers not found: ${startMarker}`);
  return html.slice(a, b);
}

const TEST_CONFIG = {
  IV_BYTES: 12,
  PBKDF2_ITERATIONS: 100,
  PBKDF2_AT_REST_ITERATIONS: 100,
  AES_KEY_BITS: 256,
  TOAST_DURATION_MS: 1,
  PROTOCOL_VERSION: 3,
  GROUP_MAX: 100,
};
const cryptoFactory = new Function('CONFIG', 'arr', 'u8', '_dbg',
  sliceHtml('async function deriveKey', '// v3.6 Phase 2c') + '; return { encrypt, decrypt };');
const { encrypt, decrypt } = cryptoFactory(TEST_CONFIG, (u8a) => [...u8a], (a) => new Uint8Array(a), () => {});


const dbPutInto = (db) => (store, val, key) => new Promise(r => {
  const rq = db.transaction(store).objectStore(store).put(val, key);
  rq.onsuccess = () => r(true); rq.onerror = () => r(false);
});
const dbGetFrom = (db) => (store, key) => new Promise(r => {
  const rq = db.transaction(store).objectStore(store).get(key);
  rq.onsuccess = () => r(rq.result ?? null); rq.onerror = () => r(null);
});
const dbGetAllFrom = (db) => (store) => new Promise(r => {
  const rq = db.transaction(store).objectStore(store).getAll();
  rq.onsuccess = () => r(rq.result || []); rq.onerror = () => r([]);
});

const H = {
  toasts: [], promptAnswers: [], postAPIRaw: null, simpleCreds: null,
  phraseRestore: null, onPhraseRestore: null, kitPayload: null, reloads: 0, audits: [],
};
const GLOBAL_KEYS = ['t', 'showToast', 'showPrompt', 'showConfirm', '_dbg', 'MS', 'CONFIG', 'API',
  'postAPIRaw', 'arr', 'u8', 'encrypt', 'decrypt', '_promptRecoveryPhraseRestore', '_promptSimpleRecoveryRestore', 'location', 'sliceNoSplit'];
const savedGlobals = {};

beforeAll(() => {
  for (const k of GLOBAL_KEYS) savedGlobals[k] = globalThis[k];
  globalThis.t = (k, ...args) => (args.length ? `${k}:${args.join(':')}` : k);
  globalThis.showToast = (msg, type) => { H.toasts.push({ msg, type }); };
  globalThis.showPrompt = async () => (H.promptAnswers.length ? H.promptAnswers.shift() : null);
  globalThis.showConfirm = async () => true;
  globalThis._dbg = () => {};
  globalThis.MS = { SEC: 1 };
  globalThis.CONFIG = TEST_CONFIG;
  globalThis.API = 'https://relay.test';
  globalThis.postAPIRaw = async (...args) => H.postAPIRaw?.(...args);
  globalThis.arr = (u8a) => [...u8a];
  globalThis.u8 = (a) => new Uint8Array(a);
  globalThis.encrypt = encrypt;
  globalThis.decrypt = decrypt;
  // The deployed helper from index.html, verbatim semantics.
  globalThis.sliceNoSplit = (s, n) => { const o = s.slice(0, n); return o.length && o.charCodeAt(o.length - 1) >= 0xD800 && o.charCodeAt(o.length - 1) <= 0xDBFF ? o.slice(0, -1) : o; };
  globalThis._promptRecoveryPhraseRestore = async () => { H.onPhraseRestore?.(); return H.phraseRestore; };
  globalThis._promptSimpleRecoveryRestore = async () => H.simpleCreds;
  globalThis.location = { reload: () => { H.reloads++; } };
  globalThis.__breezeSeed = {
    phraseToEntropy: async (phrase) => phrase === 'good phrase' ? new Uint8Array(32) : null,
    unwrapKit: async () => H.kitPayload,
  };
});
afterAll(() => {
  for (const k of GLOBAL_KEYS) {
    if (savedGlobals[k] === undefined) delete globalThis[k];
    else globalThis[k] = savedGlobals[k];
  }
  delete globalThis.__breezeSeed;
});
beforeEach(() => {
  H.toasts = []; H.promptAnswers = []; H.postAPIRaw = null; H.simpleCreds = null;
  H.phraseRestore = null; H.onPhraseRestore = null; H.kitPayload = null; H.reloads = 0; H.audits = [];
});

function makeTools(db, over = {}) {
  return createBackupTools({
    db,
    dbGet: dbGetFrom(db), dbPut: over.dbPut || dbPutInto(db), dbGetAll: dbGetAllFrom(db),
    authFields: async () => ({}),
    sealMessage: over.sealMessage,
    homeRelays: () => over.homeRelays || [{ url: 'https://relay.test' }],
    postAPIRelay: over.postAPIRelay || (async () => null),
    signMessage: over.signMessage || (async () => 'sig'),
    renderContacts: async () => {},
    auditLog: (type, detail) => { H.audits.push({ type, detail }); },
    myId: () => 'restoreuser01',
    adoptRestoredSigning: () => {},
  });
}

const identity = { pubB64: 'aWRlbnRpdHk=', name: 'Restored User' };
const peer = { id: 'peer00000001', pubB64: 'UEVFUlBVQg==', name: 'Peer', isGroup: false, members: [], addedAt: 1 };
const group = { id: 'g_group000001', pubB64: '', name: 'Study Group', isGroup: true, members: [{ id: 'peer00000001', pubB64: 'UEVFUlBVQg==' }], addedAt: 2, unread: 0 };
const badGroup = { id: 'g_badgroup001', pubB64: '', name: 'Broken Group', isGroup: true, members: null, addedAt: 3 };
const fileOf = (text) => ({ text: async () => text });
const flushRestore = () => new Promise(r => setTimeout(r, 10));
const payloadWithContacts = () => ({ backupV: 2, identity, contacts: [peer, group, badGroup], keyMaterial: {} });
const validMessage = { msgId: 'm-good', contactId: 'peer00000001', text: 'hello', mine: false, ts: 1700000000000 };
const invalidMessages = [
  { contactId: 'peer00000001', text: 'missing id', mine: false, ts: 1700000000001 },
  { msgId: 'm-bad-ts', contactId: 'peer00000001', text: 'bad ts', mine: false, ts: Infinity },
  { msgId: 'x'.repeat(65), contactId: 'peer00000001', text: 'too long', mine: false, ts: 1700000000002 },
];
const payloadWithMessages = () => ({ ...payloadWithContacts(), messages: [validMessage, ...invalidMessages] });

async function restorePayload(mode, db, payload, over = {}) {
  const backup = JSON.stringify(await cloudEncrypt('restore pass', payload));
  const response = async () => ({ ok: true, json: async () => ({ backup, pub: null }) });
  const tools = makeTools(db, { postAPIRelay: response, ...over });
  if (mode === 'file') {
    H.promptAnswers = ['restore pass'];
    const enc = await encrypt('restore pass', JSON.stringify(payload));
    await tools.restoreBackup(fileOf(JSON.stringify(enc)));
  } else if (mode === 'simple') {
    H.simpleCreds = { account: 'myaccount', passphrase: 'restore pass' };
    H.postAPIRaw = response;
    if (db._stores.identity.get('keys')?.recoveryAccount) {
      H.promptAnswers = ['restore pass'];
      await tools.restoreSimpleBackupLive();
    } else await tools.restoreSimpleBackup();
  } else {
    H.promptAnswers = ['restore pass'];
    await tools.restoreCloudBackup();
  }
  await flushRestore();
}


async function cloudEncrypt(passphrase, payload) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(TEST_CONFIG.IV_BYTES));
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: TEST_CONFIG.PBKDF2_AT_REST_ITERATIONS, hash: 'SHA-256' }, km, { name: 'AES-GCM', length: TEST_CONFIG.AES_KEY_BITS }, false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { s: [...salt], i: [...iv], d: [...new Uint8Array(ct)], v: TEST_CONFIG.PROTOCOL_VERSION, iter: TEST_CONFIG.PBKDF2_AT_REST_ITERATIONS };
}

function expectGroupRestored(db) {
  expect(db._stores.contacts.get(group.id)).toMatchObject({ id: group.id, isGroup: true, pubB64: '' });
  expect(db._stores.contacts.get(group.id).members).toHaveLength(1);
  expect(db._stores.contacts.get(peer.id)?.name).toBe('Peer');
  expect(db._stores.contacts.has(badGroup.id)).toBe(false);
}

describe('backup restore contact validation', () => {
  it('file restore keeps valid group contacts', async () => {
    const db = mockDb();
    const tools = makeTools(db);
    const enc = await encrypt('correct horse', JSON.stringify(payloadWithContacts()));
    H.promptAnswers = ['correct horse'];
    await tools.restoreBackup(fileOf(JSON.stringify(enc)));
    await flushRestore();
    expectGroupRestored(db);
  });

  it('recovery-kit restore keeps valid group contacts', async () => {
    const db = mockDb();
    const tools = makeTools(db);
    H.kitPayload = payloadWithContacts();
    H.phraseRestore = { phrase: 'good phrase', passphrase: 'kit pass', kitFile: fileOf('{}') };
    await tools.restoreFromPhrase();
    await flushRestore();
    expectGroupRestored(db);
  });

  it('simple restore keeps valid group contacts', async () => {
    const db = mockDb();
    const tools = makeTools(db);
    const backup = JSON.stringify(await cloudEncrypt('simple pass', payloadWithMessages()));
    H.simpleCreds = { account: 'myaccount', passphrase: 'simple pass' };
    H.postAPIRaw = async (path) => {
      if (path !== '/backup/simple-download') throw new Error('unexpected path ' + path);
      return { ok: true, json: async () => ({ backup, pub: null }) };
    };
    await tools.restoreSimpleBackup();
    await flushRestore();
    expectGroupRestored(db);
    expect(db._stores.messages.get('m-good')?.text).toBe('hello');
    expect(db._stores.messages.size).toBe(1);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:3:4', type: 'success' });
  });


  it.each(['file', 'simple', 'cloud'])('%s restore filters expired content while retaining message validation', async mode => {
    const db = mockDb(), deadline = Date.now() - 1;
    const expired = { ...validMessage, msgId: 'm-expired', ts: validMessage.ts + 1, disappearAt: deadline, fileData: 'private attachment' };
    const payload = payloadWithMessages();
    payload.messages[0] = { ...validMessage, replyTo: { msgId: expired.msgId, text: 'expired reply', disappearAt: deadline } };
    payload.messages.push(expired);
    payload.contacts[0] = { ...peer, lastMsg: 'expired preview', lastMsgAt: expired.ts, lastDisappearAt: deadline };
    await restorePayload(mode, db, payload);
    await flushRestore();
    expect([...db._stores.messages.values()]).toEqual([validMessage]);
    expect(db._stores.contacts.get(peer.id).lastMsg).toBe('');
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:3:5', type: 'success' });
  });

  it('cloud restore without an identity public key writes nothing', async () => {
    const db = mockDb();
    const payload = { ...payloadWithMessages(), identity: { name: 'Missing key' } };
    const backup = JSON.stringify(await cloudEncrypt('cloud pass', payload));
    const tools = makeTools(db, {
      postAPIRelay: async () => ({ ok: true, json: async () => ({ backup }) }),
    });
    H.promptAnswers = ['cloud pass'];
    await tools.restoreCloudBackup();
    await flushRestore();
    expect(db._stores.identity.size).toBe(0);
    expect(db._stores.contacts.size).toBe(0);
    expect(db._stores.messages.size).toBe(0);
    expect(H.toasts.some((x) => x.msg === 'toastInvalidBackup' && x.type === 'error')).toBe(true);
    expect(H.reloads).toBe(0);
  });

  it('cloud restore aborts atomically on a storage failure without pruning local data', async () => {
    const db = mockDb();
    const payload = payloadWithMessages();
    payload.messages.push({ msgId: 'm-fail', contactId: 'peer00000001', text: 'write fails', mine: false, ts: 1700000000003 });
    const backup = JSON.stringify(await cloudEncrypt('cloud pass', payload));
    db._stores.identity.set('keys', identity);
    db._stores.messages.set('local', { ...validMessage, msgId: 'local' });
    db.failAdd = (store, val) => store === 'messages' && val.msgId === 'm-fail';
    const tools = makeTools(db, {
      postAPIRelay: async (_relay, path) => {
        if (path !== '/backup/download') throw new Error('unexpected path ' + path);
        return { ok: true, json: async () => ({ backup }) };
      },
    });
    H.promptAnswers = ['cloud pass'];
    await tools.restoreCloudBackup();
    await flushRestore();
    expect(db._stores.contacts.size).toBe(0);
    expect([...db._stores.messages.keys()]).toEqual(['local']);
    expect(db._stores.identity.get('keys')).toEqual(identity);
    expect(H.reloads).toBe(0);
    expect(H.toasts.some(x => x.type === 'success')).toBe(false);
  });
});

describe('non-destructive backup recovery', () => {
  it('recovery-kit imports preserve account state created while the prompt is open', async () => {
    const db = mockDb(), local = { ...identity, name: 'Local' }, marker = { at: 1 };
    H.onPhraseRestore = () => {
      db._stores.identity.set('keys', local);
      db._stores.settings.set('justRecovered', marker);
      db._stores.contacts.set(peer.id, { ...peer, blocked: true });
    };
    H.kitPayload = { identity, contacts: [peer], messages: [validMessage], keyMaterial: { gsk: { stale: {} } } };
    H.phraseRestore = { phrase: 'good phrase', passphrase: 'kit pass', kitFile: fileOf('{}') };
    await makeTools(db).restoreFromPhrase();
    await flushRestore();
    expect([...db._stores.identity.entries()]).toEqual([['keys', local]]);
    expect(db._stores.settings.get('justRecovered')).toEqual(marker);
    expect(db._stores.contacts.get(peer.id).blocked).toBe(true);
    expect(db._stores.messages.get(validMessage.msgId)).toEqual(validMessage);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:1:1', type: 'success' });
  });

  it.each(['file', 'simple', 'cloud'])('%s counts malformed records without touching existing state', async mode => {
    const db = mockDb();
    db._stores.identity.set('keys', { ...identity, recoveryAccount: 'myaccount' });
    await restorePayload(mode, db, { identity, contacts: [null, {}, false], messages: [null, {}, 'bad'] });
    expect(db._stores.contacts.size + db._stores.messages.size).toBe(0);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:0:6', type: 'success' });
  });

  it.each(['file', 'simple', 'cloud'])('%s handles an empty history without importing key material into a live account', async mode => {
    const db = mockDb();
    const local = { ...identity, recoveryAccount: 'myaccount' };
    db._stores.identity.set('keys', local);
    await restorePayload(mode, db, { identity, keyMaterial: { gsk: { old: { stale: true } } }, contacts: [], messages: [] });
    expect([...db._stores.identity.entries()]).toEqual([['keys', local]]);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:0:0', type: 'success' });
  });

  it.each(['file', 'simple', 'cloud'])('%s preserves edits, deletes, contact policy and all local key/session state', async mode => {
    const db = mockDb();
    const edited = { ...validMessage, text: 'new edit', edited: true };
    const deleted = { ...validMessage, msgId: 'deleted', text: '', deleted: true };
    const blocked = { ...peer, blocked: true, nickname: 'local nickname', verified: true, sigPub: 'local-signing-pin' };
    db._stores.identity.set('keys', { ...identity, name: 'local name', recoveryMode: 'simple', recoveryAccount: 'myaccount' });
    db._stores.identity.set('signing', { local: true });
    db._stores.identity.set('sess:peer', { currentRatchet: 7 });
    db._stores.identity.set('verify:peer', { verified: true });
    db._stores.contacts.set(peer.id, blocked);
    db._stores.messages.set(edited.msgId, edited);
    db._stores.messages.set(deleted.msgId, deleted);
    db._stores.settings.set('preference', { local: true });
    const before = structuredClone(db._stores);
    const missing = { ...validMessage, msgId: 'missing' };
    const payload = {
      identity, contacts: [peer, group, group], messages: [validMessage, { ...deleted, deleted: false, text: 'resurrected' }, missing, missing],
      keyMaterial: { signing: { pubB64: 'b2xk', priv: {}, pub: {} }, gsk: { oldgroup: { stale: true } } },
    };
    await restorePayload(mode, db, payload);
    expect(db._stores.identity).toEqual(before.identity);
    expect(db._stores.settings).toEqual(before.settings);
    expect(db._stores.contacts.get(peer.id)).toEqual(blocked);
    expect(db._stores.contacts.get(group.id)).toEqual(group);
    expect([...db._stores.messages.values()]).toEqual([edited, deleted, missing]);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:2:5', type: 'success' });
  });

  it.each(['file', 'simple', 'cloud'])('%s rejects a different identity without writes', async mode => {
    const db = mockDb();
    const local = { pubB64: 'local-other-key', recoveryAccount: 'myaccount' };
    db._stores.identity.set('keys', local);
    await restorePayload(mode, db, payloadWithMessages());
    expect([...db._stores.identity.values()]).toEqual([local]);
    expect(db._stores.contacts.size + db._stores.messages.size).toBe(0);
    expect(H.reloads).toBe(0);
  });

  it.each(['file', 'simple', 'cloud'])('%s restores identity and key material only when every store is empty', async mode => {
    const db = mockDb();
    const keyMaterial = { signing: { pubB64: 'c2lnbg==', priv: {}, pub: {} }, gsk: { group: { key: 'old' } } };
    await restorePayload(mode, db, { identity, keyMaterial, contacts: [peer], messages: [validMessage] });
    expect(db._stores.identity.get('keys').pubB64).toBe(identity.pubB64);
    expect(db._stores.identity.get('signing')).toEqual(keyMaterial.signing);
    expect(db._stores.identity.get('gsk:group')).toEqual(keyMaterial.gsk.group);
    expect(db._stores.messages.get(validMessage.msgId)).toEqual(validMessage);
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:2:0', type: 'success' });
  });

  it.each(['settings', 'audit'])('a destination with only %s records is not an empty account', async store => {
    const db = mockDb();
    db._stores[store].set('local', { keep: true });
    await restorePayload('file', db, payloadWithMessages());
    expect(db._stores[store].get('local')).toEqual({ keep: true });
    expect(db._stores.identity.size + db._stores.contacts.size + db._stores.messages.size).toBe(0);
  });
});

describe('backup format-version honesty', () => {
  it.each(['file', 'simple', 'cloud'])('%s merge restore of a legacy payload announces its missing key material', async mode => {
    const db = mockDb();
    db._stores.identity.set('keys', { ...identity, recoveryAccount: 'myaccount' });
    db._stores.messages.set('local', { ...validMessage, msgId: 'local' });
    const incoming = { ...validMessage, msgId: 'incoming' };
    await restorePayload(mode, db, { identity, contacts: [peer], messages: [incoming] });
    expect(db._stores.contacts.get(peer.id)).toMatchObject({ id: peer.id });
    expect(db._stores.messages.get('incoming')).toMatchObject({ msgId: 'incoming' });
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:2:0', type: 'success' });
    expect(H.toasts).toContainEqual({ msg: 'toastRestoredLegacy', type: 'warn' });
  });

  it.each(['file', 'simple', 'cloud'])('%s rejects an unsupported backupV before any write', async mode => {
    const db = mockDb();
    const local = { ...identity, recoveryAccount: 'myaccount' };
    db._stores.identity.set('keys', local);
    db._stores.messages.set('local', { ...validMessage, msgId: 'local' });
    await restorePayload(mode, db, { backupV: 3, identity, contacts: [peer], messages: [{ ...validMessage, msgId: 'incoming' }], keyMaterial: {} });
    expect(db._stores.identity.size).toBe(1);
    expect(db._stores.identity.get('keys')).toEqual(local);
    expect(db._stores.contacts.size).toBe(0);
    expect([...db._stores.messages.keys()]).toEqual(['local']);
    expect(H.toasts).toContainEqual({ msg: 'toastInvalidBackup', type: 'error' });
    expect(H.toasts.some(x => x.type === 'success')).toBe(false);
    expect(H.reloads).toBe(0);
  });
});

describe('backup restore message resealing', () => {
  it.each(['file', 'simple', 'cloud'])('%s skips a message whose reseal fails instead of storing plaintext', async mode => {
    const db = mockDb();
    db._stores.identity.set('keys', { ...identity, recoveryAccount: 'myaccount' });
    const good = { ...validMessage, msgId: 'sealed-good' };
    const failing = { ...validMessage, msgId: 'seal-fails', text: 'must not land plaintext' };
    const sealedGood = { ...good, text: '', enc: { v: 1, iv: 'aXY=', ct: 'Y3Q=' } };
    await restorePayload(mode, db, { backupV: 2, identity, keyMaterial: {}, contacts: [], messages: [good, failing] }, {
      sealMessage: async m => m.msgId === failing.msgId ? m : sealedGood,
    });
    expect(db._stores.messages.get(good.msgId)).toEqual(sealedGood);
    expect(db._stores.messages.has(failing.msgId)).toBe(false);
    expect(db._stores.messages.get(failing.msgId)?.text).not.toBe('must not land plaintext');
    expect(H.toasts).toContainEqual({ msg: 'backupRestored:1:1', type: 'success' });
    expect(H.toasts).toContainEqual({ msg: 'secDiagMsgStore', type: 'warn' });
  });
});
