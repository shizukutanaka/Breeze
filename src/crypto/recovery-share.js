// ============================================================================
// Breeze — recovery-share core ("recovery envelope", design brief 2026-12-22)
//
// WHAT THIS IS: Shamir secret sharing of the account seed's 32-byte entropy
// over GF(256), independently of the phrase UI. The current self-held BIP39
// recovery phrase is unchanged; this module is only the k-of-n core. Holders
// receive opaque binary fragments. No words, names, account identifiers, or
// plaintext secret bytes are placed in a fragment.
//
// CONSTRUCTION (standard parts only):
//   field    = GF(256) with the AES irreducible polynomial x^8+x^4+x^3+x+1
//              (reduction constant 0x1b). Addition is XOR.
//   sharing  = for each secret byte s, choose k-1 independent random
//              coefficients a1..a(k-1) with crypto.getRandomValues and evaluate
//              p(x) = s + a1*x + ... + a(k-1)*x^(k-1) at x = 1..n.
//              Fragment numbers are never zero: x=0 is the secret point.
//   recovery = Lagrange interpolation at x=0 from exactly k selected
//              fragments. Additional consistent fragments are accepted and
//              verified against the same polynomial.
//
// FRAGMENT FORMAT v1 (72 bytes, binary; any base64/QR/paper encoding is a
// later UI concern and is deliberately not defined here):
//   [0]      version = 1
//   [1]      k
//   [2]      n
//   [3]      fragment number x (1..n)
//   [4:36]   32 bytes of Shamir share data
//   [36:40]  fragment check = CRC32('breeze-recovery-share-v1:fragment' ||
//             header || share-data || recovery-commitment), big-endian. CRC32
//             is deliberately non-cryptographic: it GUARANTEES detection of a
//             one-byte corruption, while the commitment below is the security
//             check that stops a forged/re-sealed wrong reconstruction.
//   [40:72]  recovery commitment =
//            SHA-256('breeze-recovery-share-v1:entropy' || entropy)
//
// WHY THE COMMITMENT EXISTS — BIP39 CHECKSUM BOUNDARY: this module restores
// entropy bytes only. The existing BIP39 checksum remains the caller's check
// for a phrase typed or transcribed by a user, but it cannot authenticate a
// reconstructed entropy value: EVERY 32-byte value encodes to a valid 24-word
// BIP39 phrase because the checksum byte is derived from that value. There is
// no independent checksum byte to compare after splitting entropy alone. The
// unkeyed SHA-256 recovery commitment is therefore the reconstruction check.
// It is appropriate only because the input contract is full-strength random
// seed entropy (32 bytes from a CSPRNG); do not use this module for low-entropy
// secrets. It lets recovery fail closed instead of silently returning a wrong
// secret, while the small per-fragment check names accidental local corruption.
// The commitment is not a user identifier and contains no plaintext, but it is
// necessarily common to all fragments in one split. It is computational
// verification, not information-theoretic hiding: ANY public reconstruction
// check trades away raw Shamir's perfect-zero-knowledge ideal, so deployment
// of this format needs the security review the design brief already requires.
//
// FAIL DOCTRINE: malformed input is never coerced. Wrong length, unsupported
// version, inconsistent k/n, duplicate numbers, bad fragment checks, fewer
// than k unique fragments, inconsistent extra fragments, or a reconstruction
// commitment mismatch throw RecoveryShareError with a machine-readable `code`
// and a reason in `message`. No wrong secret is returned.
//
// LOADING / MIRROR STATUS: deployed as part of the lazy recovery-envelope
// module graph. The settings-screen click delegation in index.html
// dynamic-imports src/app/recovery-envelope-ui.js, which statically imports
// src/app/recovery-envelope.js, which statically imports this module. There
// is intentionally no inline mirror in index.html/_worker.js: this module is
// single-source ESM, reached at runtime rather than copied.
// ============================================================================

import { concatBytes, ctEqual } from './bytes.js';

