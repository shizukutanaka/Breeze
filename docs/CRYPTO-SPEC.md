# Breeze Crypto Module Specification (`src/crypto/`)

## Sealed Sender v2 delivery and retry policy

The deployed `_buildWire` uses the existing `sealMeta`/`unsealMeta` mirror of
`src/crypto/seal.js`; no cipher, transcript or envelope format changes. A successful
`/prekey/status` response identifies the recipient and supplies the `seal-v2` capability
without consuming an OTP. A missing capability on a valid legacy response permits the
legacy envelope; HTTP/network/parse errors do not. Positive capability cache entries
remain positive on refresh failure; expired negative entries must be refreshed before
sending legacy traffic. Status probes try stored contact homes and the origin relay.
These relay-reported capabilities do not authenticate protection against cap stripping.

For a capable peer the only deposited envelope is
`{to,ts,payload,sv:2,se:{ek,iv,ct}}`. Sender metadata, author keys/signatures, reply
previews and device markers go inside `se`, including the bootstrap `pkm.ik` relocated
to `_pkik`. Sealing failure queues the original ratchet ciphertext without spending
delivery attempts; `/sealed/send` failure queues/reuses the wire, never `/msg/send`.
Alternate-home failover and redundant copies use this same rule and identical v2 bytes.

New retries persist the recipient public key alongside the original payload and, once
built, the wire. Old IDB/localStorage ordinary retries, sender-visible fan-out wires and
unparseable wires are rebuilt before sending. Missing keys are recovered from the local
contact or a successful status response whose identity key matches the addressed prefix;
otherwise the item remains queued. Existing v2 wires retain their sealed bytes across
reload and outages; only their routing/ciphertext/seal fields are re-emitted. Retry
targets remain only the relays still owed a copy. Failed legacy HTTP deposits also stay
queued. The existing bounded transport retries/dead-letter behavior remains in place.

Coverage: `tests/sealed-retries.test.js` runs the deployed queue loader, builder, delivery
and retry functions against real sealing, checks wire leaks and opens the metadata;
`tests/e2e/seal.spec.js` wiretaps a real browser exchange through a failed send and retry.

## Opt-in device-key linking v1 (first slice)

`src/app/device-keys.js` is deployed ESM, not an inline crypto mirror. All signatures
use WebCrypto Ed25519, standard padded canonical base64 keys (32 bytes) and signatures
(64 bytes), and UTF-8 transcripts. No private key is transferred.

On the secondary, `/link keys` persists a fresh random 16-byte hex nonce in
`identity:verify:device-link`, then displays `breeze-device-offer:v1:` followed by
base64 UTF-8 JSON `{v:1,pub,ed,nonce,sig}`. The signature proves possession of `ed`:
`BreezeDeviceOffer/v1:` + JSON `[pub,ed,nonce]`. The user transfers the entire offer
directly to the primary, which confirms the encryption-key identity and signs a
certificate `{v:1,root,rootEd,pub,ed,nonce,issuedAt,sig}` over
`BreezeDeviceBinding/v1:` + JSON `[root,rootEd,pub,ed,nonce,issuedAt]`.
`issuedAt` is a positive safe-integer Unix millisecond timestamp, not a revocation epoch.
The primary must control the locally configured root identity; an offer alone does
not prove possession of the encryption private key. Root authorization of the
physically transferred offer binds the two public keys.

The certificate is published as optional `devices[].binding` metadata in the existing
legacy signed registry, preserved by the current Worker. Each certificate is verified
independently; the legacy registry signature authenticates only the encryption-key list
and timestamp. Certificates cannot be transplanted to another root or device. A relay
may strip metadata; previously verified bindings are retained until the signed list
removes that device. A retained certificate is evidence of issuance, not fresh authority.

The primary returns `breeze-device-binding:v1:` + base64 UTF-8 JSON certificate.
The user carries this entire token directly back to the same secondary and runs
`/linkto <certificate>`, explicitly confirming its provenance. The root signing pin
comes from this out-of-band token, NEVER the relay's `rootEd`. The secondary verifies
its own two keys, outstanding nonce, root signature and signed registry membership
with a registry timestamp at least `issuedAt`. It persists the protected certificate
before the legacy role cache, then consumes the offer. Web Locks serialize offer
generation/confirmation; unsupported runtimes fail authenticated linking closed.
An existing authenticated root pin cannot be replaced or downgraded by raw-key linking.
An interrupted role-cache write can retry the same certificate safely.

Versioned token opt-in is the capability gate for this slice. No prekey or group
capability is advertised. Legacy raw `/link` and `/linkto` remain the existing
relay-assisted bootstrap; they do NOT establish an authenticated both-key binding.
Old clients ignore certificate metadata and retain their existing wire behavior.
No group transcript or deployed crypto mirror is changed.

### Device authority and revocation v1

`src/app/device-revocation.js` adds `device-revocation-v1` to prekeys only when
Web Locks are available. Legacy recipients retain the original plaintext and group
formats. A linking offer optionally carries `authority:1`; the returned certificate
then includes the initial signed checkpoint. Old certificates remain readable.

The root signs UTF-8 `BreezeDeviceCheckpoint/v1:` + JSON
`[root,rootEd,epoch,ts,devices.map(d=>[d.pub,d.binding||null]),revoked]`.
Epochs and timestamps are positive safe integers; active encryption keys (1–10,
including the root) and cumulative tombstones (0–256) are disjoint and unique.
Every included binding is independently verified against the locally authenticated
root pin. Re-adding a tombstoned key requires a new identity/key, never a rollback.
The root separately signs `BreezeDeviceCheckpointHead/v1:` + JSON
`[root,rootEd,epoch,ts,hash]`, where hash is base64 SHA-256 of the checkpoint
transcript. Same-epoch differing hashes, older checkpoints, and removed tombstones
are rejected. A newer head without its checkpoint persists an alert and pauses
linked-device traffic until the matching checkpoint arrives. Root traffic remains
available for recovery. Root-pin changes invalidate cached device authority.

The secondary proves signing-key consent with `deviceSig` over UTF-8
`BreezeDeviceConsent/v1:` + JSON `[root,rootEd,pub,ed,nonce,issuedAt,sig]`.
Only consent received inside a ratchet-authenticated message from that encryption
key, or locally completed linking, establishes the global device→root association.
Forwarded certificates/consents authorize a device within the claimed root's group
role, but cannot let a malicious root revoke an unrelated standalone contact.
Direct roster identities are verified against their own signing pins, not another
root's certificate. A signing offer alone does not prove encryption-key possession.

