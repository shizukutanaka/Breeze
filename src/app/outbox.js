export function createReliableOutbox(D) {
  const flights = new Map();
  // A pickup receipt can outlive a memory-only copy. Check each receipt
  // once per new channel, without persisting any connection state.
  const checks = new WeakMap();
  const cap = 5;
  let stopped = false;
  const alive = (peer, item) => !stopped && D.queue.get(peer)?.includes(item);
  const expired = item => D.expired(item.meta, D.now());
  const meshFresh = D.meshFresh ?? (() => true);
  const backoff = attempts => D.retryMs * 2 ** Math.min(Math.max(attempts - 1, 0), 3);

  function channelChecks(dc) {
    if (!checks.has(dc)) checks.set(dc, new WeakMap());
    return checks.get(dc);
  }

  function needsCheck(offer) {
    // A reconnect may also have interrupted the reply to a restore.
    const interrupted = offer.restore && offer.held === undefined;
    if (!offer.held && !interrupted) return false;
    const p = D.peer(offer.pub);
    return p?.connected && !p.pairingPending && !p.relayPaused && p.dc?.readyState === 'open' &&
      !checks.get(p.dc)?.has(offer);
  }

  function canOffer(item) {
    return !item.meshOffers?.some(o => o.held) || item.meshOffers.some(o => o.restore && o.held === false);
  }

  function checkPickups(peer, item) {
    for (const offer of item.meshOffers) {
      if (!needsCheck(offer)) continue;
      const { dc } = D.peer(offer.pub);
      try {
        dc.send(JSON.stringify({ type: 'peer_relay_check', targetId: peer.slice(0, 12), ts: item.ts }));
        channelChecks(dc).set(offer, 'pending');
      } catch (e) { D.log(e); }
    }
  }

  // Offer only a previously encrypted, persisted copy. A carrier cannot
  // settle an outbox item: that still takes a direct ACK or mailbox deposit.
  async function offerToMesh(peer, item) {
    try {
      if (!await D.persist() || !alive(peer, item) || expired(item) || !meshFresh(item.ts)) return;
      item.meshOffers ??= [];
      if (!canOffer(item)) return;
      const contact = { id: peer.slice(0, 12), pubB64: peer, offers: item.meshOffers };
      if (item.meshOffers.some(o => o.restore)) contact.restoreAge = Math.max(0, D.now() - item.ts);
      if (await D.offerMesh(contact, item.env.payload, item.ts) && alive(peer, item)) {
        await D.persist();
      }
    } catch (e) { D.log(e); }
  }

  // Only a holder that was sent this specific envelope can report pickup.
  // The original stays queued for a direct ACK or a mailbox deposit.
  async function meshResult(holder, msg) {
    if (stopped || typeof msg.held !== 'boolean' || !Number.isSafeInteger(msg.ts)) return;
    const carrier = D.peer(holder);
    if (!carrier?.connected || carrier.pairingPending || carrier.dc?.readyState !== 'open') return;
    for (const [peer, items] of D.queue) {
      if (peer.slice(0, 12) !== msg.targetId) continue;
      const item = items.find(m => m.ts === msg.ts);
      if (!item || item.failed || item.handoff || expired(item) || !meshFresh(item.ts)) continue;
      const offer = item.meshOffers?.find(o => o.pub === holder);
      if (!offer) continue;
      const status = channelChecks(carrier.dc);
      const checked = msg.check === true;
      if (checked ? status.get(offer) !== 'pending' : offer.held !== undefined) continue;
      status.set(offer, 'checked');
      if (offer.held === msg.held) return;
      offer.held = msg.held;
      if (msg.held) delete offer.restore;
      else {
        if (checked) offer.restore = true;
        if (!checked || msg.paused) carrier.relayPaused = true;
      }
      if (msg.held || checked) D.onPickup?.(peer);
      try { await D.persist(); } catch (e) { D.log(e); }
      if (checked && !msg.held && !carrier.relayPaused) return flush(peer);
      return;
    }
  }

  async function run(peer) {
    for (const item of [...(D.queue.get(peer) || [])]) {
      if (!alive(peer, item)) return;
      try {
        const queue = D.queue.get(peer);
        if (expired(item)) {
          queue.splice(queue.indexOf(item), 1);
          if (!await D.persist()) queue.push(item);
          continue;
        }
        if (item.failed || item.nextAt > D.now()) continue;
        // With neither a mailbox nor a direct connection, polling is
        // not a delivery attempt. Check for a new carrier until expiry.
        const waiting = !item.handoff && D.waitingForRoute?.(peer);
        // Legacy meshOffered entries have no record of which contacts
        // were asked, so keep their original one-batch limit.
        const eligible = !item.handoff && !item.meshOffered && item.env?.type === 'msg' &&
          !item.env.isFile && item.env.payload && meshFresh(item.ts);
        const check = eligible && waiting && item.meshOffers?.some(needsCheck);
        const offer = eligible && canOffer(item) && D.meshAvailable?.(item.ts, peer, item.meshOffers);
        const exhausted = item.attempts >= cap || D.now() - item.ts > D.maxAge;
        if (waiting && !check && !offer && !item.resetStatus && !exhausted) continue;
        if (!await D.permit(peer) || !alive(peer, item)) return;
        if (item.resetStatus) {
          await D.status(peer, item, 'sent');
          if (!alive(peer, item)) return;
          delete item.resetStatus;
          if (waiting && !await D.persist()) item.resetStatus = true;
        }
        if (!alive(peer, item)) return;
        if (!item.handoff && exhausted) {
          await D.status(peer, item, 'failed');
          if (!alive(peer, item)) return;
          item.failed = true;
          await D.persist();
          if (!stopped && D.now() - item.ts > D.maxAge) D.stale(peer);
          continue;
        }
        if (!item.handoff) {
          if (check && !expired(item) && meshFresh(item.ts)) checkPickups(peer, item);
          if (offer) await offerToMesh(peer, item);
          if (waiting || !alive(peer, item) || expired(item)) continue;
          item.attempts = (item.attempts || 0) + 1;
          item.nextAt = D.now() + backoff(item.attempts);
          if (!await D.persist() || !alive(peer, item)) continue;
          if (!item.env) item.env = await D.prepare(peer, item);
          if (!alive(peer, item)) return;
          if (!item.env) throw new Error('Outbox encryption failed');
          if (!await D.persist() || !alive(peer, item)) continue;
          if (expired(item)) continue;
          item.handoff = await D.handoff(peer, item, () => alive(peer, item) && !expired(item));
          if (!alive(peer, item)) return;
        }
        if (item.handoff) {
          await D.status(peer, item, item.handoff);
          if (!alive(peer, item)) return;
          const current = D.queue.get(peer);
          const index = current.indexOf(item);
          current.splice(index, 1);
          if (!await D.persist() && !stopped) current.splice(index, 0, item);
          continue;
        }
      } catch(e) { D.log(e); }
      if (!alive(peer, item)) return;
      if (!item.handoff && item.attempts >= cap) {
        try { await D.status(peer, item, 'failed'); item.failed = true; } catch(e) { D.log(e); }
      }
      if (!alive(peer, item)) return;
      try { await D.persist(); } catch(e) { D.log(e); }
    }
  }

  function flush(peer) {
    if (stopped) return Promise.resolve();
    if (flights.has(peer)) return flights.get(peer);
    const flight = Promise.resolve().then(() => run(peer)).catch(D.log).finally(() => flights.delete(peer));
    flights.set(peer, flight);
    return flight;
  }

  function retry(peer, item) {
    if (stopped || flights.has(peer)) return flights.get(peer) || Promise.resolve();
    item.failed = false;
    item.attempts = 0;
    item.nextAt = 0;
    item.resetStatus = true;
    return flush(peer);
  }
  return { flush, retry, meshResult, stop() { stopped = true; } };
}

