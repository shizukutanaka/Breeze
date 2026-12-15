import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMeshRelay, sanitizeRelayFlags } from '../src/app/mesh-relay.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
const sw = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const settingsPanel = readFileSync(join(ROOT, 'src/app/settings-panel.js'), 'utf8');
const settingsView = readFileSync(join(ROOT, 'src/app/settings-view.js'), 'utf8');
const contactList = readFileSync(join(ROOT, 'src/app/contact-list.js'), 'utf8');

function backing() {
  const state = { value: null, writes: 0, clears: 0 };
  return {
    state,
    load: async () => state.value ? JSON.parse(JSON.stringify(state.value)) : null,
    save: async (v) => { state.writes++; state.value = JSON.parse(JSON.stringify(v)); return true; },
    clear: async () => { state.clears++; state.value = null; return true; },
  };
}

function harness({ enabled = true, persist = false, ttlMs = 3600000, store = backing() } = {}) {
  const flags = { enabled, persist };
  const clock = { now: 1000000 };
  const relay = createMeshRelay({
    now: () => clock.now,
    ttlMs,
    enabled: () => flags.enabled,
    persistEnabled: () => flags.persist,
    load: store.load,
    save: store.save,
    clear: store.clear,
  });
  return { relay, flags, clock, store };
}

const sender = { id: 'sender000001' };
const target = 'target000001';
const request = (payload = 'ciphertext', extra = {}) => JSON.stringify({ type: 'peer_relay_request', targetId: target, payload, ts: 123456, ...extra });