Capable peers exchange `{breezeDeviceAuthority:1,body,checkpoints,heads,consents}`
inside the existing ratchet ciphertext, unwrapped before application processing or
franking. Active consents accompany checkpoints. Gossip includes own authority and
rotating shared-group roots, with a 32 KiB metadata budget and 65,535-byte complete
UTF-8 frame limit; oversized own checkpoints fail closed. Input array limits are
64 checkpoints/heads and 640 consents, also bounded by the frame limit. Explicit
checkpoint broadcasts use the existing encrypted profile-control carrier; the
non-profile control body is ignored after authority processing, not displayed.
Only the root may bootstrap automatic checkpoint delivery to its own devices.
Other automatic targets require a session with authenticated inbound traffic;
otherwise metadata waits for the next normal E2EE exchange. This avoids competing
first-message ratchets during linking. Shared-group gossip to an own device uses
the root's checkpoint membership even before that device has sent consent back;
this routing lookup does not establish ownership for incoming authorization.

Strict group authors retain `group-author-sig-v1` transcripts. A secondary signs
as its own encryption identity with its certified signing key; recipients resolve
`acctRoot` to a roster root and verify current membership, the root certificate and
device consent before accepting the author signature. Secondary strict sends require
checkpoints for the other roster roots (proof of upgraded participation). Legacy
uncertified secondary sends remain unsigned in non-strict groups.

On the first authority envelope from a known contact, the receiver establishes a
missing sender signing pin through the existing verified-prekey path before
processing checkpoints, heads or consent. Envelope keys never establish pins.
Successful contact, signing/account, verification and group-proof writes trigger
coalesced, serialized strict-policy re-evaluation; inputs arriving during a scan
trigger another pass. Activation does not depend on later traffic or policy reads.

Unlink first persists a newer checkpoint, rotates each existing local group Sender
Key (new random 32-byte secret, incremented epoch, counter zero), distributes it only
to active mailboxes, and broadcasts authority through existing E2EE channels before
updating the relay registry. Peers rotate their own group Sender Keys when learning
a revocation. Epoch markers make rotation resumable/idempotent on the next send.
No new Worker endpoint or primitive/inline crypto mirror is introduced.

## Deployed key/session vault (application storage, no wire change)

`src/app/vault.js` implements vault format 1. AES-256-GCM uses fresh 12-byte IVs
and UTF-8 JSON AAD `["BreezeVault",1,vaultId,accountDatabase,store,recordKey]`.
A random 32-byte data key is wrapped with the existing PBKDF2-SHA256 600,000
iteration policy (16-byte salt). Data-key AAD uses database `breeze-vault`, store
`meta`, key `data-key`. Password change rewraps this key only. Record envelopes
are `{vaultV:1,vaultId,iv,ct}` with canonical base64 IV/ciphertext. The plaintext
codec explicitly tags scalars, undefined, arrays, objects, buffers and typed views;
it never silently JSON-coerces typed arrays into ordinary objects.

Each account's encrypted `vault:manifest` authenticates its protected-slot inventory.
Control manifests carry an `auth` envelope at database `breeze-vault`, store `meta`,
key `state`, binding phase, account list, restore index and staged-slot inventories.
The separate control database journals encrypted stages before atomic per-account
records+inventory commits. Boot authenticates and resumes incomplete migrations
before any identity/session work. Backup catalogs and per-account inventories are
authenticated; restore is fresh-account only. See SECURITY for the exact scope,
origin lock semantics, legacy-keywrap migration and intentionally unprotected history.

`src/app/idle-lock.js` drives the existing vault lock, not a second password gate.
Vault mode defaults to 10 minutes even without `brz-lock-hash`; the origin-wide
`brz-vault-idle-lock` browser preference (0 = explicit off, 1–120 = minutes) is
non-sensitive plaintext and survives reload/account switches. Missing or malformed
values use the default. Native storage events synchronize policy; activity uses
`breeze-vault-idle-v1`. Freeze still uses the vault's existing cross-tab
channel, key destruction, quiescence and pre-boot unlock gate. Activity timestamps
cannot extend the deadline into the future. Timers use `MS.*` durations and the
owner's power floor, with overdue resume/input checks; browser suspension is not
a real-time lock guarantee. Vault-off password/tab-hide/idle opt-ins are retained.
No wire, primitive or encrypted-record format changes are introduced.

> Specifies the tested crypto reference modules and their wire formats, then maps
> each requirement to its implementation status. "Gap" = specified but not yet
> implemented. Complements the repo `SPEC.md` (product/compliance) and
> `docs/ROADMAP.md` (prioritized backlog). Status as of this commit.

## 1. Primitives & key types

| Element | Spec |
|---------|------|
| DH / ECDH | X25519 preferred; P-256 fallback (`hasX25519` flag). `deriveBits` 256-bit. |
| Signatures | Ed25519 (identity/long-term), for pre-key authentication. |
| KDF | HKDF-SHA256 (`hkdf(ikm, salt, info, len)`). |
| AEAD | AES-256-GCM, 96-bit IV, 128-bit tag. |
| Identity keys | X25519 IK (DH) + Ed25519 EdIK (signing) — **separate** keys. |
| Pre-keys | Signed pre-key SPK (X25519) + one-time pre-keys OPK (X25519). |

Conformance: pinned by `tests/kat.test.js` against RFC 5869 (HKDF), RFC 7748
(X25519), NIST (AES-256-GCM) + a tamper-reject negative. **Implemented.**

## 2. X3DH v5 (authenticated key agreement)

1. Responder publishes bundle `{ IK_B, EdIK_B, SPK_B, Sig_B = Ed25519(EdIK_B, SPK_B), [OPK_B] }`.
2. Initiator **MUST** verify `Sig_B` over `SPK_B` with `EdIK_B`; abort on failure.
3. Initiator generates ephemeral `EK_A` and computes:
   - DH1 = DH(IK_A, SPK_B), DH2 = DH(EK_A, IK_B), DH3 = DH(EK_A, SPK_B), [DH4 = DH(EK_A, OPK_B)]
   - `SK = HKDF(DH1‖DH2‖DH3‖[DH4], salt=0^32, info='breeze-x3dh-v5', 32)`
4. Responder derives the same `SK` from its private SPK/IK/OPK and the initiator's IK/EK.