export const RECOVERY_SHARE_VERSION = 1;
export const RECOVERY_SHARE_SECRET_BYTES = 32;
export const RECOVERY_SHARE_HEADER_BYTES = 4;
export const RECOVERY_SHARE_CHECK_BYTES = 4;
export const RECOVERY_SHARE_COMMITMENT_BYTES = 32;
export const RECOVERY_SHARE_FRAGMENT_BYTES = 72;
export const RECOVERY_SHARE_MAX_SHARES = 255;
export const RECOVERY_SHARE_DEFAULT_K = 2;
export const RECOVERY_SHARE_DEFAULT_N = 3;

const FRAGMENT_DOMAIN = new TextEncoder().encode('breeze-recovery-share-v1:fragment');
const COMMITMENT_DOMAIN = new TextEncoder().encode('breeze-recovery-share-v1:entropy');

export class RecoveryShareError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecoveryShareError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new RecoveryShareError(code, message);
}

function defaultRandomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

async function sha256Concat(parts) {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', concatBytes(parts)));
}

async function entropyCommitment(entropy) {
  return sha256Concat([COMMITMENT_DOMAIN, entropy]);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

// CRC32 (IEEE 802.3, reflected polynomial, init/xorout 0xffffffff). Its burst
// guarantee is the right tool for accidental local corruption: any change
// confined to one input byte is detected. It is not an authentication tag;
// deliberate resealing is rejected by the recovery commitment.
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC32_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

function fragmentCheck(header, shareData, commitment) {
  const value = crc32(concatBytes([FRAGMENT_DOMAIN, header, shareData, commitment]));
  return Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

// GF(256) multiplication, AES reduction polynomial. This is the standard
// shift-and-reduce construction; 0x57 * 0x83 === 0xc1 is pinned in tests.
function gfMul(a, b) {
  let x = a, y = b, out = 0;
  for (let i = 0; i < 8; i++) {
    out ^= x & (0 - (y & 1));
    const carry = x & 0x80;
    x = (x << 1) & 0xff;
    x ^= 0x1b & (0 - (carry >> 7));
    y >>= 1;
  }
  return out;
}

function gfPow(a, exponent) {
  let out = 1, base = a, e = exponent;
  while (e) {
    if (e & 1) out = gfMul(out, base);
    base = gfMul(base, base);
    e >>= 1;
  }
  return out;
}

function gfDiv(a, b) {
  if (b === 0) throw new Error('recovery-share: internal GF division by zero');
  return gfMul(a, gfPow(b, 254));
}

function requireInteger(value, code, name) {
  if (!Number.isInteger(value)) fail(code, `recovery-share: ${name} must be an integer`);
}

function validateParameters(k, n) {
  requireInteger(k, 'PARAM_K_INTEGER', 'k');
  requireInteger(n, 'PARAM_N_INTEGER', 'n');
  if (k < 2) fail('PARAM_K_RANGE', `recovery-share: k is ${k}, expected at least 2`);
  if (n > RECOVERY_SHARE_MAX_SHARES) {
    fail('PARAM_N_RANGE', `recovery-share: n is ${n}, maximum is ${RECOVERY_SHARE_MAX_SHARES}`);
  }
  if (k > n) fail('PARAM_K_GT_N', `recovery-share: k (${k}) exceeds n (${n})`);
}

function strictBytes(value, code, name) {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (Array.isArray(value) && value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Uint8Array.from(value);
  }
  fail(code, `recovery-share: ${name} must be a Uint8Array or an array of byte integers`);
}

function validateEntropy(entropy) {
  const ent = strictBytes(entropy, 'ENTROPY_TYPE', 'entropy');
  if (ent.length !== RECOVERY_SHARE_SECRET_BYTES) {
    fail('ENTROPY_LENGTH', `recovery-share: entropy is ${ent.length} bytes, expected ${RECOVERY_SHARE_SECRET_BYTES}`);
  }
  return ent;
}

// Split full-strength random seed entropy into n fragments, any k of which
// reconstruct it. randomBytes is injectable for known-answer tests. It is
// called exactly once with 32*(k-1) bytes; coefficients are degree-major
// (all 32 bytes for a1, then all 32 for a2, ...).
export async function splitSecret(entropy, {
  k = RECOVERY_SHARE_DEFAULT_K,
  n = RECOVERY_SHARE_DEFAULT_N,
  randomBytes = defaultRandomBytes,
} = {}) {
  const ent = validateEntropy(entropy);
  validateParameters(k, n);
  if (typeof randomBytes !== 'function') {
    fail('RNG_TYPE', 'recovery-share: randomBytes must be a function');
  }
  const coefficientBytes = strictBytes(
    randomBytes(RECOVERY_SHARE_SECRET_BYTES * (k - 1)), 'RNG_TYPE', 'randomBytes output');
  if (coefficientBytes.length !== RECOVERY_SHARE_SECRET_BYTES * (k - 1)) {
    fail('RNG_LENGTH', `recovery-share: RNG returned ${coefficientBytes.length} bytes, need ${RECOVERY_SHARE_SECRET_BYTES * (k - 1)}`);
  }
  const commitment = await entropyCommitment(ent);
  const coefficients = [];
  for (let degree = 0; degree < k - 1; degree++) {
    coefficients.push(coefficientBytes.slice(degree * RECOVERY_SHARE_SECRET_BYTES, (degree + 1) * RECOVERY_SHARE_SECRET_BYTES));
  }

  const fragments = [];
  for (let x = 1; x <= n; x++) {
    const shareData = new Uint8Array(RECOVERY_SHARE_SECRET_BYTES);
    for (let byte = 0; byte < RECOVERY_SHARE_SECRET_BYTES; byte++) {
      let y = ent[byte];
      let power = 1;
      for (let degree = 0; degree < k - 1; degree++) {
        power = gfMul(power, x);
        y ^= gfMul(coefficients[degree][byte], power);
      }
      shareData[byte] = y;
    }
    const header = Uint8Array.of(RECOVERY_SHARE_VERSION, k, n, x);
    const check = fragmentCheck(header, shareData, commitment);
    fragments.push(concatBytes([header, shareData, check, commitment]));
  }
  return fragments;
}

// Parse and validate one fragment. Returns copies of its fields; throws a
// RecoveryShareError with the exact structural or integrity reason on input
// that cannot be trusted. This function is exported so tests and a later UI
// can name a bad fragment without attempting recovery.
export async function inspectFragment(fragment) {
  const raw = strictBytes(fragment, 'FRAGMENT_TYPE', 'fragment');
  if (raw.length !== RECOVERY_SHARE_FRAGMENT_BYTES) {
    fail('FRAGMENT_LENGTH', `recovery-share: fragment is ${raw.length} bytes, expected ${RECOVERY_SHARE_FRAGMENT_BYTES}`);
  }
  if (raw[0] !== RECOVERY_SHARE_VERSION) {
    fail('FRAGMENT_VERSION', `recovery-share: fragment version is ${raw[0]}, expected ${RECOVERY_SHARE_VERSION}`);
  }
  const [, k, n, index] = raw;
  if (k < 2 || n > RECOVERY_SHARE_MAX_SHARES || k > n) {
    fail('FRAGMENT_PARAMS', `recovery-share: invalid fragment parameters k=${k}, n=${n}`);
  }
  if (index < 1 || index > n) {
    fail('FRAGMENT_INDEX_RANGE', `recovery-share: fragment number is ${index}, expected 1..${n}`);
  }
  const shareData = raw.slice(RECOVERY_SHARE_HEADER_BYTES, RECOVERY_SHARE_HEADER_BYTES + RECOVERY_SHARE_SECRET_BYTES);
  const checkStart = RECOVERY_SHARE_HEADER_BYTES + RECOVERY_SHARE_SECRET_BYTES;
  const check = raw.slice(checkStart, checkStart + RECOVERY_SHARE_CHECK_BYTES);
  const commitment = raw.slice(checkStart + RECOVERY_SHARE_CHECK_BYTES, RECOVERY_SHARE_FRAGMENT_BYTES);
  const header = raw.slice(0, RECOVERY_SHARE_HEADER_BYTES);
  const expected = fragmentCheck(header, shareData, commitment);
  if (!ctEqual(check, expected)) {
    fail('FRAGMENT_CHECK', `recovery-share: fragment ${index} fails its per-fragment check`);
  }
  return {
    version: raw[0],
    k,
    n,
    index,
    shareData,
    check,
    commitment,
  };
}

function requireSameSet(parsed) {
  const first = parsed[0];
  for (const p of parsed.slice(1)) {
    if (p.k !== first.k) {
      fail('FRAGMENT_K_MISMATCH', `recovery-share: fragment ${p.index} has k=${p.k}, expected k=${first.k}`);
    }
    if (p.n !== first.n) {
      fail('FRAGMENT_N_MISMATCH', `recovery-share: fragment ${p.index} has n=${p.n}, expected n=${first.n}`);
    }
    if (!ctEqual(p.commitment, first.commitment)) {
      fail('FRAGMENT_COMMITMENT_MISMATCH', `recovery-share: fragment ${p.index} belongs to a different recovery set`);
    }
  }
}

function requireUniqueNumbers(parsed) {
  const seen = new Set();
  for (const p of parsed) {
    if (seen.has(p.index)) {
      fail('FRAGMENT_DUPLICATE', `recovery-share: fragment number ${p.index} is duplicated`);
    }
    seen.add(p.index);
  }
}

function interpolateAt(shares, x) {
  const weights = [];
  for (let i = 0; i < shares.length; i++) {
    let weight = 1;
    for (let j = 0; j < shares.length; j++) {
      if (i === j) continue;
      weight = gfMul(weight, gfDiv(x ^ shares[j].index, shares[i].index ^ shares[j].index));
    }
    weights.push(weight);
  }
  const out = new Uint8Array(RECOVERY_SHARE_SECRET_BYTES);
  for (let byte = 0; byte < RECOVERY_SHARE_SECRET_BYTES; byte++) {
    let value = 0;
    for (let i = 0; i < shares.length; i++) {
      value ^= gfMul(shares[i].shareData[byte], weights[i]);
    }
    out[byte] = value;
  }
  return out;
}

// Recover the original entropy from at least k fragments. Fragments are
// sorted by number and the lowest k form the interpolation basis; any extras
// must agree with the reconstructed polynomial, so inconsistent input cannot
// be silently ignored. A bad basis fails closed on the recovery commitment;
// retrying a different k-subset is a caller/UI decision.
export async function recoverSecret(fragments) {
  if (!Array.isArray(fragments) || fragments.length === 0) {
    fail('FRAGMENTS_REQUIRED', 'recovery-share: a non-empty fragment array is required');
  }
  const parsed = [];
  for (const fragment of fragments) parsed.push(await inspectFragment(fragment));
  requireSameSet(parsed);
  requireUniqueNumbers(parsed);

  const k = parsed[0].k;
  if (parsed.length < k) {
    fail('INSUFFICIENT_FRAGMENTS', `recovery-share: need at least ${k} unique fragments, got ${parsed.length}`);
  }
  const sorted = [...parsed].sort((a, b) => a.index - b.index);
  const basis = sorted.slice(0, k);
  const entropy = interpolateAt(basis, 0);
  const actualCommitment = await entropyCommitment(entropy);
  if (!ctEqual(actualCommitment, parsed[0].commitment)) {
    fail('RECOVERY_COMMITMENT_MISMATCH', 'recovery-share: reconstructed entropy fails the recovery commitment; refusing to return a wrong secret');
  }

  for (const extra of sorted.slice(k)) {
    const expected = interpolateAt(basis, extra.index);
    if (!ctEqual(expected, extra.shareData)) {
      fail('FRAGMENT_INCONSISTENT', `recovery-share: extra fragment ${extra.index} does not lie on the recovered polynomial`);
    }
  }
  return entropy;
}

export function createRecoveryShare() {
  return {
    splitSecret,
    inspectFragment,
    recoverSecret,
    RECOVERY_SHARE_VERSION,
    RECOVERY_SHARE_SECRET_BYTES,
    RECOVERY_SHARE_FRAGMENT_BYTES,
    RECOVERY_SHARE_DEFAULT_K,
    RECOVERY_SHARE_DEFAULT_N,
    RECOVERY_SHARE_MAX_SHARES,
  };
}

export default createRecoveryShare;
