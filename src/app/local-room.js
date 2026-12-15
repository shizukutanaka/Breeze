// Local room (on-the-spot server, 2026-11-27 design): this device
// itself acts as the server for people nearby, using the existing
// in-person paths (invite, offline pairing, rendezvous). The room
// record lives in settings; the gate treats an active room as having
// a server. The honest limit (the host must stay here and awake) is
// stated in the gate copy. The join side: a 1-to-1 invite landing
// (?add=) is a door into the inviter's room — joining records the
// room under the inviter's name, never as the user's own server, and
// satisfies the gate, so an invited first run needs no server of
// their own. Group join tokens (?join=) are not covered: a group
// lives on a relay, so joining one honestly requires reaching it.
export function inviteParam(P, k) { return P && typeof P.get === 'function' ? P.get(k) : null; }

export function inviteHostName(P) {
  const addKey = inviteParam(P, 'add');
  if (!addKey) return null;
  const cleanName = (inviteParam(P, 'name') || '').trim();
  return cleanName || (addKey.startsWith('@') ? addKey : null);
}

export function createLocalRoomActions(deps) {
  let previewRoom;
  function roomRecord(invited) {
    const room = { startedAt: Date.now() };
    if (invited) Object.assign(room, { joined: true, hostName: inviteHostName(deps.P) || '' });
    return room;
  }
  async function saveRoom(room) {
    const settings = deps.getSettings();
    const previous = settings.localRoom;
    if (room) settings.localRoom = room;
    else delete settings.localRoom;
    try {
      if (await deps.saveSettings() === false) throw new Error('Room settings write failed');
    } catch (error) {
      if (previous) settings.localRoom = previous;
      else delete settings.localRoom;
      deps.updateGate();
      throw error;
    }
    deps.updateGate();
  }
  async function start({ quiet = false } = {}) {
    if (deps.getSettings().localRoom) { deps.updateGate(); return; }
    await saveRoom(roomRecord(false));
    if (quiet) return;
    deps.showToast(deps.t('gateLocalStarted'), 'success');
    if (deps.getMyId()) { try { await deps.shareInvite(); } catch (e) { deps.dbg(e, 'local-room-invite'); } }
  }
  async function stop() {
    if (!deps.getSettings().localRoom) return;
    await saveRoom(null);
    deps.showToast(deps.t('gateLocalStopped'), 'success');
  }
  async function join({ quiet = false } = {}) {
    if (deps.getSettings().localRoom) { deps.updateGate(); return; }
    await saveRoom(roomRecord(true));
    if (!quiet) deps.showToast(deps.t('gateJoinedStarted'), 'success');
  }

  // File restore requires a completely empty database. Only commit a
  // previewed room when the user chooses to create a new identity.
  async function finishSetup() {
    if (!previewRoom || deps.getSettings().localRoom !== previewRoom) return;
    previewRoom = null;
    if (!await deps.saveSettings()) deps.showToast(deps.t('crashTitle'), 'error');
  }

  async function enterSetup(setup, { customize, invited }) {
    if (setup.inert || setup.classList.contains('hidden') || deps.getMyId()) return;
    if (customize) {
      previewRoom = roomRecord(invited);
      deps.getSettings().localRoom = previewRoom;
      deps.updateGate();
      return;
    }
    setup.inert = true;
    try {
      if (invited) await join({ quiet: true });
      else await start({ quiet: true });
      if (deps.signal.aborted || deps.getMyId()) return;
      await deps.createIdentity();
      if (invited && !deps.signal.aborted && deps.getMyId()) deps.warnNoPush();
    } catch (e) {
      deps.dbg(e, 'local-room-setup');
      deps.showToast(deps.t('crashTitle'), 'error');
    } finally {
      setup.inert = false;
    }
  }
  return { start, stop, join, enterSetup, finishSetup };
}
