import { expired, encodeExpiry } from './disappearing.js';

function sliceNoSplit(s, n) {
  const o = s.slice(0, n);
  return o.length && o.charCodeAt(o.length - 1) >= 0xD800 && o.charCodeAt(o.length - 1) <= 0xDBFF ? o.slice(0, -1) : o;
}

export function createFileTransfer(D) {
  const transfers = new Map();
  const pending = new Map();
  let generation = 0;
  function acknowledge(contact, id) { pending.get(key(contact.pubB64, id))?.(true); }
  const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  const key = (pub, id) => pub + ':' + id;
  function discard(k) {
    const fc = transfers.get(k);
    if (fc) { clearTimeout(fc.timer); fc.progress?.remove(); transfers.delete(k); }
  }
  function prune() {
    for (const [k, fc] of transfers) if (expired(fc, D.now()) || D.now() - fc.started > D.ms.MIN * 5) discard(k);
  }
  function manifest(contact, body, meta) {
    try {
      const m = JSON.parse(body);
      prune();
      if (!meta.authenticated || expired(meta, D.now()) || !/^ea01[0-9a-f]{28}$/.test(m.fileId) ||
        !Number.isSafeInteger(m.size) || m.size < 1 || m.size > D.config.FILE_MAX ||
        typeof m.name !== 'string' || m.name.length > 255 || typeof m.mime !== 'string' || m.mime.length > 128 ||
        !/^[0-9a-f]{64}$/.test(m.sha256) || transfers.size >= 10) return false;
      const k = key(contact.pubB64, m.fileId);
      if (transfers.has(k)) return false;
      transfers.set(k, { ...m, ...meta, started: D.now(), chunks: [], received: new Set(), total: Math.ceil(m.size / D.config.CHUNK_SIZE) });
      transfers.get(k).timer = setTimeout(() => discard(k), meta.disappearAt - D.now());
      return true;
    } catch (e) { D.dbg(e, 'expiry-manifest'); return false; }
  }
  async function chunk(contact, buffer) {
    if (buffer.byteLength < 28) return;
    const view = new DataView(buffer), b = new Uint8Array(buffer);
    const fileId = Array.from(b.subarray(0, 16), x => x.toString(16).padStart(2, '0')).join('');
    const k = key(contact.pubB64, fileId), timed = fileId.startsWith('ea01');
    const seq = view.getUint32(16), total = view.getUint32(20), nameLen = view.getUint16(24), mimeLen = view.getUint16(26);
    const offset = 28 + nameLen + mimeLen, maxChunks = Math.ceil(D.config.FILE_MAX / D.config.CHUNK_SIZE);
    if (!total || total > maxChunks || seq >= total || nameLen > 1024 || mimeLen > 128 || offset > b.length || b.length - offset > D.config.CHUNK_SIZE) return;
    prune();
    if (!transfers.has(k)) {
      if (timed || transfers.size >= 10) return;
      transfers.set(k, { total, chunks: [], received: new Set(), started: D.now(), ts: D.now(), name: sliceNoSplit(new TextDecoder().decode(b.subarray(28, 28 + nameLen)), 255), mime: new TextDecoder().decode(b.subarray(28 + nameLen, offset)) });
    }
    const fc = transfers.get(k);
    if (expired(fc, D.now()) || total !== fc.total || fc.completing || fc.received.has(seq)) return;
    const data = b.slice(offset);
    if (timed && data.length !== Math.min(D.config.CHUNK_SIZE, fc.size - seq * D.config.CHUNK_SIZE)) { discard(k); return; }
    fc.chunks[seq] = data; fc.received.add(seq);
    if (fc.received.size !== fc.total) return;
    fc.completing = true;
    try {
      const blob = new Blob(fc.chunks, { type: fc.mime });
      if (blob.size > D.config.FILE_MAX || (timed && (blob.size !== fc.size || await digest(await blob.arrayBuffer()) !== fc.sha256)) || expired(fc, D.now())) return;
      const meta = { msgId: fc.msgId || contact.id + ':' + fc.ts, disappearAt: fc.disappearAt };
      const fileData = JSON.stringify({ type: 'file', name: fc.name, mime: fc.mime, data: D.base64(await blob.arrayBuffer()) });
      if (expired(fc, D.now())) return;
      await D.accept(contact, fileData, fc.ts, meta);
      D.peers()[contact.pubB64]?.dc?.send(JSON.stringify({ type: 'file_ack', fileId }));
    } catch (e) { D.dbg(e, 'binary-receive'); }
    finally { discard(k); }
  }
  async function binary(contact, file, meta, valid = () => true) {
    let progress;
    let finish;
    try {
      if (!await D.permit(contact) || !valid()) return false;
      if (!file.size || file.size > D.config.FILE_MAX) return false;
      const dc = D.peers()[contact.pubB64]?.dc;
      if (dc?.readyState !== 'open') return false;
      if (meta.disappearAt && !meta.authenticated) return false;
      const bytes = await file.arrayBuffer(), fileId = crypto.getRandomValues(new Uint8Array(16));
      if (!meta.authenticated && fileId[0] === 0xea && fileId[1] === 0x01) fileId[0] = 0;
      if (meta.authenticated) {
        fileId[0] = 0xea; fileId[1] = 0x01;
        const id = Array.from(fileId, x => x.toString(16).padStart(2, '0')).join('');
        const body = JSON.stringify({ fileId: id, size: file.size, name: sliceNoSplit(file.name, 255), mime: file.type || 'application/octet-stream', sha256: await digest(bytes) });
        const payload = await D.encrypt(encodeExpiry(body, meta, 'manifest'), contact.pubB64);
        if (!payload || expired(meta, D.now()) || !await D.permit(contact) || !valid()) return false;
        const ack = D.expect(contact.pubB64, meta.ts);
        dc.send(JSON.stringify({ type: 'msg', sender: D.myPub(), name: D.myName(), ts: meta.ts, payload }));
        if (!await ack || expired(meta, D.now())) return false;
      }
      const name = new TextEncoder().encode(sliceNoSplit(file.name, 255)), mime = new TextEncoder().encode(file.type || 'application/octet-stream');
      const total = Math.ceil(bytes.byteLength / D.config.CHUNK_SIZE);
      const id = Array.from(fileId, x => x.toString(16).padStart(2, '0')).join('');
      let timer;
      const completion = new Promise(resolve => {
        finish = value => { clearTimeout(timer); pending.delete(key(contact.pubB64, id)); resolve(value); };
        pending.set(key(contact.pubB64, id), finish);
      });
      progress = D.progress(file.name);
      for (let seq = 0; seq < total; seq++) {
        const data = new Uint8Array(bytes, seq * D.config.CHUNK_SIZE, Math.min(D.config.CHUNK_SIZE, bytes.byteLength - seq * D.config.CHUNK_SIZE));
        const packet = new ArrayBuffer(28 + name.length + mime.length + data.length), view = new DataView(packet), b = new Uint8Array(packet);
        b.set(fileId); view.setUint32(16, seq); view.setUint32(20, total); view.setUint16(24, name.length); view.setUint16(26, mime.length);
        b.set(name, 28); b.set(mime, 28 + name.length); b.set(data, 28 + name.length + mime.length);
        await D.wait(dc);
        if (expired(meta, D.now()) || !await D.permit(contact) || !valid()) return false;
        dc.send(packet);
      }
      if (pending.has(key(contact.pubB64, id))) timer = setTimeout(() => finish(false), 5 * D.ms.SEC);
      return await completion;
    } catch (e) { D.dbg(e, 'binary-send'); return false; }
    finally { finish?.(false); progress?.remove(); }
  }
  async function send(file) {
    const contact = D.active(); if (!contact) return false;
    const ts = D.timestamp(), snapshot = { ...contact };
    const sender = { id: D.myId(), pub: D.myPub() }, started = generation;
    const valid = () => started === generation && D.myId() === sender.id && D.myPub() === sender.pub && D.active()?.id === snapshot.id && D.active()?.pubB64 === snapshot.pubB64 && !D.active()?.blocked;
    try {
      if (snapshot.blocked || !await D.permit(snapshot) || !valid()) return false;
      if (snapshot.isGroup) return await D.group(snapshot, file, ts);
      const prepared = await D.prepare(snapshot, '', ts, 'file'), meta = prepared.meta;
      file = await D.compress(file);
      if (!valid()) throw new Error('file send cancelled');
      if (file.size > D.config.FILE_MAX) throw new Error('file too large');
      if (expired(meta, D.now())) return false;
      const label = '📎 ' + file.name;
      let fileData, delivered = false;
      if (D.peers()[snapshot.pubB64]?.dc?.readyState === 'open' && (!meta.disappearAt || meta.authenticated)) {
        delivered = await binary(snapshot, file, meta, valid);
        if (delivered) {
          fileData = JSON.stringify({ type: 'file', name: file.name, mime: file.type, data: D.base64(await file.arrayBuffer()) });
        }
      }
      if (!delivered) {
        if (file.size > D.relayMax || expired(meta, D.now())) { D.toast(D.t(meta.disappearAt ? 'expiryFileUnavailable' : 'toastFileNeedP2P'), 'error'); return false; }
        const data = D.base64(await file.arrayBuffer());
        fileData = JSON.stringify({ type: 'file', name: file.name, mime: file.type, data });
        const wire = encodeExpiry(fileData, meta, file.type.startsWith('audio/') ? 'voice' : 'file');
        const payload = await D.encrypt(wire, snapshot.pubB64);
        if (!payload || expired(meta, D.now()) || !await D.permit(snapshot) || !valid()) throw new Error('file send cancelled');
        const envelope = { to: snapshot.id, from: sender.id, fromPub: sender.pub, fromName: D.myName(), payload, ts, isFile: true, disappearAt: meta.disappearAt };
        let confirmed = false;
        try { confirmed = await D.relay(snapshot.id, envelope, snapshot.pubB64, snapshot, true, valid); }
        catch (e) { D.dbg(e, 'file-relay'); }
        if (!valid()) throw new Error('file send cancelled');
        if (!confirmed) {
          await D.save(snapshot, label, fileData, ts, { ...meta, failed: true });
          await D.failed(snapshot, wire, meta, envelope);
          D.toast(D.t('toastSendFail'), 'error');
          return false;
        }
        D.fanOut(snapshot, wire, ts, { isFile: true, disappearAt: meta.disappearAt }, { isFile: true, disappearAt: meta.disappearAt, sfFor: snapshot.id, sfPub: snapshot.pubB64, sfName: snapshot.name }, valid);
      }
      if (expired(meta, D.now()) || !valid()) return false;
      await D.save(snapshot, label, fileData, ts, { ...meta, ...(delivered ? { ack: true } : { dep: true }) });
      return true;
    } catch (e) { D.dbg(e, 'file-send'); D.toast(D.t('toastSendFail'), 'error'); return false; }
  }
  return { send, binary, chunk, manifest, prune, acknowledge, clear: () => { generation++; for (const finish of pending.values()) finish(false); for (const k of transfers.keys()) discard(k); }, size: () => transfers.size };
}
