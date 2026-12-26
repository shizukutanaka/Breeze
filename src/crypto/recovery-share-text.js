// ============================================================================
// Breeze — recovery-share text presentation ("recovery envelope", 2026-12-22)
//
// WHAT THIS IS: the byte<->text presentation layer for one 72-byte
// recovery-share v1 fragment. The core module owns Shamir splitting and
// reconstruction; this module never sees the seed entropy, never inspects
// share semantics, and cannot recover anything. It exists so a holder can
// copy a fragment onto paper, read it aloud, or transcribe it from a screen
// without depending on a QR scanner.
//
// TEXT FORMAT (deterministic canonical form):
//   1. Encode the 72 fragment bytes as unpadded Crockford Base32, most
//      significant bits first. 72 bytes = 576 bits = 115 full 5-bit symbols
//      plus one final symbol whose low four padding bits are zero, so the
//      data is exactly 116 symbols.
//   2. Append one Crockford modulo-37 check symbol. The check value is the
//      encoded base32 number modulo 37, using the standard extended symbol
//      table `0123456789ABCDEFGHJKMNPQRSTVWXYZ*~$=U`. This makes the full
//      payload exactly 117 symbols.
//   3. Group the full payload — including that final check symbol — into
//      8-symbol groups separated by ASCII `-`. The canonical output is
//      uppercase and therefore 14 groups of 8 plus a final group of 5
//      (131 characters including separators).
//
// The alphabet has no I/L/O/U. Decoding accepts lowercase, missing or extra
// ASCII hyphens, and whitespace because those are presentation accidents,
// not alternative encodings. It does NOT apply Crockford's optional I/L/O
// lookalike remapping: silently reading one symbol as another is exactly
// the coercion this layer exists to avoid. Unknown symbols, a wrong symbol
// count, non-zero padding bits in the final data symbol, or a check-symbol
// mismatch are rejected with a machine-readable `code` and a reason in
// `message`.
//
// SECURITY BOUNDARY: modulo 37 is a transcription check, not authentication.
// It detects ordinary wrong-symbol and transposed-symbol mistakes early, but
// it is deliberately cheap and public. The fragment's own CRC32 remains the
// per-fragment corruption check in the core, and the SHA-256 recovery
// commitment remains the fail-closed reconstruction check. Even a text that
// passes this layer is only bytes until `inspectFragment`/`recoverSecret`
// accept it.
//
// LOADING / MIRROR STATUS: deployed alongside the recovery-share core in the
// same lazy recovery-envelope module graph (index.html dynamic-imports
// src/app/recovery-envelope-ui.js, which statically imports
// src/app/recovery-envelope.js, which statically imports this module).
// Single-source ESM with no inline mirror. Deployment changed no wire format:
// this text never replaces the binary fragment format.
// ============================================================================

import { RECOVERY_SHARE_FRAGMENT_BYTES } from './recovery-share.js';

export const RECOVERY_SHARE_TEXT_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_SHARE_TEXT_CHECK_ALPHABET = `${RECOVERY_SHARE_TEXT_ALPHABET}*~$=U`;
export const RECOVERY_SHARE_TEXT_GROUP_SIZE = 8;
export const RECOVERY_SHARE_TEXT_DATA_SYMBOLS = Math.ceil((RECOVERY_SHARE_FRAGMENT_BYTES * 8) / 5);
export const RECOVERY_SHARE_TEXT_SYMBOLS = RECOVERY_SHARE_TEXT_DATA_SYMBOLS + 1;

export class RecoveryShareTextError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecoveryShareTextError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new RecoveryShareTextError(code, message);
}

function strictFragmentBytes(fragment) {
  if (fragment instanceof Uint8Array) {
    // Validate below; copying here prevents caller mutation from changing a
    // value after validation but before use (the copy is also the return in
    // the array path).
    return Uint8Array.from(fragment);
  }
  if (Array.isArray(fragment) && fragment.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Uint8Array.from(fragment);
  }
  fail('FRAGMENT_TYPE', 'recovery-share-text: fragment must be a Uint8Array or an array of byte integers');
}

function requireFragmentLength(fragment) {
  if (fragment.length !== RECOVERY_SHARE_FRAGMENT_BYTES) {
    fail('FRAGMENT_LENGTH', `recovery-share-text: fragment is ${fragment.length} bytes, expected ${RECOVERY_SHARE_FRAGMENT_BYTES}`);
  }
  return fragment;
}

// Unpadded RFC-style Base32 bit packing over the Crockford alphabet. The
// accumulator never exceeds twelve live bits, so ordinary bitwise operators
// are exact here; bytes are consumed most-significant-bit first.
function encodeDataSymbols(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RECOVERY_SHARE_TEXT_ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += RECOVERY_SHARE_TEXT_ALPHABET[(buffer << (5 - bits)) & 31];
  if (out.length !== RECOVERY_SHARE_TEXT_DATA_SYMBOLS) {
    throw new Error(`recovery-share-text: internal encoder produced ${out.length} symbols, expected ${RECOVERY_SHARE_TEXT_DATA_SYMBOLS}`);
  }
  return out;
}

