// Recovery envelope application connector: issuance binds the presented
// phrase+passphrase to the current identity before splitting, and restoration
// composes text decoding + the core commitment + phrase presentation. These
// tests pin the required round trip and every fail-closed path across that
// boundary — no path may return a wrong phrase.
import { describe, it, expect } from 'vitest';
import {
  createRecoveryEnvelope,
  issueRecoveryEnvelope,
  restoreRecoveryEnvelope,
  RecoveryEnvelopeError,
} from '../src/app/recovery-envelope.js';
import {
  entropyToPhrase,
  deriveIdentityMaterial,
} from '../src/crypto/seed.js';
import {
  decodeFragmentText,
  encodeFragmentText,
} from '../src/crypto/recovery-share-text.js';

const ENTROPY = Uint8Array.from({ length: 32 }, (_, i) => i);
const OTHER_ENTROPY = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
const COEFF_1 = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const PASSPHRASE = 'correct horse battery staple';

function combinations(items, k) {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [first, ...rest] = items;
  return [
    ...combinations(rest, k - 1).map((tail) => [first, ...tail]),
    ...combinations(rest, k),
  ];
}

async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  throw new Error('expected the operation to reject');
}

async function sourceFor(entropy, passphrase = PASSPHRASE) {
  const material = await deriveIdentityMaterial(entropy, passphrase);
  return {
    phrase: await entropyToPhrase(entropy),
    passphrase,
    // IDB stores the public key as a plain array; requiring the exact shape
    // the future screen can actually supply is part of the connector contract.
    identityPub: Array.from(material.identityPubRaw),
  };
}

async function issueFor(entropy = ENTROPY, passphrase = PASSPHRASE) {
  return issueRecoveryEnvelope(await sourceFor(entropy, passphrase), {
    randomBytes: () => COEFF_1,
  });
}

// Deliberately reseal a corrupted fragment, as in the core/text tests. This
// is the checksum-bypassing forgery case: only the core recovery commitment is
// allowed to stop it, and the connector must propagate that typed failure.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC32_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}
function resealFragment(fragment) {
  const out = fragment.slice();
  const value = crc32(concat([
    new TextEncoder().encode('breeze-recovery-share-v1:fragment'),
    out.slice(0, 4),
    out.slice(4, 36),
    out.slice(40, 72),
  ]));
  out.set([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff], 36);
  return out;
}

describe('recovery-envelope — factory and issue shape', () => {
  it('exposes one stateless connector facade', () => {
    const api = createRecoveryEnvelope();
    expect(typeof api.issueRecoveryEnvelope).toBe('function');
    expect(typeof api.restoreRecoveryEnvelope).toBe('function');
    expect(Object.keys(api).sort()).toEqual(['issueRecoveryEnvelope', 'restoreRecoveryEnvelope']);
  });

  it('returns only the parameter summary and handoff fragment texts, never entropy or phrase fields', async () => {
    const issued = await issueFor();
    expect(Object.keys(issued).sort()).toEqual(['fragments', 'k', 'n']);
    expect(issued.k).toBe(2);
    expect(issued.n).toBe(3);
    expect(issued.fragments).toHaveLength(3);
    for (const fragmentText of issued.fragments) {
      expect(typeof fragmentText).toBe('string');
      expect(fragmentText).toBe(fragmentText.toUpperCase());
    }
    expect(JSON.stringify(issued)).not.toContain('entropy');
    expect(JSON.stringify(issued)).not.toContain('phrase');
  });
});

describe('recovery-envelope — issue/text/restore round trip', () => {
  it('every 2-of-3 text fragment pair restores the original phrase exactly', async () => {
    const source = await sourceFor(ENTROPY);
    const issued = await issueRecoveryEnvelope(source, { randomBytes: () => COEFF_1 });
    for (const pair of combinations(issued.fragments, 2)) {
      expect(await restoreRecoveryEnvelope(pair)).toBe(source.phrase);
    }
    expect(await restoreRecoveryEnvelope(issued.fragments)).toBe(source.phrase);
  });

  it('accepts presentation whitespace/case noise because the text layer owns transcription tolerance', async () => {
    const source = await sourceFor(ENTROPY);
    const issued = await issueRecoveryEnvelope(source, { randomBytes: () => COEFF_1 });
    const messy = issued.fragments.slice(0, 2).map((fragmentText) => ` ${fragmentText.replaceAll('-', '').toLowerCase()}\n`);
    expect(await restoreRecoveryEnvelope(messy)).toBe(source.phrase);
  });
});

