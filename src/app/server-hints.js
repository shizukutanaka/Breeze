// Server-situation hints (2026-11-27, Socratic round on first-run
// success): surfaces that must agree with the server gate about
// what "having a server" means, and must never let a delivery failure
// stay silent.
//
// 1. The no-default-server banner. The gate treats a local room as
//    having a server; the banner originally only knew about relays,
//    so a room host and a room guest both kept seeing "No server is
//    configured" while the gate said the opposite. bannerNeeded() is
//    the single rule both surfaces now share.
//
// 2. The delivery hint. With no relay on either side and the peer not
//    connected, a sent message sits in the local outbox with a check
//    mark and no explanation (measured in the two-party first-run
//    walk, 2026-11-27). deliveryStuck() detects exactly that state —
//    queued locally, no relay of mine, no known home relay of the
//    contact, peer not connected — and the hint names the next step
//    that actually works from this state. Measured the same day: for
//    an invite-added contact, manual connection codes refuse (no
//    pinned signing key, no session yet), so the working first step
//    is in-person pairing; connection codes come once paired. The
//    hint is a statement about this device only: it never claims a
//    message was or was not delivered elsewhere.
//
// 3. The host waiting hint. Joining a room is an event on the guest's
//    device only; the host's screen shows nothing when someone joins.
//    While hosting with no chat open, hostWaiting() shows the
//    explanation and the same pairing entry instead of silence.
//
// 4. The push diagnosis. Web Push is the only thing that wakes a
//    closed app, and it needs the server to hold a VAPID key pair.
//    A self-hoster who skipped that step got silence: messages
//    arrived, nothing ever woke the device, and no surface said
//    why. pushUnavailable() names the two states this device can
//    actually prove — every own relay reports push off, or the
//    user is a room guest with no relay of their own (no push path
//    exists at all). A relay whose health could not be read (null)
//    never counts as off: an unproven state stays silent rather
//    than risk a false warning (P-13: no fail-open diagnosis).
//    Permission not granted also stays silent — a user who never
//    opted into notifications is not missing anything they asked
//    for; the settings toggle owns that state.
export function noDefaultBannerNeeded(s) {
  return !!s.flagOn && !(s.relayCount > 0) && !s.hasRoom;
}

export function deliveryStuck(s) {
  if (!s || s.isGroup || !s.hasPub || s.mockOn) return false;
  if (s.peerOpen) return false;
  if (s.relayCount > 0 || s.contactHomes > 0) return false;
  return (s.queued || 0) > 0;
}

export function hostWaiting(s) {
  if (!s || !s.flagOn || !s.hasRoom || s.roomJoined || s.chatOpen || s.mockOn) return false;
  return !(s.relayCount > 0);
}

// Returns 'relay' | 'room' | null: which provable no-push state this
// device is in (see note 4 above), or null when push may work or the
// state cannot be proven. relays entries are { push: true|false|null }
// as last reported by each relay's health; null = never read.
export function pushUnavailable(s) {
  if (!s || s.mockOn) return null;
  if (s.permission !== 'granted') return null;
  const relays = Array.isArray(s.relays) ? s.relays : null;
  if (!relays) return null;
  if (relays.length > 0) return relays.every(r => r && r.push === false) ? 'relay' : null;
  return s.roomJoined ? 'room' : null;
}