export function createAppOutbox(D) {
  let stopped = false;
  const active = valid => !stopped && valid();
  const identity = D.identity();
  const db = D.db;
  async function status(peer, item, state) {
    if (D.status) return D.status(peer, item, state);
    const msgId = item.meta?.msgId || identity.id + ':' + item.ts;
    const m = await db.get('messages', msgId);
    if (stopped || !m || !m.mine) return;
    if (state === 'failed' && (m.ack || m.readAt)) return;
    m.failed = state === 'failed';
    if (state === 'delivered') m.ack = true;
    if (state === 'deposited') m.dep = true;
    if (!await db.put('messages', m)) throw new Error('Outbox status persistence failed');
    if (stopped || D.contact()?.pubB64 !== peer) return;
    const box = D.dom('msg-messages');
    const el = box ? [...box.querySelectorAll('.msg.me')].find(e => e.dataset.msgid === msgId)?.querySelector('.msg-status') : null;
    if (!el || m.readAt) return;
    const shown = m.ack ? 'delivered' : state;
    el.className = 'msg-status ' + shown;
    el.textContent = shown === 'failed' ? '✗' : shown === 'delivered' ? '✓✓' : '✓';
    el.title = D.t(shown === 'failed' ? 'sendFailed' : shown);
    for (const [key, value] of [['data-action', 'retry-msg'], ['role', 'button'], ['tabindex', '0']]) {
      if (shown === 'failed') el.setAttribute(key, value); else el.removeAttribute(key);
    }
  }
  const delivery = createReliableOutbox({ ...D, status,
    waitingForRoute(peer) {
      const p = D.peer(peer);
      return !D.canRelay() && !(p?.connected && !p.pairingPending && p.dc?.readyState === 'open');
    },
    async prepare(peer, item) {
      const payload = await D.encrypt(item.text, peer);
      return payload && { v: D.version, type: 'msg', payload, ts: item.ts, sender: identity.pub, name: identity.name,
        disappearAt: item.meta?.disappearAt, replyTo: item.meta?.replyTo, nrn: item.meta?.nrn };
    },
    async handoff(peer, item, valid) {
      const p = D.peer(peer);
      const ack = D.ack();
      if (p?.connected && !p.pairingPending && p.dc?.readyState === 'open' && ack) {
        try {
          await D.buffer(p.dc);
          if (!active(valid)) return false;
          const wait = ack.expect(peer, item.ts);
          try { p.dc.send(JSON.stringify(item.env)); }
          catch(e) { ack.cancel(peer, item.ts); throw e; }
          const confirmed = await wait;
          if (!active(valid)) return false;
          D.stat(confirmed ? 'directAck' : 'directNoAck');
          if (confirmed) return 'delivered';
        } catch(e) { D.log(e); }
      }
      if (!active(valid) || !D.canRelay()) return false;
      const contact = await db.get('contacts', peer.slice(0, 12));
      if (!active(valid)) return false;
      const { type, v, sender, name, ...content } = item.env;
      const payload = { ...content, to: peer.slice(0, 12), from: identity.id, fromPub: sender, fromName: name, ...D.homeMetadata() };
      if (!item.wire) item.wire = await D.buildWire(payload.to, payload, peer, item.ts);
      if (!active(valid) || !await D.persist() || !active(valid)) return false;
      const { homes } = await D.homes(contact, payload.to);
      for (const entry of homes) {
        if (!active(valid) || !D.canRelay()) return false;
        if (!D.origin(entry) && await D.verdict(entry) === 'mismatch') continue;
        if (!active(valid)) return false;
        try {
          const r = await D.post(entry, '/sealed/send', { to: payload.to, envelope: JSON.stringify(item.wire) });
          if (!active(valid)) return false;
          if (r?.ok && (!item.env.isFile || (await r.json()).ack)) return 'deposited';
          if (r?.status === 429) D.quota(await r.json().catch(() => ({})));
        } catch(e) { D.log(e); }
      }
      return false;
    },
  });
  return { ...delivery, status, stop() { stopped = true; delivery.stop(); } };
}
