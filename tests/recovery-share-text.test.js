// Recovery envelope text presentation: Crockford Base32 for the 72-byte
// recovery-share v1 fragment. These tests pin the canonical spelling, every
// fragment-position round trip, strict malformed-input rejection, tolerance
// only for presentation accidents, and the two-layer failure doctrine:
// transcription errors die here; a deliberately resealed wrong fragment may
// pass as bytes but still dies on the core recovery commitment.
import { describe, it, expect } from 'vitest';
import {
  encodeFragmentText,
  decodeFragmentText,
  createRecoveryShareText,
  RecoveryShareTextError,
  RECOVERY_SHARE_TEXT_ALPHABET,
  RECOVERY_SHARE_TEXT_CHECK_ALPHABET,
  RECOVERY_SHARE_TEXT_DATA_SYMBOLS,
  RECOVERY_SHARE_TEXT_SYMBOLS,
} from '../src/crypto/recovery-share-text.js';
import {
  splitSecret,
  inspectFragment,
  recoverSecret,
} from '../src/crypto/recovery-share.js';

const ENTROPY = Uint8Array.from({ length: 32 }, (_, i) => i);
const COEFF_1 = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);

// Fragment 1 of the fixed k=2/n=3 vector already pinned in
// recovery-share.test.js. The text below was derived independently with the
// standard RFC-style MSB-first Base32 bit packing translated into the
// Crockford alphabet, then the standard modulo-37 check symbol.
const FRAGMENT_1_HEX = '01020301a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a196bb14696a2c80be424cdf957eb4eec15fe1e36df5aa7a31e7a4294031c268a0bfab66';
const FRAGMENT_1 = Uint8Array.from(FRAGMENT_1_HEX.match(/../g).map((h) => parseInt(h, 16)));
const FRAGMENT_1_TEXT = '041060D0-M2GA1850-M2GA1850-M2GA1850-M2GA1850-M2GA1850-M2GA1850-M2GSDERM-D5N2S05Y-896DZ5BY-PKQC2QZ1-WDPZBAKT-67KT8AA0-6716H85Z-NDK0M';
const COMPACT_1 = FRAGMENT_1_TEXT.replaceAll('-', '');

// Test-local implementation of Crockford's public checksum rule. Keeping it
// independent of the module lets forged-but-checksum-valid cases prove which
// layer is responsible for rejection.
function checksumFor(dataSymbols) {
  let value = 0;
  for (const symbol of dataSymbols) {
    value = (value * 32 + RECOVERY_SHARE_TEXT_ALPHABET.indexOf(symbol)) % 37;
  }
  return RECOVERY_SHARE_TEXT_CHECK_ALPHABET[value];
}

function withFreshChecksum(dataSymbols) {
  return dataSymbols + checksumFor(dataSymbols);
}