Impl: `genSigningKey/signSPK/verifySPK`, `x3dhInitiator/x3dhResponder`
(`src/crypto/ratchet.js`). One-call orchestration `initiatorHandshake` /
`responderHandshake` wraps verify → derive → bootstrap → (en|de)crypt; crucially
`initiatorHandshake` **throws** when the bundle signature does not verify, so step 2's
"MUST verify ... abort on failure" is *unskippable* from the public API (the
MITM-vulnerable derive-without-checking path is unreachable). Tests:
`tests/x3dh.test.js` — agreement (±OPK), per-session uniqueness, the **MITM defense**
(swapped pre-key fails verify), and orchestration (two-call handshake ±OPK, forged-bundle
abort, missing-signature abort, non-prekey wire → null). `bundleFromRelay(fetched, decode?)`
maps the relay's verbose prekey-fetch JSON
(`identityKey/edIdentityKey/signedPreKey/signedPreKeySig/oneTimePreKey/oneTimePreKeyId`)
to the handshake bundle shape (`ikPub/edIkPub/spkPub/spkSig/opkPub/opkId`) in one tested
place — a field-name typo in the port can't silently drop the signature material and skip
the MITM check (tested end-to-end: mapped relay bundle drives a real handshake; a bundle
missing `signedPreKeySig` still aborts). Worker `handlePreKeyFetch` returns
`oneTimePreKeyId` (the consumed OTP index → the initiator's `opkId`).
**Implemented (module).** Gap: index.html init (worker verify-on-upload already shipped).

## 2a. PQXDH — post-quantum hybrid key agreement (stage 3)

X3DH v5 (§2) with an ML-KEM-768 secret folded into the same derivation, so a
session survives the break of *either* primitive (harvest-now/decrypt-later
resistance). Design record: `docs/PQ_STAGE3_PLAN.md` (D1–D7); shipped in
stage-3 steps 1–5 and **on by default since step 6**
(`CONFIG.PQXDH_ENABLED: true`).

1. **Bundle.** The responder's bundle gains two fields alongside the SPK:
   `pqPreKey` (ML-KEM-768 public key, 1,184 bytes) and
   `pqPreKeySig = Ed25519(EdIK_B, pqPreKey)` over the RAW public-key bytes —
   the SPK construction exactly. Both ride inside the signed upload digest
   (the v2 9-field form; a v1-signed upload carrying PQ fields is refused,
   so a captured v1 request cannot be replayed with PQ material attached).
2. **Negotiation (AND rule).** PQ is used iff ALL of: the local flag is on,
   the peer's caps include both `x3dh-v5` and `pqxdh`, `pqPreKey` is
   present, and `pqPreKeySig` verifies. Anything else ⇒ §2 classical,
   byte-identical — negotiation choosing classical explicitly, never a
   silent downgrade inside the crypto.
3. **Derivation.** The initiator encapsulates to `pqPreKey` → `SS`
   (32 bytes) and computes
   `SK = HKDF(DH1‖DH2‖DH3‖[DH4]‖SS, salt=0^32, info='breeze-pqxdh-v1:' + hex(SHA-256(pqpk‖ct)), 32)`
   — the KEM secret LAST, the info transcript-bound to the PQ public key
   and the ciphertext. The classical path keeps `info='breeze-x3dh-v5'`,
   so the two session types can never derive-collide. The responder
   decapsulates and combines identically; a `pqct`-carrying first message
   whose PQ private half is unavailable FAILS CLOSED (no classical
   fallback — it could never match the initiator's SK).
4. **Wire.** The §3 first-message envelope gains one optional field,
   `pqct` — the 1,088-byte KEM ciphertext in the envelope's `arr()` byte
   encoding. Absent ⇒ the envelope is byte-identical to §3.
5. **Key material.** Only the 64-byte ML-KEM keygen **seed** persists
   (IDB `identity` store, key `pq-priv`); the expanded secret key is
   re-derived on demand and never stored or sent. Rotation inherits the
   SPK cadence (one bundle construction). `/keywrap` wraps the seed with
   the identity keys; at boot the passphrase flow unwraps it into memory
   ONLY (step 6) — the stored record stays wrapped, so a wrapped device
   answers PQ sessions without weakening at-rest protection.
6. **Implementation.** The KEM is vendored `@noble/post-quantum`
   ML-KEM-768 (pinned; correctness rests on the NIST ACVP vectors in
   `tests/mlkem.test.js`, not on round-trips), deployed as the ESM facade
   `src/crypto/pqxdh.js` over the single-sourced combiner
   `src/crypto/pq.js` — injected, never hand-rolled, never inlined.
   Sessions established via PQXDH carry `pq: true` on the session record
   (surfaced by `/security`). Groups are unchanged (§5): sender-key
   distribution rides the 1:1 sessions, so it inherits this protection;
   a PQ group ratchet (SPQR-class) is a separate decision (§9, I9).

**Implemented and deployed** (client wiring in `index.html`; worker
storage/verification shipped in stage-3 step 2).

## 2b. Account seed and recovery phrase (recovery plan step 3)

The recovery anchor of docs/IDENTITY_RECOVERY_PLAN.md §3.1, implemented
in `src/crypto/seed.js` (deployed as ESM, `window.__breezeSeed`) over the
canonical BIP39 English wordlist vendored verbatim as data in
`src/crypto/wordlist.js`. Standard constructions only; no curve
arithmetic exists in the codebase — private keys enter WebCrypto as
PKCS#8 and public keys are read back from the imported key.

1. **Entropy / phrase.** The account seed is 32 bytes from
   `crypto.getRandomValues`. The phrase is the BIP39 mnemonic: entropy
   bits followed by the first 8 bits of SHA-256(entropy) (the full
   checksum byte at 256-bit entropy), split into 24 × 11-bit wordlist
   indices, space-joined. Parsing reverses it (NFKD, lowercase,
   whitespace split) and REQUIRES the checksum — a mistyped word is
   rejected before any key exists.
2. **Master seed.** PBKDF2-HMAC-SHA512, 2,048 iterations, 64-byte
   output: password = the mnemonic sentence (NFKD), salt =
   `"mnemonic" + passphrase` (NFKD). The passphrase is BIP39's optional
   second factor: an empty passphrase is valid and yields a DIFFERENT
   master from every non-empty one. A wrong passphrase is therefore
   undetectable at derivation time (it names a different, empty
   account) — the client's one check is §5 below.
3. **Per-key derivation.** HKDF-SHA256 (IKM = master seed, salt =
   0^32, 32-byte output), one info string per key — domain separation
   is the info string, and a future key type takes a new one:
   - identity (X25519): `breeze-seed-v1:x25519-identity`
   - signing (Ed25519): `breeze-seed-v1:ed25519-signing`
   - recovery-kit AES key: `breeze-seed-v1:recovery-kit`
4. **Key construction.** Each 32-byte output is used verbatim as the
   curve's private seed inside an RFC 8410 PKCS#8 v1 envelope
   (X25519 OID 1.3.101.110, Ed25519 OID 1.3.101.112) and imported via
   WebCrypto (`deriveBits` / `sign`); the public half comes from the
   imported private key's JWK `x`. X25519 clamping happens inside the
   algorithm (RFC 7748), so stored JWKs have exactly the shapes a
   generated key's JWKs have — `loadIdentity`/`initSigning` cannot
   tell a derived record from a generated one. Only the derived key
   RECORDS are stored; the seed and phrase are never persisted, never
   sent anywhere, and never proved to a relay — the derived keys do
   the proving. Seed-derived `keys` records carry
   `recoveryMode: 'phrase'`.
5. **The passphrase guard (restore-time).** When the user restores
   with their @alias typed, the derived identity public key is checked
   against the relay's alias record BEFORE anything is written: a
   mismatch (wrong word the checksum cannot catch is impossible —
   this catches the wrong-PASSPHRASE case) refuses the restore. With
   no alias typed there is no reference to check against, the BIP39
   property above applies, and the restore yields whatever account
   the (phrase, passphrase) pair names.
6. **Recovery kit (legacy identities).** Accounts whose keys are
   random cannot be re-derived; their anchor form is the step-1
   backup payload (identity record + contacts + full key material)
   encrypted under the kit key of item 3: AES-256-GCM, random 12-byte
   IV, additionalData = the ASCII string `breeze-recovery-kit-v1`,
   envelope `{ kitV: 1, iv, data }` (base64). Unwrap returns null on
   any failure — the kit file alone is an offline oracle for the
   (phrase, passphrase) PAIR jointly; neither factor alone opens it,
   and the phrase alone carries 256 bits.

**Implemented and deployed** (creation branch, first-run phrase entry,
and the kit in `index.html`; drills in `tests/recovery-seed.test.js` —
BIP39 vectors, node:crypto cross-derivation, create/wipe/restore and
kit round-trips).

## 2c. Simple-mode locator (recovery plan step 4)

The third recovery mode's address derivation, implemented in
`src/app/backup.js` (deployed as ESM, the backup factory). The mode
stores the step-1 cloud backup payload on the user's own placement,
addressed by a value derived from the two things the user remembers —
a self-chosen account name and a passphrase — instead of by userId or
public key. Standard constructions only.

1. **Inputs.** Account name, normalised before any use: lowercase,
   characters outside `[a-z0-9_-]` stripped, truncated to 32, minimum
   3 after normalisation. Passphrase: minimum 8 characters (this
   mode's only secret, so its floor sits above the file/cloud 6).
2. **Locator key.** `K = PBKDF2-HMAC-SHA256(password = passphrase,
   salt = "breeze-simple-locator-v1:" + account,
   iterations = CONFIG.PBKDF2_AT_REST_ITERATIONS (600,000),
   32-byte output)`. The account name rides in the salt, so the same
   passphrase under two account names derives unrelated keys, and a
   precomputed table would have to be per-account-name.
3. **Locator.** `locator = base64(HMAC-SHA256(K, "breeze-simple-locator"))`
   — 44 characters, the slot address (`sbackup:{locator}` in relay
   KV, 90-day TTL). Domain separation is the point: the locator key
   is used for nothing else, and the blob's encryption key (item 4)
   is independent of it, so publishing the locator (it is the fetch
   address) weakens the blob not at all, and the relay never sees the
   account name — only its keyed hash.
4. **Blob.** Byte-identical to the legacy cloud backup: payload =
   the format-v2 backup (identity record, contacts, messages, full
   key material), key = PBKDF2-HMAC-SHA256(passphrase, fresh random
   16-byte salt, 600,000 iterations), AES-256-GCM with a fresh random
   IV, envelope `{ v: 1, iv, salt, data }` (base64). A changed
   passphrase changes BOTH the locator and the blob key; the client
   treats it as a move (confirm, upload under the new locator, the
   old slot decays on its TTL).
5. **Owner authentication.** Upload and delete carry an Ed25519
   signature by the identity's signing key over the literal strings
   `breeze-backup-simple-upload:{locator}:{unix-ms}` /
   `breeze-backup-simple-delete:{locator}:{unix-ms}` (freshness
   window 5 minutes). The first upload binds the slot to the proven
   public key; later writes must sign as that key. Download is
   unauthenticated BY DESIGN — the locator is the capability, and
   deriving it costs one 600k-iteration PBKDF2 per guess; the
   response includes the bound owner key and the client refuses a
   payload whose signing record does not match it, before writing
   anything. A wrong passphrase derives a different locator and is
   indistinguishable from a nonexistent account (404), so the
   endpoint is not an account-existence oracle.

**Threat note.** Weaker than §2b by construction, and the setup copy
says so: the phrase carries 256 bits and is never proved to a relay;
the simple mode's strength is exactly the passphrase's entropy,
rate-limited online by the per-guess PBKDF2 cost and the endpoint
rate limits. The placement's operator sees ciphertext, the owner
public key, blob size and update times — never plaintext, never the
passphrase, never the account name.

**Implemented and deployed** (worker endpoints + backup factory +
setup entries; drills in `tests/recovery-simple.test.js` — worker
opt-in/auth/TTL pins and a real client↔worker enroll → wipe → cold
restore round-trip).

## 3. Session establishment (X3DH → Double Ratchet)

- Initiator seeds the ratchet using `SPK_B` as the first DH-ratchet partner:
  `derived = HKDF(DH(rk_A, SPK_B), SK, 'ratchet', 64)`; sendChainKey = `derived[32:64]`.
- Responder holds `SPK_B` private as its initial ratchet key; the initiator's first
  message (carrying `rk_A`) triggers the matching DH step → responder's recv chain.
- **First-message ("prekey message") envelope:** the initiator's FIRST message is
  wrapped so the responder can derive `SK` before decrypting:
  `{ v:5, t:'pkm', ik:[IK_A], ek:[EK_A], opkId:<id|null>, [pqct:[ML-KEM ct]], msg:<ratchet JSON> }`.
  `pqct` is present only on a PQXDH-negotiated session (§2a).
  `opkId` identifies the consumed one-time pre-key (`null` when OPKs are exhausted).
  Every subsequent message is a plain ratchet message.

Impl: `initiatorSession/responderSession` + `dhRatchetStep`;
`buildPreKeyMessage`/`parsePreKeyMessage` for the first-message envelope (the single
source of truth for the v5 handshake header — the browser port calls these, never
hand-rolls the format). Tests (`tests/x3dh.test.js`): full bidirectional conversation
with direction-flipping DH ratchets; envelope round-trip, `opkId:null`, malformed
payload → null (no throw), and a full first-contact handshake (Alice wraps → Bob
unwraps → derives identical SK → decrypts).
**Implemented (module).**

## 4. Double Ratchet message format (1:1)

```
{ v:4, i:[iv], d:[ciphertext‖tag], rk:[ratchetPub], c:counter, cm:[keyCommitment] }
```
- Symmetric chain: `msgKey=HKDF(ck,0^32,'msg')`, `ck=HKDF(ck,0^32,'chain')`.
- Frame (inside AEAD): `[flags:1][len:2][data]`, padded to a size bucket (D02: 256 / 1024 / 4096 B, then multiples of 4096 — `_padBucketSize`). (`flags.bit0`=compressed.)
- DH ratchet step on new `rk`: resets **both** `Ns` and `Nr`.
- Replay: reject `c ≤ Nr` (unless a skipped key exists); dedup by msgId (first 8 ct bytes).
- Skipped keys: bounded (`MAX_SKIP`), reject gaps `> MAX_GAP`, **TTL-expired** (I7).
- Key commitment `cm = HKDF(msgKey,0^32,'breeze-commit',32)`, verified constant-time
  before trusting the AEAD (I16).

Impl: `ratchetEncrypt/ratchetDecrypt`. Tests: `tests/ratchet.test.js` (round-trip,
out-of-order, large-gap regression, replay, TTL expiry, commitment, N1 Nr-reset
regression, AEAD-auth-failure-does-not-desync).
**Implemented (module).** Security fix: state advance deferred until after AEAD
auth succeeds (injected message with corrupt ciphertext no longer desyncs chain).
Gap: `index.html` still emits/decrypts its own inline copy (see §8) and **lacks
the `Nr` reset** — see §9.

## 5. Group sender keys

**Deployment boundary:** the two-layer scheme below remains the reference experiment.
The browser now deploys the simpler, separately negotiated `BreezeGroupAuthor/v1`
Ed25519 identity signature via `src/app/group-author.js`. Its exact binary transcript,
published byte/signature vector, pinned-key authority, strict AND policy, durable replay
window, legacy label and rollout limits are specified in [GROUP_AUTHOR_SIG.md](GROUP_AUTHOR_SIG.md).
It signs the existing v3/v5 ciphertext string without changing Sender-Key KDFs; it is
not an implementation of the reference per-message/epoch signing-key ratchets below.

### Authenticated legacy-admission exception

`src/app/group-protection.js` keeps the sticky `ga-policy` strict floor intact and stores
anchor, sequence, exact authorized roster and the last 20 protection notices under
`identity/verify:group-protection:<groupId>` (covered by vault history encryption).
No relay field establishes authority. New E2EE invitations carry `protectionInvite`;
new share links carry that signed invitation as the explicit `invite` URL parameter.
The creator's Ed25519 key must match the local contact pin, establishing a missing pin
only through verified v5 prekeys. An already-existing group cannot appoint an admin by
receiving another invitation. Its user verifies a contact's both-key safety number and
explicitly confirms that contact as admin from the group screen instead.
An existing local creator can explicitly self-confirm after proving possession of its
local signing key. This is gated by the fresh locally stored `createdBy` creation record
and its own roster membership, never relay creator/admin fields; both record and keys
are rechecked after the default-cancel confirmation. Join/invitation ingress does not
copy relay creation roles. This does not waive other members' contact verification.

Ed25519 signs UTF-8 `BreezeGroupProtection/invite/v1:` followed by compact JSON of
`[groupId,adminEncryptionPub,adminSigningPub,name,roster]`. Roster controls sign the
domain `BreezeGroupProtection/roster/v1:` and JSON
`[groupId,adminEncryptionPub,adminSigningPub,positiveSequence,mode,roster]`.
Keys/signatures use canonical standard base64. The roster is sorted by full encryption
public key; entries contain `id,pubB64,name,caps` in that property order, unique keys,
64-character names, and sorted/deduplicated capability strings (20 of at most 32 chars).
IDs equal the first 12 public-key characters. Canonical transcripts are at most 60KB;
serialized control frames at most 65535 UTF-8 bytes. No Sender-Key KDF or primitive changes.

Controls use `{type:'group_protection',groupId,admin,ed,seq,mode,members,sig}` in the existing
E2EE `isProfile` channel. Unknown/legacy peers ignore them. Only the pinned admin may
authorize a greater sequence containing both itself and the receiver. Invalid signatures,
wrong groups/pins and stale sequences reject. An explicit default-cancel warning precedes
signing a legacy roster. `legacy` permits unsigned author messages only while the local
roster exactly matches the authorized roster; any mismatch stays strict. Authorization is
persisted before the roster so an interrupted update stays strict. Removing legacy members
via the admin flow signs `strict`; fresh authenticated capability proofs from all legacy
members can also tighten locally. Both transitions persist notices. This does not add roster
consensus, prevent relay withholding, or retrofit enforcement into old clients.
An approved roster containing a pre-v5 member rotates each upgraded sender's frozen
v5 chain into fresh v3 material at a greater epoch before distribution; it never reuses
a v5 chain as a legacy raw key. Signed-author restoration remains independent of v3/v5.

```
{ v:5, g:true, ep:epoch, c:counter, i:[iv], d:[ct‖tag], cm:[keyCommitment],
  s:[perMsgSig], es:[epochSig], spk:[perMsgPub], nsk:[nextPerMsgPub] }
```
- FS (I2): chain hash-ratchets per message; consumed chain dropped.
- PCS (I3): kick → `rotateEpoch` (fresh chain key, `epoch+1`) distributed to remaining
  members only; decrypt gates on `ep` (old/future epoch ⇒ reject).
- Auth (N2): **two-layer Ed25519 signatures** (partial AFKS):
  - `es` — epoch signature: long-lived per-epoch key signs `iv‖ct‖cm‖ep‖c‖spk‖nsk`.
    Lets the receiver authenticate the per-message key without tracking a ratchet
    chain, so out-of-order delivery works.
  - `s`  — per-message signature: fresh keypair used once then discarded, signs the
    same bytes. Forging requires both keys simultaneously — leaking either alone is
    insufficient. Both must verify before any key derivation (DoS guard).
  - `spk` / `nsk` — current and next per-message signing public keys, covered by both
    signatures to prevent key substitution.
- Carries `cm` (I16); bounded out-of-order recovery + replay reject.

**Sender-key distribution envelope:** when a member creates/rotates a sender key it
hands the RECEIVE half to each other member over the authenticated 1:1 channel via
`buildSenderKeyDistribution(senderKey)` → `{ v:5, t:'skd', ep, c, ck:[chainKey],
spk:[epochSignPub] }` and `parseSenderKeyDistribution(wire)` → a receiver key (same
shape as `receiverFrom`). Only the epoch sign PUBLIC key crosses the wire — never the
signing private or per-message keys. The current `counter` is included so a mid-stream
joiner cannot read earlier messages (forward secrecy); the `epoch` scopes the key to a
membership generation. Single source of truth for the browser port's `distributeSenderKey`.

Impl: `src/crypto/group.js`. Tests: `tests/group.test.js` (FS, epoch rotation,
kicked-member-blocked, replay, commitment, **forgery/tamper/stripped-es/stripped-s
reject**, out-of-order with two-layer sigs, AEAD-auth-failure-does-not-desync,
sender-key distribution round-trip + no-private-key-leak + FS-on-join + epoch scope).
**Implemented (module).** Security fix: chain advance deferred until after AEAD
auth succeeds (same injected-message desync fix as §4).
Gap: index.html/worker port (§8). Remaining N2 refinement: full per-message signing-
key ratchet (pure AFKS, Balbás et al.) requires either in-order delivery guarantee or
WebCrypto hierarchical key derivation — neither available; two-layer scheme is the
practical maximum with WebCrypto + arbitrary message ordering.

## 6. At-rest key protection (I4)

- Wrap private JWK: PBKDF2(≥600k, SHA-256) → AES-256-GCM. Record
  `{ v, kdf:'pbkdf2', hash, iter, salt, iv, ct }`.
- Migrate legacy `{ priv:jwk }` → `{ …, wrapped }` (plaintext removed), idempotent.
- No-passphrase default path preserved (opt-in app-lock).

- Load helpers: `isWrapped(record)` detects wrapped vs. legacy-plaintext records;
  `loadKey(record, passphrase?)` returns the JWK for either form (and **throws** when a
  wrapped record is loaded with no passphrase, so `loadIdentity` knows to prompt rather
  than silently treating a locked record as empty). Single source of truth for the §8 port.

Impl: `src/crypto/atrest.js`. Tests: `tests/atrest.test.js` (round-trip,
wrong-passphrase reject, tamper reject, fresh salt/iv, migration, ≥600k floor,
iter-DoS ceiling, isWrapped/loadKey detection + unwrap + prompt-throw).
**Implemented (module).** Gap: `index.html` `loadIdentity`/keystore migration (§8).

## 6a. Message franking — verifiable abuse reporting (I17)

- Sender draws a random opening `Kf` and computes `Cf = HMAC-SHA256(Kf, message)`.
  `Cf` is attached in the clear (relay records it at send time); `Kf` is sent
  **encrypted** inside the E2E payload (recipient-only).
- To report, the recipient reveals `(message, Kf)`; the relay checks
  `HMAC(Kf, message) == Cf` → proof the message was genuinely sent. No plaintext
  escrow; un-reported messages stay hidden (HMAC hiding under a secret key).
- **AMF sender binding (D08,** Tyagi et al. asymmetric message franking — the
  sender-binding half of the Hecate model): the sender's Ed25519 identity key
  signs `breeze-amf-v1:{frankId}:{Cf}` and the tag ships **inside** the E2E
  payload (recipient-only, like `Kf`), so the relay learns nothing new at
  send time and un-reported messages keep their deniability. The recipient
  verifies the tag at receipt against the commitment recomputed from the
  received plaintext — a mismatch drops the message's report affordance, so a
  sender who committed to a different message than the one delivered is
  caught immediately. At report time the relay re-verifies the tag against
  the claimed sender's registered `edIdentityKey`: a bound report attributes
  the message to that sender in the moderation record.

Impl: client core `src/crypto/franking.js` (`commit`/`verify`/`verifyReport` +
`amfSign`/`amfVerify`/`verifyAmfReport`) + **relay endpoints** `_worker.js`
`/api/abuse/record` (store `Cf`) and `/api/abuse/report` (verify revealed
`(message, Kf)` against the recorded `Cf`; verify the AMF tag when present).
Deployed client: inline `_frankKey`/`_frankCommit` with **derived** `Kf`
(HKDF from the message key — see CLAUDE.md for the divergence) + `signMessage`
tag as payload field `p.fs`.
Tests: `tests/franking.test.js` (core + AMF) + `tests/worker.test.js`
(end-to-end: client commitment → relay verifies; binding reject, unknown-id
404, no-overwrite, oversized-message + oversized-opening DoS guards; AMF
bound/unbound/legacy report verdicts).
**Implemented (core + relay + AMF sender binding).** Residual limits: a
hostile client can withhold the record or the tag — its messages then arrive
unreportable rather than forgeable; reports from pre-AMF clients remain
symmetric-only (content verified, sender unattributed).

## 6b. Safety number — out-of-band MITM verification (key fingerprint)

The deployed contact-verification display uses `src/app/safety-number.js`, importing
`src/crypto/fingerprint.js` directly as ESM (no inline copy). Both parties must advertise
`safety-number-v2` in their prekey capabilities. Opening comparison refreshes the peer
capability hint; missing/failed capability lookup selects legacy. V2 is display-only:
the existing `BreezeContactVerification` both-key binding and separate domain-separated
both-key comparison remain unchanged. Existing verified contacts stay verified.

The reference's default format version is 0 (distinct from the UI's “v2” generation).
Per party, `H₀ = uint16be(0) ‖ encryptionPublicKeyBytes ‖ UTF8(stableId)` is an
**unhashed** seed. Repeat `H = SHA-512(H ‖ encryptionPublicKeyBytes)` exactly 5200 times.
The stable identifier is the first 12 characters of that party's canonical base64
encryption public key, matching its existing Breeze contact ID. The first 30 hash bytes
yield six 5-digit chunks (each five-byte integer modulo 100000). Sort and concatenate
the two parties' 30-digit strings into twelve groups. The legacy display remains six
groups from the first 12 bytes of SHA-256 over sorted base64 encryption keys: **96 bits**,
not 40 bits. V2 is an enhancement, not remediation of a feasible legacy collision attack.

Comparison QRs use `breeze-verify:` plus compact JSON
`{v:1|2,number,bothKeys}`, containing the displayed number and the existing symmetric
both-key comparison. They are bounded to 512 characters and require canonical format,
known version and both comparisons to match. A version mismatch asks both users to use
the legacy display; it is not a key-change signal. V2 has an explicit legacy-display
button to handle stale/asymmetric capability hints without false MITM alarms.
Display capabilities are not trusted identity proofs; key verification still requires
an independent channel and the unchanged fresh-key/revision checks on confirmation.

The reference's `scannable/verifyScannable` raw 30-byte fingerprint codec remains
available but is **not** this application's QR wire format: application QRs also bind
the separate signing-key comparison. The v1 offline pairing invitation and nonce-bound
pairing comparison are unchanged for old strict parsers. After bootstrap the pairing
screen offers negotiated contact verification; without capability information it is legacy.
Tests cover reference vectors, deployed bridge parity, mixed-version symmetry,
versioned QR validation and preservation of both-key verification across upgrades.

## 6c. Call signalling (stage 5)

Call signalling (SDP offers/answers, ICE candidates) historically
crossed the relay in plaintext. Since stage 5 step 1 it is
end-to-end encrypted **by default** (`CONFIG.CALL_E2E_SIGNAL`):

- The wrap/unwrap lives in `src/app/call.js` (`createCallSignal`).
  When both sides advertise the `call-e2e` capability, signalling
  payloads travel inside the existing 1:1 Double Ratchet session —
  no new key material, no separate handshake.
- Negotiation is per-contact and downgrade-resistant: state is
  `capsKnown` (the peer advertises `call-e2e`) and `proven` (a
  wrapped payload from this peer has decrypted successfully).
  Plaintext signalling from a **proven** peer is discarded (a
  downgrade attempt); from an **unknown** peer it is accepted
  (the TOFU window is documented in the stage-5 plan notes).
- Group calls (step 2) reuse the same wrap per leg: control
  messages ride the group sender-key channel as `{gctl}`
  payloads, each media leg is a separate peer connection whose
  signalling room is `gcall:<groupId>:<a>:<b>`, and glare is
  resolved deterministically (the smaller member id's offer
  wins). Media itself is DTLS-SRTP by WebRTC, as usual.

## 7. Worker endpoints (security-relevant)

Covered by `tests/worker.test.js` (197 tests):
- Routing & validation, rate-limit 429, userId format check.
- Prekey: OTP consume-and-decrement, replenish hint (≤5 remaining), Ed25519
  SPK signature verify (PREKEY_SIG_INVALID on tamper), key-history audit log
  (I11 precursor: SHA-256 IK log, rollover detection on duplicate/change).
- Group: create/join/info (validation, idempotency), kick with epoch bump,
  NOT_MEMBER guard, I3 epoch gate, creator-only enforcement.
- Franking: record (no-overwrite), report (HMAC verify, FRANK_MISMATCH),
  frankId/message size limits.
- Sealed sender: queue+poll round-trip, ack deletion, dedup.
- Msg: store+poll, INVALID_TIMESTAMP, SELF_SEND, content-keyed dedup.
- Alias: PoW challenge-pub binding, difficulty-16 min, ALIAS_TAKEN, get.
- Dead Drop: one-time read-then-delete, collision, TTL clamping, size limits.
- Backup: upload/download round-trip, 5MB limit, 404 on missing.
- Signal relay: store/poll, filters own-signals, 50-msg cap.
- Presence: heartbeat + single/batch check, online counter.
- Push subscribe: trusted endpoint allow/deny.
- Push management: `/push/manage` is signed against `prekey-owner` pins. The transcript is
  `BreezePushManage/v1:` + JSON `[accountId, reader, action, target || '', id || '', ts, nonce]`.
  `list` is read-only; `revoke` and `revoke-device` add permanent tombstones. Requests require
  ±5-minute freshness and a 128-bit hex nonce; the ten-minute KV nonce record is best-effort
  duplicate rejection, while add-only tombstones make concurrent replays harmless.
  Subscription IDs are the first 128 SHA-256 bits of the endpoint, scoped to the signing identity.
  Listings expose only opaque labels/IDs, target identity, creation/last-registration times
  (unknown for unrefreshed legacy records) and revoked status, never endpoint or keys.
  Existing `BreezeDeviceBinding/v1` certificates and `BreezeDeviceConsent/v1` proofs authorize
  cross-device access, not unilateral legacy registry membership. Registration additionally signs
  `BreezePushAssociation/v1:` + JSON `[userId, ts, endpoint, p256dh || '', auth || '', binding.sig, binding.deviceSig]`.
  The Worker verifies both pinned keys, both proofs and current signed registry membership;
  unlink/checkpoint revocation tombstones only subscriptions with this consent-bound association.
  Associations are written separately from last-seen metadata, so concurrent legacy refreshes
  cannot erase device consent. Tombstones are separate from the expiring subscription array and cannot be overwritten by
  legacy registration or lost-write repair. Read errors suppress delivery. KV propagation permits
  generic content-free wakeups to certified subscriptions for about 60 seconds after revocation; this is not strong global
  consistency. Device-pair tombstones are permanent for that root/device identity; a new certificate
  cannot restore its push authority. Already submitted pushes cannot be recalled. Legacy Web Push payloads, encryption and APIs
  are unchanged; certified subscriptions' encrypted wakeups omit sender/contact/message metadata.
- Push encryption (C12): RFC 8291 round-trip decrypt, VAPID JWT ES256 verify.
- TURN credentials: missing-userId, openrelay fallback, HMAC, static.
**Implemented.** Gaps: §8.

## 8. Gaps — integration (needs browser / two-device validation)

> **Status update (2026-11-20, stage 7 step 2):** the wiring gaps
> below were resolved as the modules were deployed — X3DH v5,
> PQXDH, sender keys, at-rest wrapping, capability negotiation and
> the KT audit path all run in the shipped client today. The
> authoritative deployed-vs-reference map is the table in
> `CLAUDE.md`; inline↔reference parity is enforced by
> `tests/mirror-drift.test.js`. What genuinely remains open from
> this section is **real-device validation** (two physical
> devices, real networks), which no in-repo test can substitute.

These are **specified + implemented in modules but not yet wired into the live app**;
they change `index.html`/`_worker.js` runtime and must be validated in a browser:

- G1. Wire X3DH (§2/§3) into `index.html` session init (replace bare `DH(IK,IK)`).
- G2. ✅ **Worker side done**: `handlePreKeyUpload` now verifies `signedPreKeySig`
  against `edIdentityKey` (Ed25519) and rejects invalid signatures
  (`PREKEY_SIG_INVALID`), accepting unsigned bundles during the v4→v5 transition;
  fetch returns the ed identity key + sig. **Pending (client/browser)**: sign the
  SPK, persist SPK/OPK **private** keys, send `signedPreKeySig` + EdIK, and verify
  on the initiator side.
- G3. ✅ **Worker side done**: `/api/group/kick` bumps + returns `epoch`; create
  starts at 0; join/info surface the current `epoch` so members know to rotate.
  **Pending (client/browser)**: port `index.html` group functions onto
  `src/crypto/group.js` and rotate sender keys when the epoch advances.
- G4. Port `index.html` `encryptFor`/`decryptFrom` onto `src/crypto/ratchet.js`
  (single source of truth) — and drop pre-encryption compression (I15).
- G5. `loadIdentity`/keystore → `src/crypto/atrest.js` wrapping + migration (I4).

## 9. Gaps — not yet implemented (module-level)

- N1. **`index.html` DH-ratchet `Nr` reset bug.** This spec exercise found that
  `dhRatchetStep` in `index.html` (`sess.sendCounter = 0` only) does **not** reset
  the receive counter, so the first message of a new receiving chain can be
  misclassified as a replay. The module is fixed (§4); `index.html` is not — fix
  when porting (G4). **Real correctness bug.**
  **Update (2026-11-20):** the reference `dhRatchetStep` resets BOTH
  counters (see the comment in `src/crypto/ratchet.js`), and the
  deployed inline ratchet is held to the reference by
  `tests/mirror-drift.test.js`; the session vector
  (`tests/vectors/session-kat.json`) replays a full first-message
  exchange against the reference.
- N2. **Group per-message authentication** — ✅ implemented as two-layer Ed25519
  (epoch sig `es` + per-message sig `s`, §5). Partial AFKS: forging requires
  compromising both keys simultaneously; a leaked per-message key cannot forge other
  messages (epoch sig would fail) and vice versa. Pure per-message signing-key ratchet
  (full Balbás et al. AFKS) is not achievable with WebCrypto + arbitrary message
  ordering: out-of-order delivery requires the epoch sig to authenticate the per-message
  key, which necessitates a stable long-lived epoch key — i.e. the two-layer design.
- N3. **Protocol-version negotiation** v4↔v5 — ✅ implemented in
  `src/crypto/negotiate.js` (`advertise`/`parsePeerCaps`/`negotiate`, 12 tests).
  ✅ **Worker side done**: `handlePreKeyUpload` now persists `caps` from the bundle
  (sanitized: each string capped at 32 chars, array capped at 20 entries); `caps` is
  returned on fetch so the initiator can call `parsePeerCaps(bundle)` and `negotiate()`
  to select v4 vs v5 path. Pending: wire `advertise()` into presence/bundle in
  `index.html` and call `negotiate()` before session init.
- N4. **Franking core** (I17) — ✅ implemented (§6a), including the AMF
  sender-binding (D08: Ed25519 tag over the commitment, recipient-checked at
  receipt, relay-re-verified at report) and the relay record/report
  endpoints (§8). Remaining: none structural — the hostile-client
  withholding residual is documented in §6a.
  **PQXDH** (I8) — ✅ implemented and deployed (§2a; stage 3, on by
  default since step 6 — the vetted-ML-KEM premise was met by the pinned
  pure-JS @noble/post-quantum, ACVP-verified, not WASM). **PQ ratchet**
  (I9, SPQR-class per-message PQ ratcheting) — still backlog, a separate
  decision with its own plan.

- N5. **Key transparency** (I11) — ✅ `src/crypto/ktlog.js` module done with full
  hash-chained log (`chainHash`/`appendChainEntry`/`verifyChain`, 34 tests). Each
  prekey-history entry now carries `c = SHA-256(prevC ‖ h)` binding it to its
  predecessor; `verifyChain` detects gaps/tampering; legacy entries without `c` are
  skipped (backward-compatible transition). Worker `handlePreKeyUpload` computes and
  stores chain hashes. Pending: `index.html` rollover-detection wiring (§8 I11 runbook).

- N6. **RFC 8291 push encryption** (C12) — ✅ `encryptPushPayload` + `buildVapidJwt`
  implemented in `_worker.js`; `sendPushToUser` now fully encrypts. 15 tests
  including round-trip decrypt + ES256 signature verify (`tests/push.test.js`).

- N7. **PoW challenge/solve/verify** — ✅ `src/crypto/pow.js`
  (`makeChallengeString`/`solve`/`verify`, 19 tests). Freshness check: optional
  `{ maxAge, now }` parameter rejects tokens older than `maxAge` ms with
  `POW_EXPIRED`, preventing indefinite replay of a solved token.

## Test status

As of 2026-11-20: **117 test files / 1,958 tests, all passing**
(`npm test`), `validate.sh` PASSED. The counts grow with every
stage; treat any older per-suite numbers in git history as
historical. Published vectors live in `tests/vectors/`:
ML-KEM-768 ACVP (`mlkem768-acvp.json`), rendezvous codes
(`rendezvous-codes.json`), and a full X3DH→Double-Ratchet
session vector with test-only keys (`session-kat.json`, replayed
by `tests/session-vectors.test.js`, generated by
`tools/gen-session-vectors.mjs`). Primitive known answers
(HKDF / AES-GCM / X25519) are in `tests/kat.test.js`. See
`docs/AUDIT.md` for the auditor's map of what runs where.

## Application expiry-v1

Only when all destinations advertise `expiry-v1`, timed content before existing encryption is
`\\u001eBreezeExpiry/1\\n` followed by JSON `{v:1,body,kind,ts,msgId,disappearAt}`.
Kinds are text/file/voice/manifest. The ID ends in `:ts`; inner ts equals envelope ts; the
positive safe-integer deadline is send time plus 30s/5min/1h/24h. Invalid or expired inner
metadata rejects. Inner expiry overrides all outer expiry hints. Group author transcripts
are unchanged and sign the resulting ciphertext. Legacy/mixed recipients receive plain
legacy content with an outer deadline and explicit best-effort disclosure.

Timed binary file IDs start with ea01; a ratchet-encrypted manifest body binds fileId,
size, name, MIME and SHA-256 digest to this expiry record and sender session. The existing
DC acknowledgement confirms manifest acceptance before chunks are sent. Unknown timed
chunks are dropped. Chunks are bounded by FILE_MAX/CHUNK_SIZE and completion rechecks the
digest and deadline. No cryptographic primitive, schema or Worker API changes.
