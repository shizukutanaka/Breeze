// ============================================================================
// Breeze — recovery envelope application-layer connector (2026-12-22)
//
// WHAT THIS IS: the composition point between three existing public APIs:
//   src/crypto/seed.js                — phrase <-> entropy and identity proof
//   src/crypto/recovery-share.js      — k-of-n Shamir split/recovery
//   src/crypto/recovery-share-text.js — paper/read-aloud fragment text
//
// ISSUANCE BOUNDARY: the account seed is deliberately never stored. Therefore
// there is no passive "read current entropy" API to call, and this module does
// not invent one or reach into identity internals. The only existing public
// route to the CURRENT seed is the owner re-presenting that account's recovery
// phrase and passphrase. The phrase is converted with phraseToEntropy, then
// deriveIdentityMaterial(entropy, passphrase) must reproduce the caller-
// supplied current identity public key. A well-formed phrase for some other
// account is therefore not enough to issue an envelope. Legacy random-key
// identities (including recovery-kit anchors, whose phrase unlocks a kit rather
// than re-deriving the account key) fail the same binding check and are out of
// scope for this connector rather than silently receiving a useless envelope.
//
// RESTORATION BOUNDARY: fragment texts are decoded first, then only the core
// recovery commitment authorizes the reconstructed entropy. The BIP39 checksum
// is not treated as a reconstruction check; entropyToPhrase is only the final
// presentation step after recoverSecret has accepted the entropy. Errors from
// the core and text layers are deliberately not wrapped, so their type and
// machine-readable code reach the caller unchanged. Connector-owned input
// failures use RecoveryEnvelopeError.
//
// DEPLOYMENT STATUS: deployed application-layer connector, reached lazily at
// runtime. The settings-screen click delegation in index.html dynamic-imports
// src/app/recovery-envelope-ui.js; that UI module statically imports this
// connector, so the crypto modules above join the same lazy module graph. The
// screen supplies the current identity public key and the owner-presented
// phrase/passphrase; no network, storage, timer, or automatic fragment
// transfer exists here.
// ============================================================================

import { ctEqual } from '../crypto/bytes.js';
import {
  phraseToEntropy,
  entropyToPhrase,
  deriveIdentityMaterial,
} from '../crypto/seed.js';
import {
  splitSecret,
  recoverSecret,
  RECOVERY_SHARE_DEFAULT_K,
  RECOVERY_SHARE_DEFAULT_N,
} from '../crypto/recovery-share.js';
import {
  encodeFragmentText,
  decodeFragmentText,
} from '../crypto/recovery-share-text.js';

const X25519_PUBLIC_BYTES = 32;

export class RecoveryEnvelopeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecoveryEnvelopeError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new RecoveryEnvelopeError(code, message);
}

function byteArray(value, code, name) {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (Array.isArray(value) && value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    return Uint8Array.from(value);
  }
  fail(code, `recovery-envelope: ${name} must be a Uint8Array or an array of byte integers`);
}

function requireSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    fail('SOURCE_TYPE', 'recovery-envelope: source must be an object with phrase, passphrase, and identityPub');
  }
  if (typeof source.phrase !== 'string') {
    fail('PHRASE_TYPE', 'recovery-envelope: source.phrase must be a string');
  }
  if (source.passphrase !== undefined && typeof source.passphrase !== 'string') {
    fail('PASSPHRASE_TYPE', 'recovery-envelope: source.passphrase must be a string when present');
  }
  return source;
}

function requireIdentityPub(value) {
  const pub = byteArray(value, 'IDENTITY_PUB_TYPE', 'source.identityPub');
  if (pub.length !== X25519_PUBLIC_BYTES) {
    fail('IDENTITY_PUB_LENGTH', `recovery-envelope: source.identityPub is ${pub.length} bytes, expected ${X25519_PUBLIC_BYTES}`);
  }
  return pub;
}

const defaultSeed = { phraseToEntropy, entropyToPhrase, deriveIdentityMaterial };
const defaultShare = { splitSecret, recoverSecret };
const defaultText = { encodeFragmentText, decodeFragmentText };

// One factory, matching the src/app module shape. Dependencies are injectable
// so tests and the eventual runtime bridge can pin the exact public surfaces;
// the defaults are the real crypto modules above.
export function createRecoveryEnvelope({
  seed = defaultSeed,
  share = defaultShare,
  text = defaultText,
} = {}) {
  async function issueRecoveryEnvelope(source, {
    k = RECOVERY_SHARE_DEFAULT_K,
    n = RECOVERY_SHARE_DEFAULT_N,
    randomBytes,
  } = {}) {
    const input = requireSource(source);
    const expectedPub = requireIdentityPub(input.identityPub);
    const entropy = await seed.phraseToEntropy(input.phrase);
    if (!entropy) {
      fail('PHRASE_INVALID', 'recovery-envelope: the recovery phrase is malformed or fails its BIP39 transcription checksum');
    }
    // This is the current-account binding. The passphrase matters here even
    // though it is not part of the split secret: a wrong passphrase derives a
    // different identity key, so the comparison fails instead of sealing a
    // phrase that does not restore this account.
    const material = await seed.deriveIdentityMaterial(entropy, input.passphrase ?? '');
    if (!material || !ctEqual(material.identityPubRaw || [], expectedPub)) {
      fail('IDENTITY_MISMATCH', 'recovery-envelope: phrase and passphrase do not reproduce the current identity public key');
    }

    const splitOptions = { k, n };
    if (randomBytes !== undefined) splitOptions.randomBytes = randomBytes;
    const fragments = await share.splitSecret(entropy, splitOptions);
    return {
      k,
      n,
      fragments: fragments.map((fragment) => text.encodeFragmentText(fragment)),
    };
  }

  async function restoreRecoveryEnvelope(fragmentTexts) {
    if (!Array.isArray(fragmentTexts)) {
      fail('FRAGMENT_TEXTS_TYPE', 'recovery-envelope: fragmentTexts must be an array of recovery fragment text strings');
    }
    const fragments = fragmentTexts.map((fragmentText) => text.decodeFragmentText(fragmentText));
    const entropy = await share.recoverSecret(fragments);
    return seed.entropyToPhrase(entropy);
  }

  return { issueRecoveryEnvelope, restoreRecoveryEnvelope };
}

const defaultRecoveryEnvelope = createRecoveryEnvelope();

export const issueRecoveryEnvelope = defaultRecoveryEnvelope.issueRecoveryEnvelope;
export const restoreRecoveryEnvelope = defaultRecoveryEnvelope.restoreRecoveryEnvelope;

export default createRecoveryEnvelope;
