export function createScheduledSend(D) {
  const identity = D.identity(), timers = new Map(), flights = new Map();
  let stopped = false;
  // Only one attempt runs under the account's scheduled-send lock.
  let running;
  const alive = () => !stopped && !D.signal.aborted && D.identity().pub === identity.pub;
  const check = () => { if (!alive() || running?.cancelled) throw new Error('scheduled send cancelled'); };
  async function step(promise) { const value = await promise; check(); return value; }
  async function save(job) {
    check();
    if (!await step(D.put('identity', job, job.id))) throw new Error('scheduled persistence failed');
  }
  function arm(job, delay = Math.max(0, job.sendAt - D.now())) {
    if (!alive()) return;
    clearTimeout(timers.get(job.id)?.timer);
    const { id, contactId } = job;
    timers.set(id, { contactId, timer: setTimeout(() => run(id), delay) });
  }
  function cancelRecipient(contactId, persist) {
    for (const [id, entry] of timers) {
      if (entry.contactId !== contactId) continue;
      clearTimeout(entry.timer);
      timers.delete(id);
    }
    for (const flight of flights.values()) if (flight.contactId === contactId) flight.cancelled = true;
    if (!persist) return;
    // An attempt in another tab may still be saving its prepared payload.
    return D.lock(() => {
      if (!alive()) return;
      return new Promise((resolve, reject) => {
        const tx = D.db.transaction('identity', 'readwrite');
        const store = tx.objectStore('identity');
        const jobs = store.getAll();
        jobs.onsuccess = () => {
          for (const job of jobs.result) {
            if (job?.id?.startsWith('sched:') && job.contactId === contactId) store.delete(job.id);
          }
        };
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }, true);
  }
  async function prepare(job, contact) {
    const policy = await step(D.prepare(contact, job.text, job.ts));
    const meta = { ...policy.meta, msgId: identity.id + ':' + job.ts };
    const fields = { disappearAt: meta.disappearAt };
    const members = contact.isGroup ? (contact.members || []).filter(m => m.id !== identity.id) : [contact];
    let payload;
    const frank = {};
    if (contact.isGroup) {
      for (const member of members) await step(D.distribute(contact, member));
      await step(D.distributeOwn(contact));
      payload = await step(D.encryptGroup(contact.id, policy.wire));
      if (!payload) throw new Error('scheduled group encryption failed');
      Object.assign(fields, await step(D.author(contact.id, payload)), { groupId: contact.id, groupName: contact.name, isGroupSK: true });
      Object.assign(meta, { senderName: identity.name, mentions: [...job.text.matchAll(/@(\w+)/g)].map(m => m[1]) });
    } else {
      payload = await step(D.encrypt(policy.wire, contact.pubB64, frank));
      if (!payload) throw new Error('scheduled encryption failed');
      const sig = await step(D.sign(job.text));
      if (sig) Object.assign(fields, { sig, sigPub: identity.sigPub });
    }
    const account = await step(D.get('identity', 'account'));
    if (account?.root && account.root !== identity.pub) fields.acctRoot = account.root;
    job.prepared = { meta, wire: policy.wire, payload, fields, members, frank, done: [] };
    await save(job);
  }
  async function handoff(job, contact, member) {
    const p = job.prepared, peer = D.peer(member.pubB64), ack = D.ack();
    if (!identity.secondary && peer?.connected && peer.dc?.readyState === 'open' && ack) {
      try {
        await step(D.buffer(peer.dc));
        const wait = ack.expect(member.pubB64, job.ts);
        try {
          peer.dc.send(JSON.stringify({ v: D.version, type: contact.isGroup ? 'group_msg' : 'msg', msgId: p.meta.msgId,
            payload: p.payload, ts: job.ts, sender: identity.pub, name: identity.name, ...p.fields }));
        } catch(e) { ack.cancel(member.pubB64, job.ts); throw e; }
        if (await step(wait)) { D.status(job, 'delivered'); return true; }
      } catch(e) { check(); D.log(e); }
    }
    check();
    const confirmed = await step(D.relay(member.id, { to: member.id, from: identity.id, fromPub: identity.pub,
      fromName: identity.name, payload: p.payload, ts: job.ts, msgId: p.meta.msgId, ...p.fields }, member.pubB64, member, true));
    if (confirmed) D.status(job, 'deposited');
    return !!confirmed;
  }
  async function attempt(flight) {
    const { id } = flight;
    running = flight;
    let claimed = false, job;
    try {
      check();
      job = await step(D.get('identity', id));
      if (!job) return null;
      flight.contactId = job.contactId;
      if (job.sendAt > D.now()) return job.sendAt - D.now();
      if (job.sender && job.sender !== identity.pub) throw new Error('scheduled sender mismatch');
      if (!D.claim()) return D.MS.SEC;
      claimed = true;
      const contact = await step(D.get('contacts', job.contactId));
      if (!contact || (job.recipient && job.recipient !== contact.pubB64) || !await step(D.permit(contact))) throw new Error('scheduled recipient unavailable');
      if (!job.ts) {
        job.ts = D.timestamp(); job.sender = identity.pub; job.recipient = contact.pubB64;
        await save(job);
      }
      if (!job.prepared) await prepare(job, contact);
      const p = job.prepared;
      if (contact.isGroup && p.members.some(member => !(contact.members || []).some(current => current.pubB64 === member.pubB64))) throw new Error('scheduled group roster changed');
      if (D.expired(p.meta)) {
        await step(D.del('identity', id));
        D.failure();
        return null;
      }
      const record = { ...p.meta, contactId: contact.id, text: job.text, mine: true, ts: job.ts,
        ...(p.frank.frankId ? { frankId: p.frank.frankId } : {}) };
      if (!await step(D.get('messages', record.msgId))) {
        if (!await step(D.put('messages', record))) throw new Error('scheduled message persistence failed');
        D.append(contact, record);
        const stored = await step(D.get('contacts', contact.id));
        if (stored) {
          Object.assign(stored, { lastMsg: job.text.slice(0, 40), lastMsgAt: job.ts, lastDisappearAt: p.meta.disappearAt });
          await step(D.put('contacts', stored));
        }
        D.render();
      }
      if (!D.consume()) throw new Error('scheduled rate limit');
      await step(D.delay());
      if (D.expired(p.meta)) throw new Error('scheduled message expired');
      D.frank(p.frank);
      for (const member of p.members) {
        if (p.done.includes(member.pubB64)) continue;
        if (!await handoff(job, contact, member)) throw new Error('scheduled handoff not confirmed');
        p.done.push(member.pubB64);
        await save(job);
      }
      await step(D.copies(contact, job));
      await step(D.del('identity', id));
      return null;
    } catch(e) {
      if (alive() && !flight.cancelled) {
        D.log(e);
        if (!job?.attempts) D.failure();
        if (job) {
          job.attempts = (job.attempts || 0) + 1;
          try { await save(job); } catch(error) { D.log(error); }
        }
        return Math.min(D.MS.MIN, D.MS.SEC * 2 ** Math.min(job?.attempts || 0, 6));
      }
      return null;
    } finally { running = undefined; if (claimed) D.release(); }
  }
  function run(id) {
    if (!alive()) return Promise.resolve();
    if (flights.has(id)) return flights.get(id).promise;
    const entry = timers.get(id);
    clearTimeout(entry?.timer); timers.delete(id);
    const flight = { id, contactId: entry?.contactId };
    flight.promise = Promise.resolve().then(() => D.lock(() => attempt(flight)))
      .then(delay => { if (!flight.cancelled && delay !== null) arm(flight, delay); })
      .catch(e => { if (alive() && !flight.cancelled) { D.log(e); D.failure(); arm(flight, D.MS.MIN); } }).finally(() => flights.delete(id));
    flights.set(id, flight);
    return flight.promise;
  }
  return { arm, run, cancelRecipient, stop() { stopped = true; for (const { timer } of timers.values()) clearTimeout(timer); timers.clear(); } };
}