export function createServerHints(deps) {
  function updateBanner() {
    if (!deps.isNoDefault()) return;
    const banner = deps.dom('msg-server-banner'); if (!banner) return;
    if (!noDefaultBannerNeeded({ flagOn: true, relayCount: deps.relayCount(), hasRoom: deps.hasRoom() })) {
      if (banner.dataset.noDefault) { banner.classList.add('hidden'); delete banner.dataset.noDefault; banner.onclick = null; }
      return;
    }
    const setup = deps.dom('msg-setup');
    if (setup && banner.parentElement?.id === 'msg-main') setup.parentElement.insertBefore(banner, setup.nextSibling);
    banner.dataset.noDefault = '1'; banner.classList.remove('hidden'); banner.textContent = deps.t('serverNoDefault');
    banner.onclick = () => deps.onBannerClick();
  }

  function makeHint(id, onClick) {
    const bar = deps.inputBar(); if (!bar || !bar.parentElement) return null;
    const el = document.createElement('div');
    el.id = id; el.className = 'delivery-hint hidden'; el.setAttribute('role', 'note');
    const text = document.createElement('span');
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn btn-o btn-sm';
    btn.addEventListener('click', onClick);
    el.append(text, btn);
    bar.parentElement.insertBefore(el, bar);
    return { el, text, btn };
  }

  let hint = null;
  function ensureHint() {
    if (hint) return hint;
    hint = makeHint('msg-delivery-hint', () => {
      const c = deps.getActiveContact(); if (!c) return;
      if (c.sigPub || c.offlinePairing?.state === 'paired') deps.openRendezvous(c);
      else deps.openPairing();
    });
    return hint;
  }

  let hostHint = null;
  function ensureHostHint() {
    if (hostHint) return hostHint;
    hostHint = makeHint('msg-host-hint', () => deps.openPairing());
    return hostHint;
  }

  function updateHostHint() {
    const waiting = hostWaiting({
      flagOn: deps.isNoDefault(), hasRoom: deps.hasRoom(), roomJoined: deps.roomJoined(),
      chatOpen: !!deps.getActiveContact(), mockOn: deps.isMock(), relayCount: deps.relayCount(),
    });
    if (!waiting) { if (hostHint) hostHint.el.classList.add('hidden'); return; }
    if (!ensureHostHint()) return;
    hostHint.text.textContent = deps.t('hostWaitText');
    hostHint.btn.textContent = deps.t('hostWaitAction');
    hostHint.el.classList.remove('hidden');
  }

  let pushHint = null;
  let pushKind = null;
  function ensurePushHint() {
    if (pushHint) return pushHint;
    pushHint = makeHint('msg-push-hint', () => {
      if (pushKind === 'room') deps.openServerSettings();
      else deps.openPushGuide();
    });
    return pushHint;
  }

  function updatePushHint() {
    const kind = typeof deps.pushState === 'function' ? pushUnavailable(deps.pushState()) : null;
    if (!kind) { pushKind = null; if (pushHint) pushHint.el.classList.add('hidden'); return; }
    if (!ensurePushHint()) return;
    pushKind = kind;
    pushHint.text.textContent = deps.t(kind === 'room' ? 'pushOffRoomText' : 'pushOffText');
    pushHint.btn.textContent = deps.t(kind === 'room' ? 'pushOffRoomBtn' : 'pushGuideBtn');
    pushHint.el.classList.remove('hidden');
  }

  function updateDeliveryHint() {
    updateHostHint();
    updatePushHint();
    const c = deps.getActiveContact();
    const queue = c?.pubB64 ? deps.queuedFor(c.pubB64) : [];
    const pending = Array.isArray(queue) ? queue.filter(item => !item.failed && !item.handoff) : [];
    const queued = typeof queue === 'number' ? queue : pending.length;
    // An invite adds the host, but cannot establish a direct connection.
    // Offer pairing before a guest has to send a message into an empty outbox.
    const guest = deps.isNoDefault() && deps.roomJoined() && !c?.sigPub;
    const stuck = deliveryStuck({
      isGroup: !!c?.isGroup, hasPub: !!c?.pubB64, mockOn: deps.isMock(),
      peerOpen: c?.pubB64 ? deps.peerOpen(c.pubB64) : false,
      relayCount: deps.relayCount(), contactHomes: c ? deps.contactHomes(c) : 0,
      queued,
    });
    const needsPairing = guest && c?.pubB64 && !c.isGroup && !deps.isMock() &&
      !deps.peerOpen(c.pubB64) && !deps.relayCount() && !deps.contactHomes(c);
    if (!stuck && !needsPairing) { if (hint) hint.el.classList.add('hidden'); return; }
    if (!ensureHint()) return;
    const paired = !!(c.sigPub || c.offlinePairing?.state === 'paired');
    const accepted = pending.filter(item => item.meshOffers?.some(o => o.held)).length;
    const key = accepted ? 'deliveryHintAccepted' : 'deliveryHintText';
    hint.text.textContent = stuck ? deps.t(key, String(queued), c.name || '', String(accepted)) : deps.t('gateJoinedRoomLabel', c.name || '');
    hint.btn.textContent = deps.t(paired ? 'deliveryHintConnect' : 'deliveryHintAction');
    hint.el.classList.remove('hidden');
  }

  return { updateBanner, updateDeliveryHint, updatePushHint };
}