// Crockford's check symbol is the value of the base32 number modulo 37.
// Horner form keeps the calculation exact without bignums. The input width
// is fixed by decode, so leading zero symbols cannot create a length
// ambiguity despite contributing zero to the numeric value.
function checksumSymbol(dataSymbols) {
  let value = 0;
  for (const symbol of dataSymbols) {
    value = (value * 32 + RECOVERY_SHARE_TEXT_ALPHABET.indexOf(symbol)) % 37;
  }
  return RECOVERY_SHARE_TEXT_CHECK_ALPHABET[value];
}

function groupSymbols(symbols) {
  const groups = [];
  for (let at = 0; at < symbols.length; at += RECOVERY_SHARE_TEXT_GROUP_SIZE) {
    groups.push(symbols.slice(at, at + RECOVERY_SHARE_TEXT_GROUP_SIZE));
  }
  return groups.join('-');
}

function normalizeText(text) {
  if (typeof text !== 'string') {
    fail('TEXT_TYPE', `recovery-share-text: text must be a string, got ${text === null ? 'null' : typeof text}`);
  }
  const normalized = text.toUpperCase().replace(/[-\s]/g, '');
  if (normalized.length === 0) fail('TEXT_EMPTY', 'recovery-share-text: text is empty');
  return normalized;
}

function validateSymbols(normalized) {
  if (normalized.length !== RECOVERY_SHARE_TEXT_SYMBOLS) {
    fail('TEXT_LENGTH', `recovery-share-text: text has ${normalized.length} symbols after removing separators and whitespace, expected ${RECOVERY_SHARE_TEXT_SYMBOLS} (${RECOVERY_SHARE_TEXT_DATA_SYMBOLS} data + 1 check)`);
  }
  const dataSymbols = normalized.slice(0, RECOVERY_SHARE_TEXT_DATA_SYMBOLS);
  for (let at = 0; at < dataSymbols.length; at++) {
    if (!RECOVERY_SHARE_TEXT_ALPHABET.includes(dataSymbols[at])) {
      fail('TEXT_CHARSET', `recovery-share-text: data symbol ${at + 1} is ${JSON.stringify(dataSymbols[at])}, outside the Crockford Base32 alphabet`);
    }
  }
  const check = normalized[RECOVERY_SHARE_TEXT_DATA_SYMBOLS];
  if (!RECOVERY_SHARE_TEXT_CHECK_ALPHABET.includes(check)) {
    fail('TEXT_CHECK_CHARSET', `recovery-share-text: check symbol is ${JSON.stringify(check)}, outside the Crockford check-symbol table`);
  }
  return { dataSymbols, check };
}

function decodeDataSymbols(dataSymbols) {
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const symbol of dataSymbols) {
    buffer = (buffer << 5) | RECOVERY_SHARE_TEXT_ALPHABET.indexOf(symbol);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  if (bytes.length !== RECOVERY_SHARE_FRAGMENT_BYTES) {
    throw new Error(`recovery-share-text: internal decoder produced ${bytes.length} bytes, expected ${RECOVERY_SHARE_FRAGMENT_BYTES}`);
  }
  // 116 symbols carry 580 bits for a 576-bit fragment. The four spare bits
  // are not data and must be zero; discarding them without checking would
  // silently coerce a non-canonical transcription into a different fragment.
  if (bits > 0 && buffer !== 0) {
    fail('TEXT_PADDING', 'recovery-share-text: final data symbol has non-zero padding bits');
  }
  return Uint8Array.from(bytes);
}

// Encode one binary v1 fragment into canonical paper/read-aloud text. This
// validates only the byte-string shape and length. Structural fragment
// validation remains inspectFragment's job in the core module.
export function encodeFragmentText(fragment) {
  const bytes = requireFragmentLength(strictFragmentBytes(fragment));
  const dataSymbols = encodeDataSymbols(bytes);
  return groupSymbols(dataSymbols + checksumSymbol(dataSymbols));
}

// Decode paper/read-aloud text into the 72-byte binary fragment. ASCII
// hyphens and all whitespace are presentation-only and ignored; letters are
// case-insensitive. Every other deviation is explicit input, so it is named
// and rejected rather than repaired.
export function decodeFragmentText(text) {
  const normalized = normalizeText(text);
  const { dataSymbols, check } = validateSymbols(normalized);
  const bytes = decodeDataSymbols(dataSymbols);
  const expected = checksumSymbol(dataSymbols);
  if (check !== expected) {
    fail('TEXT_CHECKSUM', `recovery-share-text: check symbol is ${check}, expected ${expected}`);
  }
  return bytes;
}

// One-object facade for a future runtime bridge. The object intentionally
// exposes byte<->text conversion and format constants only: splitting and
// reconstruction stay in recovery-share.js.
export function createRecoveryShareText() {
  return {
    encodeFragmentText,
    decodeFragmentText,
    RECOVERY_SHARE_TEXT_ALPHABET,
    RECOVERY_SHARE_TEXT_CHECK_ALPHABET,
    RECOVERY_SHARE_TEXT_GROUP_SIZE,
    RECOVERY_SHARE_TEXT_DATA_SYMBOLS,
    RECOVERY_SHARE_TEXT_SYMBOLS,
  };
}

export default createRecoveryShareText;