describe('mesh relay factory (src/app/mesh-relay.js)', () => {
  it('checks only the requesting sender’s live copy without touching it or returning the ciphertext', async () => {
    const { relay, flags, clock, store } = harness({ persist: true, ttlMs: 1000 });
    const replies = [];
    const peer = { dc: { send: raw => replies.push(JSON.parse(raw)) } };
    const query = { targetId: target, ts: 123456 };
    relay.accept(sender, request());
    await relay.flush();
    relay.resetMemory();
    await relay.load();
    relay.checkPickup(sender, peer, query);
    expect(replies[0]).toEqual({ type: 'peer_relay_result', ...query, check: true, held: true, paused: false });
    relay.checkPickup({ id: 'other' }, peer, query);
    relay.checkPickup(sender, peer, { ...query, ts: 123457 });
    relay.checkPickup(sender, peer, { ...query, targetId: 'other' });
    expect(replies.slice(1).map(r => r.held)).toEqual([false, false, false]);
    expect(relay.total()).toBe(1);
    expect(store.state.writes).toBe(1);
    clock.now += 1000;
    flags.enabled = false;
    relay.checkPickup(sender, peer, query);
    expect(replies.at(-1)).toMatchObject({ held: false, paused: true });
    flags.enabled = true;
    await relay.policyChanged();
    relay.resetMemory();
  });

  it('restores only the remaining lifetime even across different clocks and a further restart', async () => {
    const { relay, clock } = harness({ persist: true, ttlMs: 1000 });
    for (const restoreAge of [-1, '10', 1000, 1001]) {
      expect(relay.accept(sender, request('bad', { restoreAge })).held).toBe(false);
    }
    expect(relay.accept(sender, request('original', { restoreAge: 900 })).held).toBe(true);
    await relay.flush();
    relay.resetMemory();
    clock.now += 99;
    expect(await relay.load()).toBe(1);
    clock.now += 1;
    expect(relay.count(target)).toBe(0);
    relay.resetMemory();
  });

  it('keeps unsent messages in order across a partial write and restart', async () => {
    const { relay, clock } = harness({ persist: true });
    for (const payload of ['one', 'two', 'three']) relay.accept(sender, request(payload));
    const sent = relay.drain(target, entry => {
      if (entry.payload === 'two') throw new Error('channel closed');
    });
    expect(sent.map(e => e.payload)).toEqual(['one']);
    await relay.flush();
    relay.resetMemory();
    clock.now += 500;
    await relay.load();
    const retry = relay.drain(target);
    expect(retry.map(e => e.payload)).toEqual(['two', 'three']);
    for (const entry of retry) expect(entry).toMatchObject({ sentAt: 123456, ts: 1000000 });
  });

  it('counts a repeated envelope once and expires it on local time even while paused', async () => {
    vi.useFakeTimers();
    try {
      const store = backing();
      const counts = [];
      let enabled = true;
      const relay = createMeshRelay({
        ...store, enabled: () => enabled, persistEnabled: () => true,
        onCount: n => counts.push(n), ttlMs: 1000,
      });
      const future = request('same ciphertext', { ts: Date.now() + 100000 });
      relay.accept(sender, future);
      vi.advanceTimersByTime(900);
      expect(relay.accept(sender, future).reason).toBe('duplicate');
      expect(relay.total()).toBe(1);
      enabled = false;
      vi.advanceTimersByTime(100);
      await relay.flush();
      expect(counts).toEqual([1, 0]);
      expect(store.state.value.targets).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries waiting transfers only when the holder turns forwarding back on', async () => {
    let enabled = true;
    const forward = vi.fn();
    const relay = createMeshRelay({ enabled: () => enabled, forward });
    relay.accept(sender, request());
    enabled = false;
    await relay.policyChanged();
    expect(forward).not.toHaveBeenCalled();
    enabled = true;
    await relay.policyChanged();
    expect(forward).toHaveBeenCalledWith(target);
    relay.resetMemory();
  });

  it('accepts a valid ciphertext envelope while consent is on', () => {
    const { relay } = harness();
    expect(relay.accept(sender, request()).held).toBe(true);
    expect(relay.count(target)).toBe(1);
  });

  it('consent OFF accepts nothing new and does not deliver or delete what is already held', async () => {
    const { relay, flags, store } = harness({ persist: true });
    expect(relay.accept(sender, request('before')).held).toBe(true);
    await relay.flush();
    const before = JSON.stringify(store.state.value);

    flags.enabled = false;
    expect(relay.accept(sender, request('after')).held).toBe(false);
    expect(relay.accept(sender, request('after')).reason).toBe('consent');
    expect(relay.drain(target)).toEqual([]);
    expect(relay.count(target)).toBe(1);
    await relay.flush();
    expect(JSON.stringify(store.state.value)).toBe(before);

    flags.enabled = true;
    expect(relay.drain(target)).toHaveLength(1);
  });

  it('persistence OFF writes nothing to storage', async () => {
    const { relay, store } = harness({ persist: false });
    expect(relay.accept(sender, request()).held).toBe(true);
    await relay.flush();
    expect(store.state.writes).toBe(0);
    expect(store.state.value).toBeNull();
  });

  it('persistence ON survives a restart-equivalent reload and drains in order', async () => {
    const { relay, store } = harness({ persist: true });
    expect(relay.accept(sender, request('one')).held).toBe(true);
    expect(relay.accept(sender, request('two')).held).toBe(true);
    await relay.flush();

    const restarted = createMeshRelay({
      now: () => 1000000, ttlMs: 3600000,
      enabled: () => true, persistEnabled: () => true,
      load: store.load, save: store.save, clear: store.clear,
    });
    expect(await restarted.load()).toBe(2);
    expect(restarted.count(target)).toBe(2);
    expect(restarted.drain(target).map(e => e.payload)).toEqual(['one', 'two']);
    expect(restarted.count(target)).toBe(0);
  });

  it('drops TTL-expired persisted envelopes on load and cleans the stored copy', async () => {
    const first = harness({ persist: true });
    expect(first.relay.accept(sender, request('expired')).held).toBe(true);
    await first.relay.flush();

    const restarted = createMeshRelay({
      now: () => 1000000 + 3600000, ttlMs: 3600000,
      enabled: () => true, persistEnabled: () => true,
      load: first.store.load, save: first.store.save, clear: first.store.clear,
    });
    expect(await restarted.load()).toBe(0);
    await restarted.flush();
    expect(first.store.state.value.targets).toEqual({});
  });

  it('keeps only the newest 20 envelopes per target', () => {
    const { relay } = harness();
    for (let i = 1; i <= 21; i++) expect(relay.accept(sender, request('ct-' + i)).held).toBe(true);
    expect(relay.count(target)).toBe(20);
    const drained = relay.drain(target);
    expect(drained).toHaveLength(20);
    expect(drained[0].payload).toBe('ct-2');
    expect(drained.at(-1).payload).toBe('ct-21');
  });

  it('accepts exactly 64 KiB of payload text and rejects one character more', () => {
    const { relay } = harness();
    expect(relay.accept(sender, request('x'.repeat(65536))).held).toBe(true);
    expect(relay.accept(sender, request('x'.repeat(65537),))).toMatchObject({ held: false, reason: 'payload' });
    expect(relay.count(target)).toBe(1);
  });

  it('removes the persisted copy after handoff', async () => {
    const { relay, store } = harness({ persist: true });
    expect(relay.accept(sender, request()).held).toBe(true);
    await relay.flush();
    expect(store.state.value.targets[target]).toHaveLength(1);
    expect(relay.drain(target)).toHaveLength(1);
    await relay.flush();
    expect(store.state.value.targets).toEqual({});
  });

  it('guards prototype-polluting and malformed target ids', () => {
    const { relay } = harness();
    for (const bad of ['__proto__', 'constructor', '', null, 42, 'x'.repeat(65)]) {
      expect(relay.accept(sender, JSON.stringify({ type: 'peer_relay_request', targetId: bad, payload: 'ct' })).held).toBe(false);
    }
    expect(relay.total()).toBe(0);
    expect({}.polluted).toBeUndefined();
  });

  it('turning persistence off clears the on-disk copy but keeps memory-held envelopes deliverable', async () => {
    const { relay, flags, store } = harness({ persist: true });
    expect(relay.accept(sender, request()).held).toBe(true);
    await relay.flush();
    expect(store.state.value).not.toBeNull();

    flags.persist = false;
    await relay.policyChanged();
    expect(store.state.clears).toBe(1);
    expect(store.state.value).toBeNull();
    expect(relay.drain(target)).toHaveLength(1);
  });

  it('persists only ciphertext plus the delivery-binding ids/time — never plaintext or names', async () => {
    const { relay, store } = harness({ persist: true });
    const contact = { id: sender.id, name: 'Alice plaintext name' };
    expect(relay.accept(contact, request('secret ciphertext')).held).toBe(true);
    await relay.flush();
    const entry = store.state.value.targets[target][0];
    expect(Object.keys(entry).sort()).toEqual(['from', 'payload', 'sentAt', 'ts']);
    expect(entry).toMatchObject({ payload: 'secret ciphertext', from: sender.id });
    expect(JSON.stringify(store.state.value)).not.toContain('Alice plaintext name');
  });
});

describe('mesh relay stage 2: typed envelopes', () => {
  it('sanitizeRelayFlags keeps only allowlisted true flags', () => {
    expect(sanitizeRelayFlags({ isSafety: true })).toEqual({ isSafety: true });
    expect(sanitizeRelayFlags({ isLocation: true, isSticker: true })).toEqual({ isLocation: true, isSticker: true });
    expect(sanitizeRelayFlags({ isContactCard: true })).toEqual({ isContactCard: true });
    expect(sanitizeRelayFlags({ isContactCard: 1 })).toEqual({});
    expect(sanitizeRelayFlags({ isSafety: false, isVoice: true, isFile: true })).toEqual({});
    expect(sanitizeRelayFlags({ isSafety: 'true' })).toEqual({});
    expect(sanitizeRelayFlags(null)).toEqual({});
    expect(sanitizeRelayFlags('isSafety')).toEqual({});
    expect(sanitizeRelayFlags(['isSafety'])).toEqual({});
  });

  it('holds a typed envelope with its flags and drains them intact', () => {
    const { relay } = harness();
    expect(relay.accept(sender, request('typed-ct', { flags: { isSafety: true } })).held).toBe(true);
    const drained = relay.drain(target);
    expect(drained).toHaveLength(1);
    expect(drained[0].flags).toEqual({ isSafety: true });
  });

  it('strips unknown or malformed flags but still holds the envelope untyped', () => {
    const { relay } = harness();
    expect(relay.accept(sender, request('a', { flags: { isVoice: true } })).held).toBe(true);
    expect(relay.accept(sender, request('b', { flags: 'isSafety' })).held).toBe(true);
    expect(relay.accept(sender, request('c', { flags: { isLocation: 1 } })).held).toBe(true);
    const drained = relay.drain(target);
    expect(drained).toHaveLength(3);
    for (const e of drained) expect(e.flags).toBeUndefined();
  });

  it('persists typed envelopes with their flags and reloads them intact', async () => {
    const { relay, store } = harness({ persist: true });
    expect(relay.accept(sender, request('typed-ct', { flags: { isLocation: true } })).held).toBe(true);
    await relay.flush();
    const entry = store.state.value.targets[target][0];
    expect(Object.keys(entry).sort()).toEqual(['flags', 'from', 'payload', 'sentAt', 'ts']);
    expect(entry.flags).toEqual({ isLocation: true });

    const restarted = createMeshRelay({
      now: () => 1000000, ttlMs: 3600000,
      enabled: () => true, persistEnabled: () => true,
      load: store.load, save: store.save, clear: store.clear,
    });
    expect(await restarted.load()).toBe(1);
    expect(restarted.drain(target)[0].flags).toEqual({ isLocation: true });
  });

  it('drops a stored entry whose flags field is malformed', async () => {
    const store = backing();
    store.state.value = { v: 1, targets: { [target]: [
      { payload: 'bad-flags', ts: 999000, from: sender.id, flags: { isSafety: 'yes' } },
      { payload: 'good', ts: 999000, from: sender.id, flags: { isSticker: true } },
    ] } };
    const relay = createMeshRelay({
      now: () => 1000000, ttlMs: 3600000,
      enabled: () => true, persistEnabled: () => true,
      load: store.load, save: store.save, clear: store.clear,
    });
    expect(await relay.load()).toBe(1);
    const drained = relay.drain(target);
    expect(drained).toHaveLength(1);
    expect(drained[0].payload).toBe('good');
    expect(drained[0].sentAt ?? drained[0].ts).toBe(999000);
    expect(drained[0].flags).toEqual({ isSticker: true });
  });

  it('wires the typed offer, the caps gate and flag forwarding through index.html', () => {
    expect(html).toContain("const CAPS_MESH_TYPED = 'mesh-typed-v1';");
    expect(html).toContain('caps.push(CAPS_MESH_TYPED);');
    expect(html).toContain('async function _offerPeerRelay(contact, payload, ts, flags)');
    expect(html).toContain('...(msg.flags ? { flags: msg.flags } : {})');
    expect(html).toContain('sanitizeRelayFlags(msg.flags)');
    expect(html).toContain('offerMesh: (c, payload, ts, flags) => _offerPeerRelay(c, payload, ts, flags),');
  });
});

describe('mesh relay stage 3: cross-target total cap (§4.3, §8.3 #3)', () => {
  function cappedRelay(maxTotal, extra = {}) {
    const clock = { now: 1000000 };
    const relay = createMeshRelay({
      now: () => clock.now, ttlMs: 3600000, maxTotal,
      enabled: () => true, persistEnabled: () => false, ...extra,
    });
    return { relay, clock };
  }
  const reqFor = (tid, payload, ts) => JSON.stringify({ type: 'peer_relay_request', targetId: tid, payload, ts });

  it('defaults the total cap to 200 (10 targets × the per-target cap of 20)', () => {
    const { relay } = harness();
    expect(relay.maxTotal).toBe(200);
    expect(relay.maxPerTarget).toBe(20);
  });

  it('drops the globally oldest envelopes across targets when the total cap is exceeded', () => {
    const { relay, clock } = cappedRelay(3);
    relay.accept(sender, reqFor('target000001', 'oldest'));
    clock.now += 1000;
    relay.accept(sender, reqFor('target000002', 'middle'));
    clock.now += 1000;
    relay.accept(sender, reqFor('target000001', 'newer'));
    clock.now += 1000;
    expect(relay.total()).toBe(3);
    expect(relay.accept(sender, reqFor('target000002', 'newest')).held).toBe(true);
    expect(relay.total()).toBe(3);
    expect(relay.drain('target000001').map(e => e.payload)).toEqual(['newer']);
    expect(relay.drain('target000002').map(e => e.payload)).toEqual(['middle', 'newest']);
  });

  it('reports capacity when the new envelope itself is the one trimmed', () => {
    const { relay } = cappedRelay(1);
    relay.accept(sender, reqFor('target000001', 'kept'));
    // A group-style request carries its own ts; backdated, it is the
    // globally oldest entry and the cap drops the new envelope itself.
    const res = relay.accept(sender, JSON.stringify({
      type: 'peer_relay_request', targetId: 'target000002', payload: 'backdated',
      ts: 1, groupId: 'g1', from: sender.id,
    }));
    expect(res).toMatchObject({ held: false, reason: 'capacity' });
    expect(relay.total()).toBe(1);
    expect(relay.count('target000001')).toBe(1);
    expect(relay.count('target000002')).toBe(0);
  });

  it('trims a persisted queue that exceeds the cap on load and stores the trimmed copy', async () => {
    const store = backing();
    const writer = createMeshRelay({
      now: () => 1000000, ttlMs: 3600000, maxTotal: 500,
      enabled: () => true, persistEnabled: () => true,
      load: store.load, save: store.save, clear: store.clear,
    });
    writer.accept(sender, reqFor('target000001', 'one'));
    writer.accept(sender, reqFor('target000002', 'two'));
    writer.accept(sender, reqFor('target000001', 'three'));
    await writer.flush();
    expect(store.state.value.targets.target000001).toHaveLength(2);

    const reader = createMeshRelay({
      now: () => 1000000, ttlMs: 3600000, maxTotal: 2,
      enabled: () => true, persistEnabled: () => true,
      load: store.load, save: store.save, clear: store.clear,
    });
    expect(await reader.load()).toBe(2);
    expect(reader.total()).toBe(2);
    await reader.flush();
    const storedTotal = Object.values(store.state.value.targets).flat().length;
    expect(storedTotal).toBe(2);
  });
});

describe('mesh relay deployed wiring', () => {
  it('is an offline-precached deployed ESM bridge', () => {
    expect(html).toContain("import { createMeshRelay, sanitizeRelayFlags } from './src/app/mesh-relay.js';");
    expect(html).toContain('window.__breezeMeshRelay = { createMeshRelay, sanitizeRelayFlags };');
    expect(sw).toContain("'/src/app/mesh-relay.js'");
  });

  it('routes both peer-relay entry points through the module and keeps delivery consent-gated', () => {
    expect(html).toContain('globalThis.__breezeMeshRelay?.createMeshRelay({');
    expect(html).toContain('const held = _meshRelay.accept(contact, data);');
    expect(html).toContain('_meshRelay.drain(targetId, msg => {');
    expect(html).toContain('ts: msg.sentAt ?? msg.ts');
    expect(html).toContain('offerMesh: (contact, encrypted, ts) => _offerPeerRelay(contact, encrypted, ts)');
    expect(html).toContain('peerRelayEnabled: true');
    expect(html).toContain('peerRelayPersist: false');
    expect(html).toContain("dbGet('settings', 'mesh-relay:v1')");
    expect(html).toContain("dbPut('settings', snap, 'mesh-relay:v1')");
    expect(html).toContain('dropPeerRelay: target => _meshRelay?.dropTarget(target)');
    expect(contactList).toContain("typeof D.dropPeerRelay === 'function') D.dropPeerRelay(c.id)");
    expect(html).toContain('meshRelayPolicyChanged: () => _meshRelay?.policyChanged()');
    expect(html).toContain('_meshRelay?.resetMemory();');
  });

  it('exposes both consent toggles in the settings panel and persists them in the settings store', () => {
    expect(settingsPanel).toContain("check('mesh-relay-enabled'");
    expect(settingsPanel).toContain("check('mesh-relay-persist'");
    expect(settingsView).toContain("s === 'mesh-relay-enabled'");
    expect(settingsView).toContain("s === 'mesh-relay-persist'");
    expect(html).toContain('meshRelayEnabled');
    expect(html).toContain('meshRelayPersist');
  });

  it('shows the live held count in the settings panel (§4.3, §8.3 #4)', () => {
    expect(settingsPanel).toContain("t('meshRelayHeldNow', v.meshRelayHeld ?? 0)");
    expect(settingsPanel).toContain('data-mesh-relay-held');
    expect(settingsView).toContain('meshRelayHeld: typeof deps.meshRelayHeld === \'function\' ? deps.meshRelayHeld() : 0');
    expect(html).toContain('meshRelayHeld: () => _meshRelay?.total() ?? 0');
    expect(html).toContain('meshRelayHeldNow: "Messages held for offline peers: {0}"');
  });
});

describe('mesh relay multi-hold offer (decision 2026-12-13 #1: up to 3 holders, still 1 hop)', () => {
  function extractFunction(name) {
    const match = html.match(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
    expect(match, `function ${name} present in index.html`).toBeTruthy();
    const start = match.index;
    const open = html.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}') { depth--; if (depth === 0) return html.slice(start, i + 1); }
    }
    throw new Error(`unbalanced braces extracting ${name}`);
  }

  function offerHarness(peerDefs) {
    const sent = [];
    const peers = {};
    for (const [pub, def] of Object.entries(peerDefs)) {
      peers[pub] = {
        connected: def.connected !== false,
        pairingPending: !!def.pairingPending,
        dc: { readyState: def.readyState || 'open', send: (data) => { if (def.throws) throw new Error('dc closed'); sent.push([pub, JSON.parse(data)]); } },
      };
    }
    globalThis.__breezeMeshRelay = { sanitizeRelayFlags };
    const offer = new Function('_meshRelay', 'peers', '_dbg', '_fetchMemberCapsBatch', 'CAPS_MESH_TYPED',
      `${extractFunction('_offerPeerRelay')}; return _offerPeerRelay;`)(
      createMeshRelay(), peers, () => {}, async () => ({}), 'mesh-typed-v1');
    return { offer, sent };
  }

  const contact = { id: 'target1', pubB64: 'TARGETPUB' };

  it('limits requests to three distinct contacts across reconnects, even without replies', async () => {
    const message = { ...contact, offers: [] };
    const first = offerHarness({ A: {} });
    await first.offer(message, 'ciphertext', 123);
    expect(first.sent[0][1].report).toBe(true);
    const next = offerHarness({ A: {}, B: {}, C: {}, D: {} });
    await next.offer(message, 'ciphertext', 123);
    expect(next.sent.map(([pub]) => pub)).toEqual(['B', 'C']);
    await expect(next.offer(message, 'ciphertext', 123)).resolves.toBe(false);
    expect(message.offers.map(o => o.pub)).toEqual(['A', 'B', 'C']);
  });

  it('reports refusal to the requester and only notifies that peer when pickup resumes', async () => {
    const send = vi.fn();
    const requester = { connected: true, dc: { readyState: 'open', send } };
    const other = { connected: true, dc: { readyState: 'open', send: vi.fn() } };
    let enabled = false;
    const relay = createMeshRelay({ enabled: () => enabled, peers: () => ({ requester, other }) });
    const data = request('ciphertext', { report: true });
    relay.reportPickup(requester, JSON.parse(data), relay.accept(sender, data));
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'peer_relay_result', ts: 123456, targetId: target, held: false });
    expect(relay.total()).toBe(0);
    enabled = true;
    await relay.policyChanged();
    await relay.policyChanged();
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1][0])).toEqual({ type: 'peer_relay_ready' });
    expect(other.dc.send).not.toHaveBeenCalled();
  });

  it('offers a copy to up to 3 connected holders, not just the first', async () => {
    const { offer, sent } = offerHarness({ A: {}, B: {}, C: {}, D: {}, E: {} });
    await expect(offer(contact, 'ciphertext', 123)).resolves.toBe(true);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(([pub]) => pub)).size).toBe(3);
    for (const [, msg] of sent) {
      expect(msg.type).toBe('peer_relay_request');
      expect(msg.targetId).toBe('target1');
      expect(msg.payload).toBe('ciphertext');
    }
  });

  it('never offers to the target itself or to peers that are not fully connected', async () => {
    const { offer, sent } = offerHarness({ TARGETPUB: { connected: false }, A: { connected: false }, B: { readyState: 'connecting' }, C: {}, D: { pairingPending: true } });
    await expect(offer(contact, 'ciphertext', 123)).resolves.toBe(true);
    expect(sent.map(([pub]) => pub)).toEqual(['C']);
  });

  it('a failed send does not stop the remaining offers', async () => {
    const { offer, sent } = offerHarness({ A: { throws: true }, B: {}, C: {}, D: {} });
    await expect(offer(contact, 'ciphertext', 123)).resolves.toBe(true);
    expect(sent.map(([pub]) => pub)).toEqual(['B', 'C', 'D']);
  });

  it('offers nothing when the target is directly connected', async () => {
    const { offer, sent } = offerHarness({ TARGETPUB: {}, A: {} });
    await expect(offer(contact, 'ciphertext', 123)).resolves.toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('returns false when no holder candidate is connected', async () => {
    const { offer, sent } = offerHarness({ A: { connected: false } });
    await expect(offer(contact, 'ciphertext', 123)).resolves.toBe(false);
    expect(sent).toHaveLength(0);
  });
});
