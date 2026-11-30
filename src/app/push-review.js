export const pushManageText = b => 'BreezePushManage/v1:' + JSON.stringify([b.accountId, b.reader, b.action, b.target || '', b.id || '', b.ts, b.nonce]);
export const pushAssociationText = (b, sub, userId, ts) => 'BreezePushAssociation/v1:' + JSON.stringify([userId, ts, sub.endpoint, sub.keys?.p256dh || '', sub.keys?.auth || '', b.sig, b.deviceSig]);

export function createPushReview(D) {
  async function request(action, target = '', id = '') {
    const account = await D.get('identity', 'account'), link = await D.get('identity', 'verify:device-link');
    const b = { accountId: action === 'revoke-device' ? (account?.root || D.me()).slice(0, 12) : D.myId(), reader: D.myId(), action, target, id, ts: Date.now(), nonce: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('') };
    b.sig = await D.sign(pushManageText(b));
    if (link?.binding?.deviceSig) b.binding = link.binding;
    const response = await D.post('/push/manage', b);
    if (response?.status === 404 && action === 'revoke-device') return { unsupported: true };
    if (!response?.ok) throw new Error('Push management unavailable');
    return response.json();
  }
  async function pushAssociation(sub, ts) {
    const link = await D.get('identity', 'verify:device-link'), b = link?.binding;
    if (!b?.deviceSig || !Number.isSafeInteger(ts)) return {};
    return { binding: b, associationSig: await D.sign(pushAssociationText(b, sub, D.myId(), ts)) };
  }
  async function render(modal, previous) {
    const section = document.createElement('section'); section.className = 'push-review'; section.dataset.pushReview = '';
    const title = document.createElement('b'); title.textContent = D.t('pushReview'); section.appendChild(title);
    if (previous) previous.replaceWith(section); else modal.appendChild(section);
    try {
      const data = await request('list');
      if (!data.subscriptions.length) { const empty = document.createElement('p'); empty.textContent = D.t('pushEmpty'); section.appendChild(empty); }
      for (const sub of data.subscriptions) {
        const row = document.createElement('div'); row.className = 'i-tiny-meta'; row.dataset.pushSubscription = sub.id;
        const label = document.createElement('p'); label.textContent = D.t('pushLabel', sub.label); row.appendChild(label);
        const times = document.createElement('p'); times.textContent = D.t('pushTimes', sub.createdAt ? new Date(sub.createdAt).toLocaleString() : '—', sub.lastSeenAt ? new Date(sub.lastSeenAt).toLocaleString() : '—'); row.appendChild(times);
        if (sub.revoked) { const revoked = document.createElement('p'); revoked.textContent = D.t('pushRevoked'); row.appendChild(revoked); }
        else {
          const revoke = document.createElement('button'); revoke.className = 'btn btn-o btn-sm'; revoke.textContent = D.t('pushRevoke');
          revoke.onclick = async () => {
            if (!await D.confirm(D.t('pushConfirm'), { danger: true, defaultCancel: true })) return;
            revoke.disabled = true;
            try { await request('revoke', sub.target, sub.id); await render(modal, section); }
            catch (e) { D.dbg(e, 'push-revoke'); revoke.disabled = false; D.toast(D.t('daUnavailable'), 'error'); }
          };
          row.appendChild(revoke);
        }
        section.appendChild(row);
      }
    } catch (e) { D.dbg(e, 'push-review'); const note = document.createElement('p'); note.textContent = D.t('daUnavailable'); section.appendChild(note); }
  }
  return { render, pushAssociation, revokePushDevice: pub => request('revoke-device', pub.slice(0, 12)) };
}