describe('recovery-envelope — current-account binding at issuance', () => {
  it('a wrong passphrase does not reproduce the current identity and issuance fails closed', async () => {
    const source = await sourceFor(ENTROPY, PASSPHRASE);
    source.passphrase = 'wrong passphrase';
    const error = await rejection(issueRecoveryEnvelope(source, { randomBytes: () => COEFF_1 }));
    expect(error).toBeInstanceOf(RecoveryEnvelopeError);
    expect(error).toMatchObject({ name: 'RecoveryEnvelopeError', code: 'IDENTITY_MISMATCH' });
  });

  it('a well-formed phrase for a different seed is not enough to issue for this account', async () => {
    const source = await sourceFor(ENTROPY, PASSPHRASE);
    source.phrase = await entropyToPhrase(OTHER_ENTROPY);
    const error = await rejection(issueRecoveryEnvelope(source, { randomBytes: () => COEFF_1 }));
    expect(error).toMatchObject({ name: 'RecoveryEnvelopeError', code: 'IDENTITY_MISMATCH' });
  });

  it('a malformed/checksum-bad phrase is rejected before key derivation or splitting', async () => {
    const source = await sourceFor(ENTROPY, PASSPHRASE);
    source.phrase = Array(24).fill('abandon').join(' ');
    const error = await rejection(issueRecoveryEnvelope(source, { randomBytes: () => COEFF_1 }));
    expect(error).toMatchObject({ name: 'RecoveryEnvelopeError', code: 'PHRASE_INVALID' });
  });

  it('malformed connector input is named without consulting the crypto layers', async () => {
    for (const [source, code] of [
      [null, 'SOURCE_TYPE'],
      ['not-a-source', 'SOURCE_TYPE'],
      [{ phrase: 42, identityPub: new Uint8Array(32) }, 'PHRASE_TYPE'],
      [{ phrase: 'x', passphrase: 42, identityPub: new Uint8Array(32) }, 'PASSPHRASE_TYPE'],
      [{ phrase: 'x', identityPub: 'not-bytes' }, 'IDENTITY_PUB_TYPE'],
      [{ phrase: 'x', identityPub: new Uint8Array(31) }, 'IDENTITY_PUB_LENGTH'],
    ]) {
      const error = await rejection(issueRecoveryEnvelope(source));
      expect(error).toMatchObject({ name: 'RecoveryEnvelopeError', code });
    }
  });
});

describe('recovery-envelope — restoration failures carry the underlying typed reason', () => {
  it('k−1 fragments fail with the core INSUFFICIENT_FRAGMENTS reason', async () => {
    const issued = await issueFor();
    const error = await rejection(restoreRecoveryEnvelope([issued.fragments[0]]));
    expect(error).toMatchObject({ name: 'RecoveryShareError', code: 'INSUFFICIENT_FRAGMENTS' });
    expect(error.message).toContain('need at least 2 unique fragments, got 1');
  });

  it('a transcription error fails at the text checksum before reconstruction', async () => {
    const issued = await issueFor();
    const compact = issued.fragments[0].replaceAll('-', '');
    const damaged = `${compact[0] === '0' ? '1' : '0'}${compact.slice(1)}`;
    const error = await rejection(restoreRecoveryEnvelope([damaged, issued.fragments[1]]));
    expect(error).toMatchObject({ name: 'RecoveryShareTextError', code: 'TEXT_CHECKSUM' });
  });

  it('fragments mixed from two independently issued envelopes fail as different recovery sets', async () => {
    const first = await issueFor(ENTROPY);
    const second = await issueFor(OTHER_ENTROPY);
    const error = await rejection(restoreRecoveryEnvelope([first.fragments[0], second.fragments[1]]));
    expect(error).toMatchObject({ name: 'RecoveryShareError', code: 'FRAGMENT_COMMITMENT_MISMATCH' });
    expect(error.message).toContain('different recovery set');
  });

  it('a deliberately resealed tampered fragment fails closed on the recovery commitment', async () => {
    const issued = await issueFor();
    const forgedBytes = decodeFragmentText(issued.fragments[0]);
    forgedBytes[10] ^= 0x01;
    const forgedText = encodeFragmentText(resealFragment(forgedBytes));
    const error = await rejection(restoreRecoveryEnvelope([forgedText, issued.fragments[1]]));
    expect(error).toMatchObject({ name: 'RecoveryShareError', code: 'RECOVERY_COMMITMENT_MISMATCH' });
    expect(error.message).toContain('refusing to return a wrong secret');
  });

  it('non-array restoration input is a connector error; malformed members stay text-layer errors', async () => {
    const nonArray = await rejection(restoreRecoveryEnvelope('not-an-array'));
    expect(nonArray).toMatchObject({ name: 'RecoveryEnvelopeError', code: 'FRAGMENT_TEXTS_TYPE' });

    const member = await rejection(restoreRecoveryEnvelope([null]));
    expect(member).toMatchObject({ name: 'RecoveryShareTextError', code: 'TEXT_TYPE' });
  });
});
