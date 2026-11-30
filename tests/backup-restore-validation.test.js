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

function mockDb() {
  const stores = { identity: new Map(), contacts: new Map(), messages: new Map(), settings: new Map() };
  const req = (produce) => {
    const r = {};
    queueMicrotask(() => {
      try { r.result = produce(); if (r.onsuccess) r.onsuccess(); }
      catch (e) { r.error = e; if (r.onerror) r.onerror({ target: r }); }
    });
    return r;
  };
  return {
    _stores: stores,
    transaction(store) {
      const m = stores[store];
      return {
        objectStore: () => ({
          get: (key) => req(() => m.get(key)),
          put: (val, key) => req(() => {
            const k = key !== undefined ? key : (store === 'messages' ? val?.msgId : val?.id);
            if (k === undefined || k === null) throw new Error('missing object key');
            m.set(k, val);
            return k;
          }),
          getAll: () => req(() => [...m.values()]),
          getAllKeys: () => req(() => [...m.keys()]),
        }),
      };
    },
  };
}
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
  phraseRestore: null, kitPayload: null, reloads: 0, audits: [],
};
const GLOBAL_KEYS = ['t', 'showToast', 'showPrompt', 'showConfirm', '_dbg', 'MS', 'CONFIG', 'API',
  'postAPIRaw', 'arr', 'u8', 'encrypt', 'decrypt', '_promptRecoveryPhraseRestore', '_promptSimpleRecoveryRestore', 'location'];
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
  globalThis._promptRecoveryPhraseRestore = async () => H.phraseRestore;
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
  H.phraseRestore = null; H.kitPayload = null; H.reloads = 0; H.audits = [];
});

function makeTools(db, over = {}) {
  return createBackupTools({
    db,
    dbGet: dbGetFrom(db), dbPut: over.dbPut || dbPutInto(db), dbGetAll: dbGetAllFrom(db),
    authFields: async () => ({}),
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
    expect(H.audits.some((a) => a.detail === 'Backup restore skipped 3 message records')).toBe(true);
  });


  it.each(['simple', 'cloud'])('%s restore filters expired content while retaining message validation', async mode => {
    const db = mockDb(), deadline = Date.now() - 1;
    const expired = { ...validMessage, msgId: 'm-expired', ts: validMessage.ts + 1, disappearAt: deadline, fileData: 'private attachment' };
    const payload = payloadWithMessages();
    payload.messages[0] = { ...validMessage, replyTo: { msgId: expired.msgId, text: 'expired reply', disappearAt: deadline } };
    payload.messages.push(expired);
    payload.contacts[0] = { ...peer, lastMsg: 'expired preview', lastMsgAt: expired.ts, lastDisappearAt: deadline };
    const backup = JSON.stringify(await cloudEncrypt('restore pass', payload));
    const response = async () => ({ ok: true, json: async () => ({ backup, pub: null }) });
    const tools = makeTools(db, { postAPIRelay: response });
    if (mode === 'simple') {
      H.simpleCreds = { account: 'myaccount', passphrase: 'restore pass' };
      H.postAPIRaw = response;
      await tools.restoreSimpleBackup();
    } else {
      H.promptAnswers = ['restore pass'];
      await tools.restoreCloudBackup();
    }
    await flushRestore();
    expect([...db._stores.messages.values()]).toEqual([validMessage]);
    expect(db._stores.contacts.get(peer.id).lastMsg).toBe('');
    expect(H.audits.some(a => a.detail === 'Backup restore skipped 3 message records')).toBe(true);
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

  it('cloud restore keeps valid group contacts and skips unwritable messages', async () => {
    const db = mockDb();
    const payload = payloadWithMessages();
    payload.messages.push({ msgId: 'm-fail', contactId: 'peer00000001', text: 'write fails', mine: false, ts: 1700000000003 });
    const backup = JSON.stringify(await cloudEncrypt('cloud pass', payload));
    const basePut = dbPutInto(db);
    const tools = makeTools(db, {
      dbPut: async (store, val, key) => (store === 'messages' && val?.msgId === 'm-fail' ? false : basePut(store, val, key)),
      postAPIRelay: async (_relay, path) => {
        if (path !== '/backup/download') throw new Error('unexpected path ' + path);
        return { ok: true, json: async () => ({ backup }) };
      },
    });
    H.promptAnswers = ['cloud pass'];
    await tools.restoreCloudBackup();
    await flushRestore();
    expectGroupRestored(db);
    expect(db._stores.messages.get('m-good')?.text).toBe('hello');
    expect(db._stores.messages.size).toBe(1);
    expect(H.audits.some((a) => a.detail === 'Backup restore skipped 4 message records')).toBe(true);
  });
});
