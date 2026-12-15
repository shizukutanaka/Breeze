import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAppOutbox } from '../src/app/outbox.js';
import { createMeshRelay } from '../src/app/mesh-relay.js';
import { encodeExpiry } from '../src/app/disappearing.js';
import { outboxWorld, NOW, PEER, ME } from './helpers/outbox-world.js';

describe('reliable outbox', () => {
  it('waits offline, offers only ciphertext once, and keeps the original for confirmed delivery', async () => {
    const relay = createMeshRelay();
    const carrier = { connected: false, dc: { readyState: 'open', send: vi.fn() } };
    const holders = { Bob: carrier };
    const offerMesh = vi.fn((contact, payload, ts) => relay.sendRequest('Bob', carrier, contact, payload, ts));
    const w = outboxWorld({
      meshAvailable: (_, pub, offers) => relay.candidates(holders, pub, offers).length,
      offerMesh,
    });
    w.peer.connected = false;
    w.item.env = { type: 'msg', ts: NOW, payload: 'original' };
    for (let i = 0; i < 10; i++) {
      await w.flush();
      w.advance(30000);
    }
    expect(w.item.attempts).toBe(0);
    expect(offerMesh).not.toHaveBeenCalled();
    carrier.connected = true;
    await w.flush();
    await w.flush();
    expect(offerMesh).toHaveBeenCalledTimes(1);
    expect(offerMesh).toHaveBeenCalledWith({ id: PEER.slice(0, 12), pubB64: PEER, offers: [{ pub: 'Bob' }] }, 'original', NOW);
    expect(w.snapshots.at(-1)[0][1][0].meshOffers).toEqual([{ pub: 'Bob' }]);
    expect(w.item.meshOffers[0].held).toBeUndefined();
    expect(JSON.parse(carrier.dc.send.mock.calls[0][0])).toEqual({
      type: 'peer_relay_request', targetId: PEER.slice(0, 12), payload: 'original', ts: NOW, report: true,
    });
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
    expect(w.records.get(w.item.meta.msgId).dep).toBeUndefined();
    expect(w.queue.get(PEER)).toHaveLength(1);
    w.peer.connected = true;
    await w.flush();
    expect(w.peer.dc.send).toHaveBeenCalledWith(JSON.stringify(w.item.env));
    expect(w.records.get(w.item.meta.msgId).ack).toBe(true);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('matches pickup to the offered carrier, target and time, with no delivery or mailbox credit', async () => {
    const onPickup = vi.fn();
    const w = outboxWorld({ onPickup });
    w.item.meshOffers = [{ pub: 'Bob' }];
    const result = { ts: NOW, targetId: PEER.slice(0, 12), held: true };
    await w.delivery.meshResult('Eve', result);
    await w.delivery.meshResult('Bob', { ...result, targetId: 'other' });
    await w.delivery.meshResult('Bob', { ...result, ts: NOW + 1 });
    await w.delivery.meshResult('Bob', { ...result, held: 'yes' });
    expect(onPickup).not.toHaveBeenCalled();
    expect(w.item.meshOffers[0].held).toBeUndefined();
    await w.delivery.meshResult('Bob', result);
    await w.delivery.meshResult('Bob', result);
    expect(onPickup).toHaveBeenCalledTimes(1);
    expect(onPickup).toHaveBeenCalledWith(PEER);
    expect(w.snapshots.at(-1)[0][1][0].meshOffers).toEqual([{ pub: 'Bob', held: true }]);
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
    expect(w.records.get(w.item.meta.msgId).dep).toBeUndefined();
  });

  it('ignores late pickup results for expired messages', async () => {
    const onPickup = vi.fn();
    const w = outboxWorld({ onPickup });
    w.item.meta.disappearAt = NOW + 1;
    w.item.meshOffers = [{ pub: 'Bob' }];
    w.advance(1);
    await w.delivery.meshResult('Bob', { ts: NOW, targetId: PEER.slice(0, 12), held: true });
    expect(w.item.meshOffers).toEqual([{ pub: 'Bob' }]);
    expect(onPickup).not.toHaveBeenCalled();
  });

  it('checks an accepted pickup once on each new channel and restores only a missing copy', async () => {
    const relay = createMeshRelay();
    const sent = [];
    const channel = () => ({ readyState: 'open', send: raw => sent.push(JSON.parse(raw)) });
    const bob = { connected: true, dc: channel() };
    const other = { connected: true, dc: { readyState: 'open', send: vi.fn() } };
    const peers = { Other: other, Bob: bob };
    const w = outboxWorld({
      peer: pub => peers[pub],
      meshAvailable: (_, pub, offers) => relay.candidates(peers, pub, offers).length,
      offerMesh: (contact, payload, ts) => {
        const candidates = relay.candidates(peers, contact.pubB64, contact.offers);
        for (const [pub, peer] of candidates) relay.sendRequest(pub, peer, contact, payload, ts);
        return candidates.length > 0;
      },
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original' };
    w.item.meshOffers = [{ pub: 'Bob' }];
    const targetId = PEER.slice(0, 12);
    const result = { ts: NOW, targetId, held: true };
    const missing = { ...result, check: true, held: false, paused: false };
    await w.delivery.meshResult('Bob', result);
    await w.delivery.meshResult('Bob', missing);
    await w.flush();
    expect(sent).toHaveLength(0);
    bob.dc = channel();
    await w.flush();
    await w.flush();
    expect(sent).toEqual([{ type: 'peer_relay_check', ts: NOW, targetId }]);
    await w.delivery.meshResult('Bob', { ...result, check: true });
    await w.delivery.meshResult('Bob', missing);
    await w.flush();
    expect(sent).toHaveLength(1);
    bob.dc = channel();
    await w.flush();
    expect(sent[1]).toEqual(sent[0]);
    w.advance(500);
    await w.delivery.meshResult('Bob', missing);
    expect(sent).toHaveLength(3);
    await w.flush();
    await w.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: 'peer_relay_request', targetId, payload: 'original', ts: NOW, report: true, restoreAge: 500 });
    // Lose the restore receipt. A new connection asks for status only.
    bob.dc = channel();
    await w.flush();
    expect(sent[3]).toEqual(sent[0]);
    await w.delivery.meshResult('Bob', { ...result, check: true });
    await w.delivery.meshResult('Bob', result);
    await w.flush();
    expect(sent).toHaveLength(4);
    expect(other.dc.send).not.toHaveBeenCalled();
    expect(w.item.meshOffers).toEqual([{ pub: 'Bob', held: true }]);
    expect(w.item.attempts).toBe(0);
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('restores an existing holder without adding contacts when another holder is offline', async () => {
    const relay = createMeshRelay();
    const bob = { connected: true, dc: { readyState: 'open', send: vi.fn() } };
    const peers = { Bob: bob, Other: { connected: true, dc: { readyState: 'open', send: vi.fn() } } };
    const w = outboxWorld({
      peer: pub => peers[pub],
      meshAvailable: (_, pub, offers) => relay.candidates(peers, pub, offers).length,
      offerMesh: (contact, payload, ts) => relay.sendRequest('Bob', bob, contact, payload, ts),
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original' };
    w.item.meshOffers = [{ pub: 'Bob', held: true }, { pub: 'Offline', held: true }];
    await w.flush();
    await w.delivery.meshResult('Bob', { ts: NOW, targetId: PEER.slice(0, 12), check: true, held: false, paused: true });
    await w.flush();
    expect(bob.dc.send).toHaveBeenCalledTimes(1);
    expect(relay.candidates(peers, PEER, w.item.meshOffers)).toEqual([]);
    bob.relayPaused = false;
    expect(relay.candidates(peers, PEER, w.item.meshOffers).map(([pub]) => pub)).toEqual(['Bob']);
    await w.flush();
    expect(JSON.parse(bob.dc.send.mock.calls[1][0])).toMatchObject({ restoreAge: 0, payload: 'original' });
  });

  it.each(['expired', 'blocked', 'pairing', 'closed', 'too old'])('skips pickup checks when %s', async reason => {
    const bob = { connected: true, pairingPending: reason === 'pairing',
      dc: { readyState: reason === 'closed' ? 'closed' : 'open', send: vi.fn() } };
    const w = outboxWorld({
      peer: pub => pub === 'Bob' ? bob : null,
      meshFresh: () => reason !== 'too old',
      permit: async () => reason !== 'blocked',
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original' };
    w.item.meshOffers = [{ pub: 'Bob', held: true }];
    if (reason === 'expired') w.item.meta.disappearAt = NOW;
    await w.flush();
    expect(bob.dc.send).not.toHaveBeenCalled();
  });

  it('can offer again after a previously declining carrier resumes', async () => {
    const relay = createMeshRelay();
    const bob = { connected: true, dc: { readyState: 'open', send: vi.fn() } };
    const w = outboxWorld({
      peer: pub => pub === 'Bob' ? bob : null,
      meshAvailable: (_, pub, offers) => relay.candidates({ Bob: bob }, pub, offers).length,
      offerMesh: (contact, payload, ts) => relay.sendRequest('Bob', bob, contact, payload, ts),
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original' };
    await w.flush();
    const result = { ts: NOW, targetId: PEER.slice(0, 12), held: false };
    await w.delivery.meshResult('Bob', result);
    await w.flush();
    expect(bob.dc.send).toHaveBeenCalledTimes(1);
    expect(bob.relayPaused).toBe(true);
    bob.relayPaused = false;
    await w.flush();
    expect(bob.dc.send).toHaveBeenCalledTimes(2);
    await w.delivery.meshResult('Bob', { ...result, held: true });
    expect(w.item.meshOffers).toHaveLength(1);
    expect(w.item.meshOffers[0].held).toBe(true);
    expect(w.item.attempts).toBe(0);
  });

  it.each([{ meshOffered: true }, { meshOffers: [{ pub: 'Bob', held: true }] }])('does not expand old or accepted offers after restart: %o', async saved => {
    const offerMesh = vi.fn();
    const w = outboxWorld({ peer: () => null, meshAvailable: () => true, offerMesh });
    Object.assign(w.item, saved, { env: { type: 'msg', ts: NOW, payload: 'original' } });
    await w.flush();
    expect(offerMesh).not.toHaveBeenCalled();
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('persists a manual retry while the only peer is still pairing', async () => {
    const w = outboxWorld();
    w.peer.pairingPending = true;
    w.item.failed = true;
    w.item.attempts = 5;
    await w.delivery.retry(PEER, w.item);
    expect(w.snapshots.at(-1)[0][1][0]).toMatchObject({ failed: false, attempts: 0 });
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    w.peer.pairingPending = false;
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it.each(['blocked', 'file', 'expired', 'unsaved'])('does not offer %s messages to a carrier', async reason => {
    const offerMesh = vi.fn();
    const w = outboxWorld({
      peer: () => null, meshAvailable: () => true, offerMesh,
      permit: async () => reason !== 'blocked', persist: async () => reason !== 'unsaved',
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original', isFile: reason === 'file' };
    if (reason === 'expired') w.item.meta.disappearAt = NOW;
    await w.flush();
    expect(offerMesh).not.toHaveBeenCalled();
  });

  it('still deposits at a mailbox if an offline relay request fails', async () => {
    const w = outboxWorld({
      peer: () => null, canRelay: () => true, meshAvailable: () => true,
      offerMesh: vi.fn(async () => { throw new Error('carrier disconnected'); }),
    });
    w.item.env = { type: 'msg', ts: NOW, payload: 'original', sender: ME };
    await w.flush();
    expect(w.D.offerMesh).toHaveBeenCalledTimes(1);
    expect(w.D.post).toHaveBeenCalledTimes(1);
    expect(w.records.get(w.item.meta.msgId).dep).toBe(true);
  });

  it.each([false, true])('requires a positive deposit ACK on file retry: %s', async ack => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null, post: vi.fn(async () => ({ ok: true, json: async () => ({ ack }) })) });
    w.item.env = { type: 'msg', ts: NOW, isFile: true, payload: 'original', sender: ME };
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(ack ? 0 : 1);
    expect(!!w.records.get(w.item.meta.msgId).dep).toBe(ack);
  });
  it('does nothing for an empty peer queue', async () => {
    const w = outboxWorld({ items: [] });
    await w.flush();
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
  });

  it.each([null, new Error('encryption unavailable')])('retains and persists an entry when encryption fails: %s', async failure => {
    const encrypt = vi.fn(async () => { if (failure instanceof Error) throw failure; return failure; });
    const w = outboxWorld({ encrypt });
    await w.flush();
    expect(w.queue.get(PEER)).toEqual([w.item]);
    expect(w.item.attempts).toBe(1);
    expect(w.snapshots.at(-1)[0][1][0].text).toBe('hello');
    expect(w.peer.dc.send).not.toHaveBeenCalled();
  });

  it('retains a socket exception and retries the same ciphertext, not a new ratchet message', async () => {
    const w = outboxWorld();
    w.peer.dc.send.mockImplementation(() => { throw new Error('closed mid-send'); });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.ack.size).toBe(0);
    const sent = w.peer.dc.send.mock.calls[0][0];
    w.advance(5000);
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.peer.dc.send.mock.calls[1][0]).toBe(sent);
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
  });

  it('a socket write without a storage ACK neither removes nor marks delivered', async () => {
    const w = outboxWorld();
    w.peer.dc.send.mockImplementation(() => {});
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
    expect(w.D.stat).toHaveBeenCalledWith('directNoAck');
  });

  it('single-flights concurrent timer/reconnect flushes through a deferred storage ACK', async () => {
    const w = outboxWorld();
    let sent;
    const didSend = new Promise(resolve => { sent = resolve; });
    w.peer.dc.send.mockImplementation(sent);
    const first = w.flush();
    await didSend;
    const second = w.flush();
    expect(second).toBe(first);
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.ack.resolve(PEER, NOW)).toBe(true);
    await Promise.all([first, second]);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.snapshots.at(-1)[0][1]).toHaveLength(0);
    expect(w.records.get(ME + ':' + NOW).ack).toBe(true);
  });

  it('removes after a successful sealed deposit, but records only deposited', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.D.post).toHaveBeenCalledWith(expect.anything(), '/sealed/send', expect.objectContaining({ to: PEER.slice(0, 12) }));
    expect(w.records.get(w.item.meta.msgId)).toMatchObject({ dep: true, failed: false });
    expect(w.records.get(w.item.meta.msgId).ack).toBeUndefined();
  });

  it('retains a rejected deposit and its identical sealed wire across reload', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null, post: vi.fn(async () => ({ ok: false, status: 503 })) });
    await w.flush();
    const first = w.D.post.mock.calls[0][2];
    const restored = structuredClone(w.queue.get(PEER));
    w.delivery.stop();
    w.queue.set(PEER, restored);
    const delivery = createAppOutbox(w.D);
    await delivery.flush(PEER);
    expect(w.D.post).toHaveBeenCalledTimes(1);
    w.advance(5000);
    await delivery.flush(PEER);
    expect(w.D.post.mock.calls[1][2]).toEqual(first);
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.D.buildWire).toHaveBeenCalledTimes(1);
    expect(restored[0].attempts).toBe(2);
  });

  it('enforces bounded 5/10/20/40s backoff and marks the exact message failed after five attempts', async () => {
    const w = outboxWorld({ encrypt: vi.fn(async () => null) });
    const neighbor = { msgId: 'neighbor', ts: NOW + 1, mine: true, text: 'not the failed message' };
    w.records.set(neighbor.msgId, neighbor);
    await w.flush();
    for (const delay of [5000, 10000, 20000, 40000]) {
      expect(w.item.nextAt - w.now()).toBe(delay);
      await w.flush();
      const attempts = w.item.attempts;
      w.advance(delay - 1);
      await w.flush();
      expect(w.item.attempts).toBe(attempts);
      w.advance(1);
      await w.flush();
    }
    expect(w.D.encrypt).toHaveBeenCalledTimes(5);
    expect(w.item.failed).toBe(true);
    expect(w.records.get(w.item.meta.msgId).failed).toBe(true);
    expect(w.records.get('neighbor').failed).toBeUndefined();
    w.advance(100000);
    await w.flush();
    expect(w.D.encrypt).toHaveBeenCalledTimes(5);
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('preserves authenticated original ID, timestamp and deadline on retries and stops at expiry', async () => {
    const meta = { msgId: ME + ':' + NOW, ts: NOW, disappearAt: NOW + 30000, authenticated: true };
    const text = encodeExpiry('timed', meta, 'text');
    const w = outboxWorld({ items: [{ text, meta, ts: NOW, attempts: 0 }] });
    w.peer.dc.send.mockImplementation(() => { throw new Error('socket'); });
    await w.flush();
    w.advance(5000);
    await w.flush();
    for (const [wire] of w.peer.dc.send.mock.calls) expect(JSON.parse(wire)).toMatchObject({ ts: NOW, disappearAt: NOW + 30000 });
    expect(w.D.encrypt).toHaveBeenCalledTimes(1);
    expect(w.D.encrypt).toHaveBeenCalledWith(text, PEER);
    expect(w.item.meta).toEqual(meta);
    w.advance(25000);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(2);
  });

  it('manual retry resets capped attempts, clears failed status and keeps the original deadline/ciphertext', async () => {
    const w = outboxWorld({ items: [{ text: 'retry', ts: NOW, meta: { msgId: ME + ':' + NOW, disappearAt: NOW + 30000 }, failed: true, attempts: 5, env: { ts: NOW, payload: 'original', disappearAt: NOW + 30000 } }] });
    w.records.get(w.item.meta.msgId).failed = true;
    await w.delivery.retry(PEER, w.item);
    expect(w.D.encrypt).not.toHaveBeenCalled();
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
    expect(w.peer.dc.send).toHaveBeenCalledWith(JSON.stringify(w.item.env));
    expect(w.records.get(w.item.meta.msgId)).toMatchObject({ ack: true, failed: false, disappearAt: NOW + 30000 });
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('does not send through a blocked/unverified contact', async () => {
    const w = outboxWorld({ permit: vi.fn(async () => false) });
    await w.flush();
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.item.attempts).toBe(0);
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('keeps the existing keyboard-accessible failed retry affordance on the matching bubble', async () => {
    const attrs = new Map();
    const el = { setAttribute: (key, val) => attrs.set(key, val), removeAttribute: key => attrs.delete(key) };
    const w = outboxWorld({ encrypt: async () => null, contact: () => ({ pubB64: PEER }),
      dom: () => ({ querySelectorAll: () => [{ dataset: { msgid: ME + ':' + NOW }, querySelector: () => el }] }),
    });
    w.item.attempts = 4;
    await w.flush();
    expect(el.className).toBe('msg-status failed');
    expect(el.textContent).toBe('✗');
    expect(el.title).toBe('sendFailed');
    expect(Object.fromEntries(attrs)).toEqual({ 'data-action': 'retry-msg', role: 'button', tabindex: '0' });
  });

  it('removes from the current queue even when an expiry sweep replaces its array during a send', async () => {
    const w = outboxWorld();
    w.D.buffer.mockImplementation(async () => { w.queue.set(PEER, [...w.queue.get(PEER)]); });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
  });

  it('pin mismatches withhold every copy, never count as a successful deposit', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null, origin: () => false, verdict: async () => 'mismatch' });
    await w.flush();
    expect(w.D.post).not.toHaveBeenCalled();
    expect(w.queue.get(PEER)).toHaveLength(1);
  });

  it('tries the next known home after a refused sealed deposit, with no plain fallback', async () => {
    const w = outboxWorld({ canRelay: () => true, peer: () => null,
      homes: async () => ({ homes: [{ url: 'https://first.test' }, { url: 'https://second.test' }] }),
      post: vi.fn(async entry => ({ ok: entry.url.includes('second') })),
    });
    await w.flush();
    expect(w.D.post).toHaveBeenCalledTimes(2);
    expect(w.D.post.mock.calls.map(call => call[1])).toEqual(['/sealed/send', '/sealed/send']);
    expect(w.queue.get(PEER)).toHaveLength(0);
  });

  it('retains after storage failure without sending unpersisted ciphertext', async () => {
    const w = outboxWorld({ persist: vi.fn(async () => false) });
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.D.post).not.toHaveBeenCalled();
  });

  it('does not resend a confirmed handoff if persisting queue removal fails', async () => {
    const w = outboxWorld();
    w.D.persist.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(1);
    w.advance(5000);
    await w.flush();
    expect(w.queue.get(PEER)).toHaveLength(0);
    expect(w.peer.dc.send).toHaveBeenCalledTimes(1);
  });

  it('cannot continue an old account send after stop during encryption', async () => {
    let finish, started;
    const didStart = new Promise(resolve => { started = resolve; });
    const w = outboxWorld({ encrypt: vi.fn(() => { started(); return new Promise(resolve => { finish = resolve; }); }) });
    const flush = w.flush();
    await didStart;
    w.delivery.stop();
    const snapshots = w.snapshots.length;
    finish('old-account-ciphertext');
    await flush;
    expect(w.peer.dc.send).not.toHaveBeenCalled();
    expect(w.snapshots).toHaveLength(snapshots);
  });

  it('is bridged, account-stopped, periodically retried and routed through the existing vault-aware settings store', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
    expect(html).toContain("import { createAppOutbox } from './src/app/outbox.js'");
    expect(html).toContain('globalThis.__breezeOutbox.createAppOutbox(');
    expect(html).toContain('persist: () => _persistOutbox(accountDb)');
    expect(html).toContain('failed: m.failed, ack: m.ack, dep: m.dep, readAt: m.readAt');
    expect(html).toContain('_outboxDelivery?.stop();');
    expect(html).toContain("for (const pub of _outbox.keys()) flushOutbox(pub).catch");
    expect(html).toContain('env');
    expect(sw).toContain("'/src/app/outbox.js'");
  });
});
