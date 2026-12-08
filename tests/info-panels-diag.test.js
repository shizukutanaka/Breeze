import { describe, it, expect, vi } from 'vitest';
import { createInfoPanels } from '../src/app/info-panels.js';

async function renderSecurity(storage = {}) {
  const keys = ['window', 'document', 'location', 'localStorage'];
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const box = { appendChild: vi.fn(), scrollTop: 0, scrollHeight: 100 };
  const d = { addEventListener: vi.fn() };
  let rendered = '';
  Object.assign(globalThis, {
    window: { isSecureContext: true },
    document: { querySelector: () => null },
    location: { protocol: 'https:', origin: 'https://example.test' },
    localStorage: { getItem: key => (Object.hasOwn(storage, key) ? storage[key] : null) },
  });
  try {
    await createInfoPanels({
      dbGet: async () => null,
      getSession: async () => null,
      hasRTCCertificate: () => false,
      t: k => k,
      esc: s => s,
      safeSetHTML: (_, html) => { rendered = html; },
      cmdPanel: () => [box, d],
      cryptoStack: () => ({}),
      activeContact: () => null,
      atRestIsWrapped: () => false,
      p2pStats: () => null,
      turnCredential: () => null,
      signingPubB64: () => '',
      hasX25519: () => true,
      hasEd25519: () => true,
      hasPQ: () => false,
      replayCacheSize: () => 0,
      config: () => ({ REPLAY_CACHE_SIZE: 100, MSG_PAD_BOUNDARY: 256, DC_BUFFER_LOW: 65536, CHUNK_SIZE: 16384 }),
      settings: () => ({ relayOnly: false }),
      relayPinGate: () => ({ blocked: false }),
      relayPinFp: () => '',
    }).showSecurity();
    return rendered;
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

describe('/security localStorage fallback normalization', () => {
  it.each([
    ['JSON null', 'null'],
    ['a top-level string', JSON.stringify('corrupt')],
    ['a top-level array', '[]'],
  ])('treats brz-diag %s as an empty counter object without throwing', async (_label, value) => {
    const rendered = await renderSecurity({ 'brz-diag': value });
    expect(rendered).toContain('secDiagPersist: 0 / 0');
    expect(rendered).toContain('secDiagMsgStore: 0 / 0 / 0');
    expect(rendered).toContain('secDiagLifecycle: 0');
    expect(rendered).toContain('secDiagSealed: 0');
  });

  it('normalizes string and negative brz-diag counter values to zero', async () => {
    const rendered = await renderSecurity({
      'brz-diag': JSON.stringify({
        deadLetterStoreFail: 'many',
        retryRestoreFail: -4,
        msgkeyInitFail: '2',
        msgPlaintextSave: -1,
        msgOpenFail: 'often',
        dataLifecycleBridgeMissing: 'yes',
        sealedRecovered: -8,
      }),
    });
    expect(rendered).toContain('secDiagPersist: 0 / 0');
    expect(rendered).toContain('secDiagMsgStore: 0 / 0 / 0');
    expect(rendered).toContain('secDiagLifecycle: 0');
    expect(rendered).toContain('secDiagSealed: 0');
  });

  it('preserves normal brz-diag counts and floors positive fractional counts', async () => {
    const normal = await renderSecurity({
      'brz-diag': JSON.stringify({
        deadLetterStoreFail: 2,
        retryRestoreFail: 3,
        msgkeyInitFail: 4,
        msgPlaintextSave: 5,
        msgOpenFail: 6,
        dataLifecycleBridgeMissing: 7,
        sealedRecovered: 8,
      }),
    });
    expect(normal).toContain('secDiagPersist: 2 / 3');
    expect(normal).toContain('secDiagMsgStore: 4 / 5 / 6');
    expect(normal).toContain('secDiagLifecycle: 7');
    expect(normal).toContain('secDiagSealed: 8');

    const fractional = await renderSecurity({ 'brz-diag': JSON.stringify({ deadLetterStoreFail: 2.9, retryRestoreFail: 1.1 }) });
    expect(fractional).toContain('secDiagPersist: 2 / 1');
  });

  it.each([
    ['JSON null', 'null'],
    ['a top-level string', JSON.stringify('corrupt')],
    ['malformed counters', JSON.stringify({ directAck: 'lots', directNoAck: -3 })],
  ])('normalizes brz-p2p-direct %s to an empty delivery sample', async (_label, value) => {
    const rendered = await renderSecurity({ 'brz-p2p-direct': value });
    expect(rendered).toContain('secLblDirectRate: secDirectNoData');
  });

  it('preserves normal brz-p2p-direct counts and floors positive fractional counts', async () => {
    const normal = await renderSecurity({ 'brz-p2p-direct': JSON.stringify({ directAck: 3, directNoAck: 1 }) });
    expect(normal).toContain('secLblDirectRate: 75% (3/4)');

    const fractional = await renderSecurity({ 'brz-p2p-direct': JSON.stringify({ directAck: 2.9, directNoAck: 1.1 }) });
    expect(fractional).toContain('secLblDirectRate: 67% (2/3)');
  });
});
