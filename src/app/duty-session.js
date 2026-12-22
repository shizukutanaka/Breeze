// ============================================================================
// DUTY SESSION — emergency power-saving stage 3a send invocation layer.
//
// This is intentionally only the thin boundary between the pure policy output
// and the stage-2b mailbox-wire primitive. It owns no timer, scheduler,
// change detector, settings reader, storage, DOM, or group policy. The caller
// passes decisions produced by planDutyAdvertisementSends(); for each decision
// marked send:true this layer awaits the injected wire primitive as
// wire.send(contact, advertisement). A per-recipient failure is contained and
// never prevents later recipients from being attempted.
// ============================================================================

function valueOf(input) {
  return typeof input === 'function' ? input() : input;
}

export function createDutySession(deps = {}) {
  const dbg = typeof deps.dbg === 'function' ? deps.dbg : () => {};

  function wire() {
    try { return valueOf(deps.wire) || null; } catch { return null; }
  }

  async function send(decisions) {
    if (!Array.isArray(decisions)) return [];
    const results = [];
    for (const decision of decisions) {
      if (!decision || decision.send !== true || !decision.contact || !decision.advertisement) continue;
      const result = {
        contact: decision.contact,
        advertisement: decision.advertisement,
        ok: false,
      };
      try {
        const target = wire();
        if (typeof target?.send === 'function') {
          result.ok = await target.send(decision.contact, decision.advertisement) === true;
        }
      } catch (e) {
        dbg(e, 'duty-session-send');
      }
      results.push(result);
    }
    return results;
  }

  return Object.freeze({ send });
}