function expectTextReject(fn, code, messagePart = null) {
  let error = null;
  try { fn(); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(RecoveryShareTextError);
  expect(error).toMatchObject({ name: 'RecoveryShareTextError', code });
  if (messagePart) expect(error.message).toContain(messagePart);
}

async function expectCoreReject(promise, code, messagePart = null) {
  await expect(promise).rejects.toMatchObject({ code, name: 'RecoveryShareError' });
  if (messagePart) await expect(promise).rejects.toThrow(messagePart);
}

// CRC resealing helper duplicated from the core tests. It is the deliberate
// checksum-bypass case needed to reach the core's commitment layer at all.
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

describe('recovery-share-text — known-answer text vector', () => {
  it('fixed v1 fragment bytes produce the exact canonical Crockford text', () => {
    expect(FRAGMENT_1).toHaveLength(72);
    expect(encodeFragmentText(FRAGMENT_1)).toBe(FRAGMENT_1_TEXT);
    expect(encodeFragmentText(Array.from(FRAGMENT_1))).toBe(FRAGMENT_1_TEXT);
  });

  it('canonical shape is 116 data symbols + 1 check, grouped 8-by-8', () => {
    expect(RECOVERY_SHARE_TEXT_DATA_SYMBOLS).toBe(116);
    expect(RECOVERY_SHARE_TEXT_SYMBOLS).toBe(117);
    expect(COMPACT_1).toHaveLength(117);
    const groups = FRAGMENT_1_TEXT.split('-');
    expect(groups).toHaveLength(15);
    expect(groups.slice(0, 14).every((group) => group.length === 8)).toBe(true);
    expect(groups[14]).toHaveLength(5);
    expect(FRAGMENT_1_TEXT).toBe(FRAGMENT_1_TEXT.toUpperCase());
  });

  it('decodes the fixed canonical text back to the same 72 bytes', () => {
    expect(decodeFragmentText(FRAGMENT_1_TEXT)).toEqual(FRAGMENT_1);
  });

  it('uses the standard Crockford extended check-symbol table', () => {
    expect(RECOVERY_SHARE_TEXT_ALPHABET).toBe('0123456789ABCDEFGHJKMNPQRSTVWXYZ');
    expect(RECOVERY_SHARE_TEXT_CHECK_ALPHABET).toBe('0123456789ABCDEFGHJKMNPQRSTVWXYZ*~$=U');
  });

  it('accepts a non-alphanumeric check symbol when modulo 37 requires one', () => {
    const fragment = new Uint8Array(72);
    fragment[71] = 2;
    const compact = encodeFragmentText(fragment).replaceAll('-', '');
    // Independent vector tail: ten zero-padded low-end data symbols end in
    // `10`, and the numeric value is congruent to 32 mod 37 -> `*`.
    expect(compact.endsWith('0000000010*')).toBe(true);
    expect(checksumFor(compact.slice(0, -1))).toBe('*');
    expect(decodeFragmentText(compact)).toEqual(fragment);
  });
});

describe('recovery-share-text — facade and round trips', () => {
  it('exposes only text conversion plus format constants, never splitting or recovery', () => {
    const api = createRecoveryShareText();
    expect(api.encodeFragmentText).toBe(encodeFragmentText);
    expect(api.decodeFragmentText).toBe(decodeFragmentText);
    expect(api.splitSecret).toBeUndefined();
    expect(api.recoverSecret).toBeUndefined();
  });

  it('round-trips every fragment position of the default 2-of-3 split', async () => {
    const fragments = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    expect(fragments).toHaveLength(3);
    for (let index = 0; index < fragments.length; index++) {
      const text = encodeFragmentText(fragments[index]);
      const decoded = decodeFragmentText(text);
      expect(decoded).toEqual(fragments[index]);
      expect((await inspectFragment(decoded)).index).toBe(index + 1);
      expect(encodeFragmentText(decoded)).toBe(text);
    }
  });
});

describe('recovery-share-text — tolerated presentation variation', () => {
  it('accepts lowercase input without separators', () => {
    expect(decodeFragmentText(COMPACT_1.toLowerCase())).toEqual(FRAGMENT_1);
  });

  it('accepts whitespace and incidental ASCII hyphens as presentation-only noise', () => {
    const lower = COMPACT_1.toLowerCase();
    const messy = `  ${lower.slice(0, 23)}\n\t${lower.slice(23, 81)} -- ${lower.slice(81)}  `;
    expect(decodeFragmentText(messy)).toEqual(FRAGMENT_1);
  });
});

describe('recovery-share-text — strict rejection with reasons', () => {
  it('rejects a wrong-symbol transcription at the text checksum', () => {
    const damaged = `1${COMPACT_1.slice(1)}`;
    expectTextReject(() => decodeFragmentText(damaged), 'TEXT_CHECKSUM', 'check symbol');
  });

  it('rejects a transposition of adjacent data symbols at the text checksum', () => {
    const chars = COMPACT_1.split('');
    [chars[1], chars[2]] = [chars[2], chars[1]];
    expect(chars.slice(0, 3).join('')).toBe('014');
    expectTextReject(() => decodeFragmentText(chars.join('')), 'TEXT_CHECKSUM');
  });

  it('rejects I/L/O/U in data instead of applying lookalike remapping', () => {
    for (const bad of ['I', 'L', 'O', 'U']) {
      const chars = COMPACT_1.split('');
      chars[5] = bad;
      expectTextReject(() => decodeFragmentText(chars.join('')), 'TEXT_CHARSET', 'outside the Crockford Base32 alphabet');
    }
  });

  it('rejects a symbol outside the extended check-symbol table in check position', () => {
    expectTextReject(() => decodeFragmentText(`${COMPACT_1.slice(0, -1)}@`), 'TEXT_CHECK_CHARSET', 'check symbol');
  });

  it('rejects missing or extra symbols rather than truncating or padding silently', () => {
    expectTextReject(() => decodeFragmentText(COMPACT_1.slice(0, -1)), 'TEXT_LENGTH', '116 symbols');
    expectTextReject(() => decodeFragmentText(`${COMPACT_1}0`), 'TEXT_LENGTH', '118 symbols');
  });

  it('rejects non-zero padding bits even when the mod-37 check is recomputed correctly', () => {
    const chars = COMPACT_1.split('');
    expect(chars[RECOVERY_SHARE_TEXT_DATA_SYMBOLS - 1]).toBe('0');
    chars[RECOVERY_SHARE_TEXT_DATA_SYMBOLS - 1] = '1';
    const data = chars.slice(0, RECOVERY_SHARE_TEXT_DATA_SYMBOLS).join('');
    expectTextReject(() => decodeFragmentText(withFreshChecksum(data)), 'TEXT_PADDING', 'non-zero padding');
  });

  it('rejects empty and whitespace-only input distinctly', () => {
    expectTextReject(() => decodeFragmentText(''), 'TEXT_EMPTY', 'empty');
    expectTextReject(() => decodeFragmentText(' \n\t- '), 'TEXT_EMPTY', 'empty');
  });

  it('rejects non-string input explicitly', () => {
    for (const bad of [null, undefined, 42, {}, FRAGMENT_1]) {
      expectTextReject(() => decodeFragmentText(bad), 'TEXT_TYPE', 'must be a string');
    }
  });

  it('rejects malformed byte input to the encoder explicitly', () => {
    expectTextReject(() => encodeFragmentText(FRAGMENT_1.slice(0, 71)), 'FRAGMENT_LENGTH', '71 bytes');
    expectTextReject(() => encodeFragmentText('not-bytes'), 'FRAGMENT_TYPE', 'Uint8Array');
    expectTextReject(() => encodeFragmentText([0, 300]), 'FRAGMENT_TYPE', 'byte integers');
  });
});

describe('recovery-share-text — two-layer failure doctrine', () => {
  it('layer one: an ordinary text transcription error is rejected before producing bytes', () => {
    const damaged = `1${COMPACT_1.slice(1)}`;
    expectTextReject(() => decodeFragmentText(damaged), 'TEXT_CHECKSUM');
  });

  it('layer two: even checksum-valid text of a resealed wrong fragment dies on core recovery commitment', async () => {
    const fragments = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    const forged = fragments[0].slice();
    forged[10] ^= 0x01;
    const resealed = resealFragment(forged);

    const text = encodeFragmentText(resealed);
    const decoded = decodeFragmentText(text);
    expect(decoded).toEqual(resealed);
    await expect(inspectFragment(decoded)).resolves.toMatchObject({ index: 1 });
    await expectCoreReject(
      recoverSecret([decoded, fragments[1]]),
      'RECOVERY_COMMITMENT_MISMATCH',
      'refusing to return a wrong secret',
    );
  });
});
