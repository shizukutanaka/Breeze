// Recovery envelope core (design brief 2026-12-22): Shamir k-of-n sharing
// of the seed's 32-byte entropy. These tests pin the byte format, every
// k-subset round trip, strict input rejection, corruption detection, and the
// reconstruction commitment. They also pin the important boundary that the
// BIP39 checksum is a phrase-transcription check, not a reconstruction
// authenticator for arbitrary entropy bytes.
import { describe, it, expect } from 'vitest';
import {
  createRecoveryShare,
  splitSecret,
  inspectFragment,
  recoverSecret,
  RECOVERY_SHARE_FRAGMENT_BYTES,
  RECOVERY_SHARE_SECRET_BYTES,
} from '../src/crypto/recovery-share.js';
import { createSeedHelper } from '../src/crypto/seed.js';

const seed = createSeedHelper();
const ENTROPY = Uint8Array.from({ length: 32 }, (_, i) => i);
const COEFF_1 = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const bytes = (parts) => {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

function combinations(items, k) {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [first, ...rest] = items;
  return [
    ...combinations(rest, k - 1).map((tail) => [first, ...tail]),
    ...combinations(rest, k),
  ];
}

async function expectReject(promise, code, messagePart = null) {
  await expect(promise).rejects.toMatchObject({ code, name: 'RecoveryShareError' });
  if (messagePart) await expect(promise).rejects.toThrow(messagePart);
}

// Recompute a valid per-fragment CRC after changing share data. This is the
// deliberate checksum-bypass case: the recovery commitment, not the local
// corruption check, must stop the wrong secret from being returned.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();
function crc32(bytesToCheck) {
  let c = 0xffffffff;
  for (const b of bytesToCheck) c = (CRC32_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}
function resealFragment(fragment) {
  const out = fragment.slice();
  const header = out.slice(0, 4);
  const shareData = out.slice(4, 36);
  const commitment = out.slice(40, 72);
  const value = crc32(bytes([
    new TextEncoder().encode('breeze-recovery-share-v1:fragment'), header, shareData, commitment,
  ]));
  out.set([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff], 36);
  return out;
}

describe('recovery-share — known-answer fragment vector', () => {
  it('fixed entropy + fixed injected coefficients produce the exact v1 bytes', async () => {
    const fragments = await splitSecret(ENTROPY, {
      k: 2,
      n: 3,
      randomBytes: (len) => {
        expect(len).toBe(32);
        return COEFF_1;
      },
    });
    expect(fragments.map(hex)).toEqual([
      '01020301a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a196bb14696a2c80be424cdf957eb4eec15fe1e36df5aa7a31e7a4294031c268a0bfab66',
      '010203025b585d5e57545152434045464f4c494a6b686d6e67646162737075767f7c797a37bd5ae8696a2c80be424cdf957eb4eec15fe1e36df5aa7a31e7a4294031c268a0bfab66',
      '01020303fbf9fffdf3f1f7f5ebe9efede3e1e7e5dbd9dfddd3d1d7d5cbc9cfcdc3c1c7c542727f39696a2c80be424cdf957eb4eec15fe1e36df5aa7a31e7a4294031c268a0bfab66',
    ]);
    for (const fragment of fragments) expect(fragment).toHaveLength(RECOVERY_SHARE_FRAGMENT_BYTES);
  });

  it('share bytes match an independent AES GF(256) multiplication calculation', async () => {
    // Test-local shift-and-reduce implementation of the same standard field;
    // the canonical AES answer is pinned before using it to recompute shares.
    const mul = (a, b) => {
      let x = a, y = b, out = 0;
      for (let i = 0; i < 8; i++) {
        if (y & 1) out ^= x;
        const carry = x & 0x80;
        x = (x << 1) & 0xff;
        if (carry) x ^= 0x1b;
        y >>= 1;
      }
      return out;
    };
    expect(mul(0x57, 0x83)).toBe(0xc1);
    const fragments = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    for (let x = 1; x <= 3; x++) {
      for (let byte = 0; byte < 32; byte++) {
        expect(fragments[x - 1][4 + byte]).toBe(ENTROPY[byte] ^ mul(COEFF_1[byte], x));
      }
    }
  });
});

describe('recovery-share — facade', () => {
  it('exposes the stable core API for a future ESM bridge', () => {
    const api = createRecoveryShare();
    expect(api.splitSecret).toBe(splitSecret);
    expect(api.inspectFragment).toBe(inspectFragment);
    expect(api.recoverSecret).toBe(recoverSecret);
    expect(api.RECOVERY_SHARE_FRAGMENT_BYTES).toBe(RECOVERY_SHARE_FRAGMENT_BYTES);
  });
});

describe('recovery-share — round trips', () => {
  it('every 2-of-3 combination restores the original entropy byte-for-byte', async () => {
    const fragments = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    for (const combo of combinations(fragments, 2)) {
      expect(await recoverSecret(combo)).toEqual(ENTROPY);
    }
  });

  it('every 3-of-4 combination restores arbitrary entropy byte-for-byte', async () => {
    const entropy = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff);
    const coefficients = Uint8Array.from({ length: 64 }, (_, i) => (i * 19 + 5) & 0xff);
    const fragments = await splitSecret(entropy, { k: 3, n: 4, randomBytes: () => coefficients });
    expect(combinations(fragments, 3)).toHaveLength(4);
    for (const combo of combinations(fragments, 3)) {
      expect(await recoverSecret(combo)).toEqual(entropy);
    }
  });

  it('accepts all n consistent fragments and is insensitive to input order', async () => {
    const fragments = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    expect(await recoverSecret([fragments[2], fragments[0], fragments[1]])).toEqual(ENTROPY);
    expect(await recoverSecret([fragments[2], fragments[1]])).toEqual(ENTROPY);
  });

  it('supports k=n (no lost-share tolerance) as a valid parameter edge', async () => {
    const coefficients = Uint8Array.from({ length: 64 }, (_, i) => 255 - i);
    const fragments = await splitSecret(ENTROPY, { k: 3, n: 3, randomBytes: () => coefficients });
    expect(await recoverSecret(fragments)).toEqual(ENTROPY);
  });
});

describe('recovery-share — strict format and parameter rejection', () => {
  it('rejects k−1 fragments before attempting interpolation, with a reason', async () => {
    const fragments = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    await expectReject(recoverSecret([fragments[0]]), 'INSUFFICIENT_FRAGMENTS', 'need at least 2 unique fragments');
    await expectReject(recoverSecret([]), 'FRAGMENTS_REQUIRED');
  });

  it('rejects wrong length and unsupported version without coercion', async () => {
    const [fragment] = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    await expectReject(inspectFragment(fragment.slice(0, RECOVERY_SHARE_FRAGMENT_BYTES - 1)), 'FRAGMENT_LENGTH', '71 bytes');
    const wrongVersion = fragment.slice();
    wrongVersion[0] = 2;
    await expectReject(inspectFragment(wrongVersion), 'FRAGMENT_VERSION', 'version is 2');
  });

  it('rejects k/n mismatches, duplicate numbers, and out-of-range numbers', async () => {
    const k2 = await splitSecret(ENTROPY, { k: 2, n: 3, randomBytes: () => COEFF_1 });
    const k3 = await splitSecret(ENTROPY, {
      k: 3, n: 3,
      randomBytes: () => Uint8Array.from({ length: 64 }, (_, i) => i + 1),
    });
    await expectReject(recoverSecret([k2[0], k3[0]]), 'FRAGMENT_K_MISMATCH', 'k=3');

    const n4 = await splitSecret(ENTROPY, { k: 2, n: 4, randomBytes: () => COEFF_1 });
    await expectReject(recoverSecret([k2[0], n4[1]]), 'FRAGMENT_N_MISMATCH', 'n=4');

    await expectReject(recoverSecret([k2[0], k2[0]]), 'FRAGMENT_DUPLICATE', 'number 1 is duplicated');

    const badIndex = k2[1].slice();
    badIndex[3] = 0;
    await expectReject(inspectFragment(badIndex), 'FRAGMENT_INDEX_RANGE', 'expected 1..3');
  });

  it('rejects fragments from a different secret even when the format is valid', async () => {
    const a = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    const otherEntropy = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    const b = await splitSecret(otherEntropy, { randomBytes: () => COEFF_1 });
    await expectReject(recoverSecret([a[0], b[1]]), 'FRAGMENT_COMMITMENT_MISMATCH', 'different recovery set');
  });

  it('rejects invalid entropy, parameters, and injected RNG output explicitly', async () => {
    await expectReject(splitSecret(new Uint8Array(31)), 'ENTROPY_LENGTH', '31 bytes');
    await expectReject(splitSecret(ENTROPY, { k: 1, n: 3 }), 'PARAM_K_RANGE', 'at least 2');
    await expectReject(splitSecret(ENTROPY, { k: 4, n: 3 }), 'PARAM_K_GT_N', 'exceeds n');
    await expectReject(splitSecret(ENTROPY, { k: 2, n: 256 }), 'PARAM_N_RANGE', 'maximum is 255');
    await expectReject(splitSecret(ENTROPY, { randomBytes: () => new Uint8Array(31) }), 'RNG_LENGTH', 'need 32');
    await expectReject(splitSecret('not-bytes'), 'ENTROPY_TYPE', 'Uint8Array');
    await expectReject(inspectFragment('not-bytes'), 'FRAGMENT_TYPE', 'Uint8Array');
    await expectReject(splitSecret(ENTROPY, { randomBytes: () => [0, 300] }), 'RNG_TYPE', 'byte integers');
  });
});

describe('recovery-share — corruption and wrong-secret resistance', () => {
  it('a one-byte share-data change is caught by that fragment check and names the fragment', async () => {
    const fragments = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    const damaged = fragments[1].slice();
    damaged[10] ^= 0x01;
    await expectReject(inspectFragment(damaged), 'FRAGMENT_CHECK', 'fragment 2');
    await expectReject(recoverSecret([damaged, fragments[2]]), 'FRAGMENT_CHECK', 'fragment 2');
    // Every single-byte corruption inside the 32-byte share-data field is
    // rejected (CRC32's single-byte burst guarantee), not just one sample.
    for (let pos = 4; pos < 36; pos++) {
      const copy = fragments[1].slice();
      copy[pos] ^= 0x01;
      await expectReject(inspectFragment(copy), 'FRAGMENT_CHECK');
    }
  });

  it('a checksum-bypassing forged share fails closed on the recovery commitment', async () => {
    const fragments = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    const forged = fragments[0].slice();
    forged[10] ^= 0x01;
    const resealed = resealFragment(forged);
    await expect(inspectFragment(resealed)).resolves.toMatchObject({ index: 1 });
    await expectReject(recoverSecret([resealed, fragments[1]]), 'RECOVERY_COMMITMENT_MISMATCH', 'refusing to return a wrong secret');
  });

  it('pins the BIP39 boundary: every 32-byte wrong value still has a valid derived checksum', async () => {
    const wrongEntropy = ENTROPY.slice();
    wrongEntropy[0] ^= 0x01;
    const phrase = await seed.entropyToPhrase(wrongEntropy);
    expect(await seed.phraseToEntropy(phrase)).toEqual(wrongEntropy);
  });

  it('an inconsistent extra fragment is rejected instead of silently ignored', async () => {
    const coefficients2 = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
    const a = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    const b = await splitSecret(ENTROPY, { randomBytes: () => coefficients2 });
    await expectReject(recoverSecret([a[0], a[1], b[2]]), 'FRAGMENT_INCONSISTENT', 'extra fragment 3');
  });
});

describe('recovery-share — opacity of fragments', () => {
  it('share data is not the entropy and the fragment does not embed the plaintext secret', async () => {
    const fragments = await splitSecret(ENTROPY, { randomBytes: () => COEFF_1 });
    const entropyHex = hex(ENTROPY);
    for (const fragment of fragments) {
      const parsed = await inspectFragment(fragment);
      expect(parsed.shareData).not.toEqual(ENTROPY);
      expect(parsed.shareData).toHaveLength(RECOVERY_SHARE_SECRET_BYTES);
      expect(hex(fragment)).not.toContain(entropyHex);
    }
  });
});
