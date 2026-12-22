import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createVaultRuntime } from '../src/app/vault.js';
import { createRelayRetryStore } from '../src/app/relay-retry.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const source = name => html.slice(html.indexOf('async function ' + name + '(')).split('\n  }')[0] + '\n  }';
const load = (name, deps) => new Function(...Object.keys(deps), source(name) + '; return ' + name)(...Object.values(deps));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const _retryStore = createRelayRetryStore({ active: () => true, contact: async () => undefined });

describe('deployed live location asynchronous boundaries', () => {
  it('does not create a persistence transaction when Stop interrupts at-rest encryption', async () => {
    const pending = deferred(), transaction = vi.fn(), controller = new AbortController();
    const put = load('dbPut', { _msgSealRecord: () => pending.promise, _vault: { enabled: () => false }, db: { transaction } });
    const writing = put('messages', { msgId: 'live:a:b', loc: { lat: 1, lng: 2 } }, undefined, controller.signal);
    controller.abort(); pending.resolve({ msgId: 'live:a:b', sealed: true });
    expect(await writing).toBe(false);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('aborts the vault transaction when Stop interrupts its asynchronous history adapter', async () => {
    const controller = new AbortController(), put = vi.fn();
    const tx = { objectStore: () => ({ put }), abort: vi.fn(() => tx.onabort()) };
    const vault = createVaultRuntime({ dbg: vi.fn() });
    const writing = vault.put({ transaction: () => tx }, 'messages', { msgId: 'live:a:b' }, undefined, controller.signal);
    const rejection = expect(writing).rejects.toThrow('aborted');
    controller.abort(); await rejection;
    expect(tx.abort).toHaveBeenCalledOnce();
  });

  function relay(overrides = {}) {
    const queue = vi.fn(), deposit = vi.fn(async () => ({ ok: true, ack: true }));
    const send = load('relaySend', {
      _retryStore,
      API: '/api', _deviceRevocation: { allowed: async () => true }, _contactVerify: null,
      dbGet: async () => null, _settings: {}, _isOffline: false, correctedNow: () => 1,
      _resolveHomeCandidates: async () => ({ homes: [{ url: 'a' }, { url: 'b' }], fan: 2 }),
      _buildWire: async () => ({ sv: 2 }), _depositCopy: deposit, _queueRelaySend: queue,
      updateMsgStatus: vi.fn(), _dbg: vi.fn(), ...overrides,
    });
    return { send, queue, deposit };
  }

  it('does not deposit or queue a position when Stop interrupts sealed-sender encryption', async () => {
    const pending = deferred(); let active = true;
    const build = vi.fn(() => pending.promise), r = relay({ _buildWire: build });
    const sending = r.send('bob', { ts: 1 }, 'pub-bob', undefined, false, () => active);
    await vi.waitFor(() => expect(build).toHaveBeenCalledOnce());
    active = false; pending.resolve({ sv: 2 }); await sending;
    expect(r.deposit).not.toHaveBeenCalled(); expect(r.queue).not.toHaveBeenCalled();
  });

  it('keeps live positions out of durable retry queues when offline or encryption fails', async () => {
    for (const overrides of [{ _isOffline: true }, { _buildWire: async () => { throw new Error('encryption'); } }]) {
      const r = relay(overrides);
      await r.send('bob', { ts: 1 }, 'pub-bob', undefined, false, () => true);
      expect(r.queue).not.toHaveBeenCalled(); expect(r.deposit).not.toHaveBeenCalled();
    }
  });

  it('preserves redundant deposits while active and cancels later copies after Stop', async () => {
    const r = relay();
    await r.send('bob', { ts: 1 }, 'pub-bob', undefined, false, () => true);
    expect(r.deposit).toHaveBeenCalledTimes(2);
    const pending = deferred(); let active = true;
    const deposit = vi.fn(() => pending.promise), s = relay({ _depositCopy: deposit });
    const sending = s.send('bob', { ts: 1 }, 'pub-bob', undefined, false, () => active);
    await vi.waitFor(() => expect(deposit).toHaveBeenCalledOnce());
    active = false; pending.resolve({ ok: true }); await sending;
    expect(deposit).toHaveBeenCalledOnce(); expect(s.queue).not.toHaveBeenCalled();
  });

  it('does not send group ciphertext if Stop interrupts group encryption', async () => {
    const pending = deferred(), direct = vi.fn(), relaySend = vi.fn(); let active = true;
    const encrypt = vi.fn(() => pending.promise);
    const transport = load('_sendGroupTransport', {
      _retryStore,
      _expiryModule: null, myId: 'alice', distributeSenderKey: async () => {},
      _groupLive: null, encryptGroupMsg: encrypt,
      _groupAuthor: { sign: async () => ({}) }, _dbg: vi.fn(), correctedNow: () => 1,
      _isSecondaryDevice: false, peers: { 'pub-bob': { connected: true, dc: { readyState: 'open', send: direct } } }, relaySend,
    });
    const sending = transport({ id: 'g', members: [{ id: 'bob', pubB64: 'pub-bob' }] }, 'position', 1, 'live:a:b', null, {}, () => active);
    await vi.waitFor(() => expect(encrypt).toHaveBeenCalledOnce());
    active = false; pending.resolve('ciphertext'); expect(await sending).toBe(false);
    expect(direct).not.toHaveBeenCalled(); expect(relaySend).not.toHaveBeenCalled();
  });

  it('does not fan out a position when Stop interrupts device encryption', async () => {
    const pending = deferred(), encryptFor = vi.fn(() => pending.promise), relaySend = vi.fn(); let active = true;
    const fanOut = load('_fanOut', {
      _retryStore,
      dbGet: async () => null, myPubB64: 'pub-alice', _devicesFor: async () => ['pub-bob', 'pub-bob-device'],
      _myOtherDevices: async () => [], encryptFor, relaySend, _dbg: vi.fn(),
    });
    const sending = fanOut({ pubB64: 'pub-bob' }, 'position', 1, {}, {}, () => active);
    await vi.waitFor(() => expect(encryptFor).toHaveBeenCalledOnce());
    active = false; pending.resolve('ciphertext'); await sending;
    expect(relaySend).not.toHaveBeenCalled();
  });
});
