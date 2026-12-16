# Security Policy

## Offline outbox

Queued direct-message text, metadata and cached envelopes use the account's existing
vault-aware IndexedDB settings storage. A socket write is not delivery: removal requires
the peer's direct storage acknowledgement or a successful `/sealed/send` deposit. Deposits
are shown as deposited, never delivered. The outbox owns its retries (no parallel relay
retry entry), retaining ciphertext and the original message ID and disappearing deadline.
Five attempts use 5/10/20/40-second bounded backoff; terminal failures remain available
through the existing retry affordance. Reload preserves attempt counts and retry times;
closed/suspended apps cannot run retries. Entries older than seven days fail visibly,
and disappearing content is discarded once expired. Receiver deduplication remains by
message ID; persisted duplicates can be acknowledged again after a lost acknowledgement.
This is at-least-once handoff, not a guarantee a relay will retain or deliver its deposit.

## Disappearing content

The chat timer is a vault-covered, local outgoing default on the contact record. It affects
future sends on this account/device only; it is not an agreement with the peer and is not
synchronized to linked devices. Text, group text, files and voice attachments share an
absolute send-time deadline. Retry, fallback, fanout, reload and restore do not restart it.
With `expiry-v1` on every destination, deadline, send time, message ID and content kind
are inside authenticated encrypted content. Outer expiry cannot remove or extend it.
Unknown/legacy destinations are disclosed as best effort and use the old content format;
capability discovery is relay-assisted, not downgrade-proof. No remote-erasure promise is made.
Timed binary transfers require a ratchet-authenticated manifest and acknowledgement before
any chunks; the manifest binds sender session, file ID, size, name, MIME, digest and deadline.
Unknown timed chunks are dropped rather than buffered. Partial transfers are bounded and
expire. Unsupported binary delivery can use a capped, timed encrypted relay file, otherwise
it fails visibly without disabling the timer. Group-author signatures cover ciphertext unchanged.

Direct binary attachments persist base64 bytes in the same message `fileData` records as
relay attachments, not transient blob URLs. The existing 50 MiB direct and capped relay/
group transfer limits remain; render-time decoding is bounded by the direct limit.
Vault history encrypts the complete record, including file bytes, while enabled. Without
the vault, file bytes have the same local-storage exposure as relay attachments (message
body encryption alone does not cover `fileData`). Reopening recreates owned blob URLs;
leaving the conversation revokes them. Already-lost blob-only attachments cannot be recovered.

Expired records are filtered before display/search/export/history import. The vault-aware
sweep deletes persisted content and reply/last-message excerpts and releases owned URLs,
lightboxes and buffers. Disk deletion waits for unlock; power saving/suspension can delay
physical cleanup until execution resumes. Unsent drafts and unsent file previews have no
timer. Authenticated vault backups verify inventories before filtering and rebuilding them;
legacy imports also skip expired messages. Existing immutable backups, downloaded files,
OS/browser caches, recipients’ captures and malicious clients cannot be remotely erased.
Quarantined request ciphertext is not decrypted until acceptance; its authenticated deadline
is enforced then, not interpreted from unauthenticated outer hints.


## Notification privacy

Foreground messages, group mentions and calls default to a generic Breeze / New
message notification, without names or previews. Settings can opt into names or
names with previews. Message requests and a blocked vault always force generic
content, regardless of that preference; vault quiescing also closes notifications
created by the current page. Background push remains generic in every mode.
The tab title and application badge contain only Breeze and/or unread counts,
never account or contact names. Notification tags, routing data, timing and unread
counts are not hidden. Opted-in content may remain in OS notification history:
closing a notification cannot reliably erase content already observed or retained
by the OS. The origin-wide `brz-notification-privacy` preference is intentionally
plaintext and non-sensitive, including while the vault is locked. It stores only
`generic`, `name` or `preview`, never message contents or names.

## Lookalike display names

The deployed `src/app/lookalike-names.js` warns locally when a contact's name,
distributed profile name or alias resembles another contact or group member.
It compares NFKC/case/whitespace variants and a compact Latin/Greek/Cyrillic
confusable skeleton. The mapping subset is adapted from
https://www.unicode.org/Public/security/16.0.0/confusables.txt (Unicode License
v3, included in docs/UNICODE-LICENSE.txt), with additional visual heuristics
(i/l/1, 0/o, rn/m, vv/w and Latin accent folding). It is not a complete UTS #39
implementation and appearance varies by font. Indexed skeleton/deletion keys
avoid an all-pairs edit-distance scan on each list render.

One insertion, deletion or substitution is warned for ASCII-letter skeletons
of 4–12 characters; shorter names, numbers and non-Latin scripts get exact
skeleton matching only. Japanese Han/kana combinations and Latin mixed with
Han/kana are not inherently suspicious. Japanese names differing by one kanji
are not fuzzy-matched. Latin/Greek/Cyrillic mixtures and hidden/control
characters also warn without a matching contact. Identical IDs/full public
keys never collide with themselves. Generic Contact/Unknown placeholders are
excluded from similarity matching; ordinary people sharing a real name may
still warn. Warnings are advisory: verify full fingerprints over a trusted,
independent channel; a matching name, alias or short ID proves no identity.

Add via link/alias shows a confirmation naming up to three existing contacts
and their IDs. Incoming first contacts are never blocked by a confirmation:
they receive a toast and persistent derived list/header warnings. Group
headers, /members, mentions and message sender labels use safe names; group
headers/member and sender labels warn about collisions. Name/profile/alias
changes and reload recompute warnings from local records, not a relay verdict.
No acknowledgement or trust override is persisted, no names are sent out for
analysis, and no wire/signature format or stored original name is rewritten.
Displayed names strip Unicode Default_Ignorable_Code_Point and C0/C1 controls,
including bidi overrides/isolation, zero-width characters and variation
selectors. This can simplify legitimate emoji/joining forms; raw names remain
available in backups. This protection is not a general sanitizer for message
bodies, file names, imported HTML or OS push payloads.

Full confusable data, language-specific fuzzy matching, font analysis,
cross-device trust/override sync and OS push-name handling are deferred.

## Account activity and new-device alerts

### Authenticated device-key linking (first slice)

For an authenticated root signing pin, keep both devices under your control:
run `/link keys` on the secondary, transfer its entire offer directly to the
primary using `/link <offer>`, then transfer the primary's entire certificate back
to the same secondary using `/linkto <certificate>`. Do not accept either token
from an untrusted relay or another person. The physical transfer of the certificate
authenticates the root signing key; its self-signature alone does not establish trust.
The certificate binds the root encryption/signing keys, secondary encryption/signing
keys, outstanding random challenge and issuance time. Malformed/forged certificates,
wrong device keys, consumed challenges, changed authenticated root pins and signed
registries predating issuance or omitting either device are rejected.

Protected records use `identity:verify:device-link` and
`identity:verify:device-binding:<full-device-key>`, covered by the existing key vault's
`verify:` policy without depending on the full-history vault. The public legacy
`identity:account` record remains a role cache; it is not the authenticated binding.
Without the vault, local storage tampering remains outside this protection.
Boot/reload checks independently verify public binding metadata with the local root
pin and show persistent binding/removal alerts in the existing review and `/security`
surfaces. Relay stripping cannot erase an already observed binding. Relays can still
withhold updates, replay an old view to an observer without a newer checkpoint, or
suppress all independent paths. A certificate is proof of issuance, not freshness.

**Effective revocation is opt-in and evidence-dependent.** Upgraded peers exchange
root-signed monotonic checkpoints and device signing consent inside existing E2EE
messages. Once observed, revoked certified keys cannot start/use 1:1 sessions or
send group messages, even if a previously associated sender omits its root claim.
Unlink rotates local group Sender Keys and excludes revoked mailboxes; other group
senders rotate when their own clients learn the signed revocation. Certified linked
devices can send strict signed-author group messages. Legacy raw `/link`/`/linkto`
remains compatible, including relay-assisted first-link signing-key TOFU; physically
carrying only the root encryption key does not authenticate its signing key.
An authenticated certificate link cannot be downgraded through the raw-key path.
See [the transcript specification](docs/CRYPTO-SPEC.md#opt-in-device-key-linking-v1-first-slice).

Checkpoint state, heads, consents and observed device ownership use vault-covered
`identity:verify:*` records. The authenticated root pin must already come from the
direct linking ceremony or an existing root contact. Another root cannot globally
revoke a standalone contact using only a forwarded certificate: ownership is learned
from the device's authenticated encryption channel. Independently accepted legacy
keys that have never established that association remain independent identities.
Without Web Locks no capability is advertised or new checkpoints issued; legacy
non-strict messaging continues, while authenticated linking and strict device
signing remain unavailable. Previously learned revocations are not forgotten.
Automatic checkpoint broadcasts do not initiate unconfirmed 1:1 sessions, except
from a root to its own devices. Other unready targets receive authority metadata
on subsequent normal E2EE traffic instead; both ends starting first-message
ratchets at linking would otherwise strand Sender Key delivery.

This is not immediate global consensus. A relay can suppress every new ciphertext,
and offline peers or peers with no authenticated root pin cannot enforce an unseen
revocation. Signed heads and shared-group checkpoint gossip expose stale/withheld
views only after an independent authenticated path delivers newer evidence. Bounded
gossip can temporarily deliver a head before its full checkpoint, intentionally
pausing device traffic rather than guessing freshness. Legacy peers ignore this
protocol. New root-signed evidence cannot erase prior plaintext, invalidate copied
root keys or protect a compromised browser/root. Push revocation is a separate relay-side control described below.
Checkpoint history is bounded to 256 tombstoned keys; exhausting it requires moving
to a fresh identity, not silently dropping old revocations. A crash/network failure
after local unlink commits can leave the relay registry stale; local/peer enforcement
uses the committed checkpoint and subsequent sends retry key distribution/gossip.

The deployed `src/app/device-alerts.js` verifies the existing root-signed device registry,
persists its own-account high-water revision and device list, and records previously unseen
linked keys and alerts in one local IndexedDB transaction. Stale own-account registries cannot
replace that baseline. First discovery of an existing link is labeled **previously unseen**,
not proof that the device was just created. The signed registry revision supplies the time;
device names are not authenticated by this protocol and are deliberately not displayed.
The persistent banner has explicit, local-only acknowledgement and a review/unlink action.
`/security` retains the device list and acknowledged activity. These public-key/activity
records live in the account's plaintext `settings` store, contain no private keys or push
endpoints, and are not tamper-resistant against a compromised browser or local database.

`POST /account/activity` is rate-limited to 30 requests/IP/minute. Upgraded clients sign
`BreezeAccountActivity/v1:` plus JSON `[userId,pub,ed,kind,id,ts]` using their own Ed25519 key.
`kind` is `session` or `push`; the installation ID is random, origin-wide and stable across
reloads; the push ID is SHA-256 of endpoint and p256dh, never the endpoint/auth secret itself.
The Worker checks the registered owner and a five-minute timestamp window. Each claim has
an independent KV slot (no shared append race), preserves its first signed timestamp, and
expires after 90 days without refresh. Session claims refresh on checks; push claims refresh
when that browser successfully registers its subscription on the serving relay. A read needs
the owner's signature over `breeze-activity-read:readerId:ts`, or a signed, currently linked
reader with its own owner proof. Clients independently verify every returned claim against
their local own/root signing pin, never a key returned with the claim. Own installation and
locally announced push rotations do not alert that installation. A fresh browser restoring
the same identity announces a new installation and alerts existing upgraded installations.

Checks run at boot and once/minute while the messenger is running, including follower tabs.
Background/browser suspension, offline devices and closed apps delay detection until resume
or next boot; this is not an OS push alert. Unavailable/unsupported/incomplete activity reads
show an explicit warning rather than a clean bill of health. Reads are bounded at 64 slots;
truncation is reported as incomplete, not silently accepted as complete. High device churn
requires review; a complete account-wide historical log and pagination are deferred.

The no-OTP `/prekey/status` now includes the public identity/signing keys (or null). Clients
compare them against live local keys/pinned root keys, including missing signing keys. Normal
SPK/OTP/PQ refresh and reload do not change that comparison. **A relay key discrepancy is an
unverified relay report, visibly labeled separately**, not authenticated evidence that a new
device obtained private keys. A malicious relay can fabricate this warning, just as it can
return a bogus prekey bundle; no signature by the old account key exists for an unauthorized
overwrite. The client never adopts the returned keys or clears a persisted warning on a
subsequent matching response.

### Remaining suppression and revocation limits

The relay cannot forge a linked-device or installation/push claim without the locally pinned
signing key. A thief holding that key can sign claims. KV is eventually consistent; responses
can lag. The relay can withhold new signed registries/events, return only an older valid list,
lie about completeness, or return matching keys in status while serving other keys to peers.
The local registry high-water mark detects rollback only after a newer revision was observed;
it is not global consensus or protection against indefinite omission of a not-yet-seen event.
An explicit unavailable warning catches errors, not a relay plausibly serving a stale subset.
There is no independent witness, guaranteed push wakeup, or cross-relay activity
aggregation. Device-authority gossip covers signed checkpoints, not all installation
or push activity. The activity service covers the serving relay; other home relays can be hidden.

Only upgraded, **cooperating** clients announce sessions/restores and push registrations.
Linked secondaries additionally need a locally pinned root signing key (`account.rootEd`
or the root contact's `sigPub`). The existing link protocol does not always establish that
pin: old `/linkto` reads `rootEd` although old registries do not include it. We do not invent
a signing pin from relay data. Such secondaries show checking-unavailable and cannot verify
root-account events until they have a trusted local pin. Repairing that bootstrap with an
out-of-band authenticated signing-key binding is deferred, not papered over with relay TOFU.
There is no trustworthy browser/session identifier in the old prekey or push protocols.
An old or malicious client using copied keys can omit the new announcement entirely; its
normal prekey upload/refresh is intentionally not treated as a new device (that would flag
ordinary rotation). Likewise, an old relay cannot supply the new activity/status fields.
This feature is detection with explicit limits, not remote session invalidation or an
anti-takeover guarantee. For legacy peers `/unlink` only stops linked-device fan-out;
it cannot invalidate copied identity keys. Subscription revocation is separate from key revocation.
The review dialog explains the boundary and recommends moving to a fresh identity and notifying
contacts after identity theft. Per-session tokens remain deferred. Certified device signing keys
and checkpoint-based revocation are described above.

### Push-subscription review and revocation

`/devices` and the security-alert review dialog list opaque subscription labels, creation
and last-seen times (last successful registration, not a delivery/read receipt). Records
predating this feature show unknown times until re-registration. Listing requires a signature
against the account signing pin and does not mutate state; endpoints and subscription keys
are never returned. Account devices may read the list with a valid certificate, device
consent proof and current signed registry membership. The root may revoke any subscription
in that account; an uncertified/legacy identity can manage only its own subscriptions.

Cross-identity authority requires the existing root-signed device certificate **and** the
device's countersigned consent, plus a registration signature binding the endpoint, keys,
certificate and consent. Unilateral registry membership grants no push-revocation authority.
Unlink and signed device checkpoint revocation tombstone only consent-bound subscriptions.
Registration refresh after certified linking establishes this association. Unsupported or
uncooperating legacy devices retain the old subscribe/unsubscribe behavior and are not
retroactively assigned to a root by relay data.

Revocations only add durable per-endpoint and account/device-pair tombstones; they never clear them.
Re-registering, replaying old requests, concurrent array writes and unlink/relink cannot
restore a tombstoned subscription. A device unlinked from an account needs a fresh device
identity for push under that account; a new certificate cannot clear the pair's tombstone.
Pair tombstones affect only subscriptions with valid device consent to that account, never
uncertified subscriptions or subscriptions bound to a different root. Management signatures bind action, account, target,
subscription, timestamp (±5 minutes) and a random nonce. KV nonces reject observed duplicates
on a best-effort basis, not as an atomic global replay ledger: concurrent replays remain
harmless, idempotent additions. Tombstones intentionally outlive subscription expiry and
account deletion; they hold only opaque subscription/account/device IDs, not endpoints or push keys.

**KV propagation may let a revoked subscription receive generic, content-free wakeups for
up to about 60 seconds for certified subscriptions.** This is not an immediate-consensus guarantee; already submitted
pushes cannot be recalled. Delivery checks tombstones separately from the subscription
array and fails closed on state-read errors. Certified subscriptions receive only generic Breeze
wakeup text, never sender/contact/message metadata. Legacy push payloads, encryption and
subscription APIs are unchanged; their previous notification metadata may remain visible
during the same propagation window. The relay/push service
still learns endpoint and timing, and a malicious relay can ignore this policy or withhold
listing records. A copied root signing key can create new subscriptions and cannot be
remotely invalidated by this feature. Review applies to the serving relay; other home relays
must be reviewed separately.

## Persisted contact verification

`/verify` can record an explicit comparison of the new **both-key** safety number.
The encryption-only display negotiates `safety-number-v2` through prekey capabilities:
both supporting clients use the single-sourced 5200-round SHA-512, identifier-bound
60-digit reference. Otherwise the unchanged 96-bit legacy number is shown. Missing or
unavailable capabilities select legacy; opening comparison refreshes the peer hint.
Capabilities are display hints, not identity authentication. Differing/stale hints never
invalidate a verification record: versions are labeled, v2 offers a legacy comparison
button, and a QR version mismatch requests a common legacy display, not a MITM alarm.
The additional both-key comparison uses
SHA-256 over a versioned, domain-separated canonical array of both participants'
full encryption and Ed25519 public pins, sorted lexicographically. Both clients
must support this display. A missing signing pin cannot be confirmed.

New `breeze-verify:` QR payloads explicitly bind display version, the displayed number
and the separate both-key comparison. Scanning requires all three to match before the
normal fresh-key/revision-checked verification write. Invalid or mismatched codes do not
mark a contact verified or invalidate existing verification. These are local comparison
codes, never links to navigate. The existing v1 in-person invitation QR, strict capability
allowlist and nonce-bound pairing number remain byte-compatible. After that bootstrap a
Safety Number button opens negotiated contact verification; offline peers remain legacy
until capability information is available. Display changes never alter stored both-key pins.

Account-local `identity:verify:<contact id>` records bind the full encryption and
signing pins with SHA-256 (`BreezeContactVerification`, version 1), timestamp and
method. They and the one-time `verify:policy` migration marker are vault-protected,
included in its authenticated inventory/migration/backups. With the vault disabled
they have the same trusted-local-storage boundary as other unwrapped identity rows.
Contact names, roster metadata and audit entries remain outside the vault; their
presence is not evidence of verification. No verification assertion is sent on wire.

Key replacement **or disappearance**, rejected bundle/message/SDP key mismatches,
and KT rolled/tampered verdicts invalidate verification before normal send gates.
Invalidation is sticky even if the old keys return, is audited, and renders a
persistent contact/header warning. Re-confirmation binds the current pins, never
an incoming candidate key. A comparison opened before an invalidation cannot
confirm stale state. Group member badges use the same records and require both
member pins; missing roster pins are not silently recovered from a direct contact.
An incomplete legacy roster shows unverified without treating absent roster metadata
as removal of a direct contact's pin. Actual contact writes detect replacement/removal
even before first verification; establishing the first signing pin remains normal TOFU.
The verification module is mandatory at boot, and verification-record read/write
failures reject rather than silently bypassing strict policy.

Strict mode defaults on, but blocks only after a key-change warning, not merely
because a new contact has never been verified. It gates message encryption, normal
send actions, file chunks, relay/retry/outbox sends, and groups containing an affected
strict contact. `/verify` can disable strict mode without clearing the warning.
Already transmitted data cannot be recalled; there is no claim to revoke previously
shared group keys. Previously blocked outbox/retry work may resume after confirmation.

Explicit in-person pairing confirmation automatically records verification. **Once
per upgraded account**, existing local `offlineVerified` confirmations whose stored
remote pins match the contact are imported. This deliberately trusts the pre-upgrade
local confirmation baseline, not a new cryptographic proof that a human compared
numbers. The protected migration marker is written first, so later plaintext imports
cannot repeat this trust upgrade. A crash midway can leave some old pairings unverified
and requiring manual confirmation; it cannot silently verify later imported flags.

Verification is device/account local. A wholly new identity/contact ID does not
inherit it. Cross-device verification sync, duplicate/lookalike-name detection and
new-device alerts are deferred; this is not an identity-continuity or wire change.

## Origin-wide vault: keys, history and browser metadata

`/vault enable` (also `/keywrap`) replaces the old per-slot passphrase wrapping.
Use a **separate strong passphrase, at least 12 characters**, not the `/lock` UI
password. `/vault lock` locks all accounts and tabs; `/vault password` authenticates
and changes that passphrase; `/vault disable` authenticates before removing protection.
Disable must finish before `/wipe`, account deletion or reset can erase protected keys.
The `/lock` action uses the vault lock when the vault is enabled.

Vault-only installations auto-lock after **10 minutes of inactivity** without a
legacy `/lock` password. Settings → Privacy → Vault auto-lock changes the shared
timeout (or explicitly turns it off). This non-sensitive plaintext preference
applies to every account and tab on this origin. Pointer, keyboard,
touch, wheel and mouse activity in any unlocked tab reset the shared deadline.
Expiry uses the same origin-wide vault freeze: transports/crypto stop, pending
work is cancelled, decrypted caches are cleared, and tabs reload into the existing
pre-boot vault unlock gate. Account switching disposes the previous idle tracker.
The legacy `/lock idle` and `/lock auto` settings remain separate and opt-in when
the vault is off; they do not disable the vault default.

Idle checks follow power-mode timer floors (one minute in saver, ten in emergency),
so locking can be delayed by that floor. Browser/OS suspension can delay timers
indefinitely; focus, visibility restoration and overdue local input also check
the deadline on resume. This is not an OS screen lock and cannot erase already
displayed pixels or protect a suspended process before it resumes.

Every record in each account's `identity`, `contacts`, `messages`, `settings`,
`audit` and `calls` stores is encrypted, including file bodies, previews, contact
and message identifiers, timestamps, verification records and the legacy `msgkey`.
Primary keys are random opaque identifiers; the authenticated inventory and index
fields are encrypted too. Reads emulate indexes over unlocked memory; list previews,
history and search cannot open before the pre-boot unlock gate. There is no plaintext
fallback in the mandatory history adapter. Legacy body encryption still operates
independently (including its vault-off failure behavior), but its key and every
message record always remain inside the vault envelope while enabled.

Drafts and all application `localStorage` / `sessionStorage` values are encrypted
as separate authenticated local/tab snapshots. The only plaintext exceptions are
`brz-theme`, `brz-consent`, `brz-lang`, `brz-notification-privacy` and the idle timeout `brz-vault-idle-lock`; account names, active-account IDs, lock
hashes, retry queues, shared text, diagnostic counters and future private settings
are not exceptions. Synchronous application storage calls use an unlocked memory
view and queue encrypted writes, serialized across tabs with Web Locks. Pending
writes are drained before migration/lock; persistence failures block operations and
reload, never write plaintext. Abrupt browser termination can lose pending async
browser-storage updates. Session values belong to the current tab; a new tab starts
with an empty session snapshot. Other tabs' transient session data is not backed up.

A random 256-bit data key is AES-256-GCM wrapped under PBKDF2-SHA256 (600,000
iterations, random 128-bit salt). Only the non-extractable unlocked data key is
retained by the vault. Each record has a fresh 96-bit IV and authenticated context
binding format version, vault ID, account database, store and exact record key.
An explicit tagged codec preserves ArrayBuffers and typed-array byte ranges; unknown
tags, malformed values, substituted records and plaintext protected rows are rejected.
An authenticated per-store inventory detects missing or substituted records at boot.
Password change atomically rewraps only the data key in the control database; it
does not rewrite protected records. No passphrase or unlocked data key is persisted.

Web Locks freeze participating tabs; BroadcastChannel forces quiesce and reload.
Timers, transport sends and network writes stop, DataChannels/WebSockets/calls close,
the crypto worker terminates, browser/history caches and visible conversation data
are cleared, and a generation guard rejects late crypto/cache results.
Reload enters a modal **pre-boot** unlock gate before identity/session initialization.
Locked pages do not decrypt, ACK, send or process quick replies. Web Push is generic
and has no reply/read actions whenever the vault is enabled, even in unlocked tabs.
Disappearing-message cleanup defers while locked and resumes after unlock; it does
not decrypt or delete unauthenticated encrypted rows in the background. Retention
deadlines are therefore not guarantees of deletion while the app is locked or closed.

Migration first freezes writers and stages encrypted rows in a durable origin journal
(`breeze-vault`). The phase, account list, restore index and staged-slot inventories
are authenticated under the data key, preventing journal truncation or phase substitution.
Each account then commits all stores plus its authenticated inventory in one atomic
transaction. Browser-storage snapshots share the authenticated durable journal;
their idempotent commit completes before the ready marker. Boot remains blocked
until *all* accounts and browser storage finish. Interrupted enable/disable/restore
resumes after authentication, including crashes after account commit but before
browser-storage commit. Existing key-only vaults upgrade at this gate. Old `/keywrap`
records are migration input, including unwrapping the legacy history key. Authenticated
disable returns the full records and browser settings to vault-off storage. No
IndexedDB version bump is used: `historyV: 2` and `storageV: 1` gate record formats.
Old clients cannot read this format and must be upgraded; they are not safe writers.
Close older tabs before enabling: known legacy leader tabs block
migration. Old client code, malicious same-origin code, disk rollback, browser bugs,
extensions and XSS are **not** a security boundary this vault can enforce against.

Vault file backups contain only encrypted snapshots of all account stores and this
tab's browser metadata/drafts, plus the wrapped-key envelope. Chat/HTML/GDPR exports
produce the ciphertext vault backup instead of plaintext while enabled; attachment
downloads, cloud/automatic/simple/recovery-kit exports and legacy imports are denied.
Restore requires the vault passphrase and empty account
databases on a fresh origin/profile; corrupt backups are rejected before writes.
Disposable identities refuse export. Preserve the existing recovery phrase and a vault backup
before enabling. If the vault passphrase is lost, use the existing phrase/restore path
on a fresh installation to recover the identity; **old sessions cannot be recovered**.
Authentication cannot be bypassed by `/lock reset`.

Plaintext origin metadata still reveals database names/schema, store/record counts,
ciphertext sizes and the appearance/consent/idle-timeout exceptions. This is not full-device
encryption: it cannot erase old plaintext from browser backups, storage free pages,
previous exports, the clipboard or OS notifications already delivered. Vault-off
behavior is unchanged. Large accounts use memory for decrypted indexed reads; the
10k-message browser regression records migration, scan and cold-read timings.

Deferred: platform keystores/biometrics, encrypted cloud
vault synchronization, rollback-resistant external checkpoints and in-place backup merging.
There is no protection against an attacker executing JavaScript while unlocked,
nor a guarantee that a garbage-collected browser erases every old key copy from RAM.

## Reporting a Vulnerability

If you discover a security vulnerability in Breeze, please report it responsibly.

**DO NOT** create a public GitHub issue for security vulnerabilities.

Instead, please use [GitHub Security Advisories](https://github.com/shizukutanaka/Breeze/security/advisories/new) to report privately.

### What to Include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (optional)

### Response Timeline

- **Acknowledgment:** Within 48 hours
- **Assessment:** Within 7 days
- **Fix:** Within 30 days for critical issues

## Threat Model & Limitations

### Message requests and stranger quarantine

Unknown direct senders are gated before message decryption, session creation, file/media handling, link rendering, receipts and call ringing. Their ciphertext envelopes live in `settings:requests:v1`, not the message/contact stores. The Requests view survives reloads. Names and ID prefixes are unverified labels, not authentication. Accept atomically creates the contact and then replays the queue through the normal receive checks; interrupted replay resumes on reload with ordinary message deduplication. Explicit contact addition and confirmed offline pairing also authorize queued traffic. Joined-group members and authenticated linked-device fan-out retain their existing authorization checks; a stranger cannot bypass quarantine merely by setting a group or self-sync flag.

Limits per account: 20 senders, 20 envelopes per sender, 100 total envelopes, 2 MiB of serialized envelopes total, 128 KiB per envelope, and seven days from a request's first arrival (`MS.DAY`). Excess input is dropped, not decrypted. Expiry is enforced on subsequent access, including boot, not while the app is closed. Delete forgets the queue but permits a later request. Block persists the full identity key, forgets its queue and silently drops future application messages. Up to 1,000 blocks are retained; at capacity a new block fails visibly rather than evicting an old block. Unblock is explicit. Quarantine envelopes are ciphertext; sender keys/names/timestamps and blocks remain plaintext metadata when the vault is off. The full-history vault encrypts these records with the other account stores when enabled. Clearing browser data or restoring an older account backup can erase this local policy. Web Locks are required for serialized acceptance/replay across tabs; unsupported replay fails closed.

Unaccepted contacts have no conversation, so typing, read and application-delivery receipts are not emitted. Relay mailbox consumption/ACKs, prekey publication and sealed-envelope opening remain necessary transport operations; sender metadata inside a sealed envelope is opened to decide admission, but its message payload is not decrypted. A relay can still observe recipient availability, polling and timing. An additive, signed `privatePresence` flag keeps public single/batch presence queries offline while retaining account-clone detection and alias renewal. Legacy clients/relays may still publish presence; a new client's signed private heartbeat is rejected by an old relay rather than downgraded to public. Existing public presence may remain visible until that relay's freshness window expires. No new endpoint is introduced.

Foreground request notifications are generic. Background pushes have no trustworthy sender classification (especially sealed pushes), so **all** push notifications use generic EN/JA text, no relay-supplied title/body/link and no quick-reply/read actions. This intentionally also limits notifications for accepted contacts; a blocked sealed push may still produce a generic wake notification, but its application message is dropped. Retained notification actions from older installations are ignored unless they resolve to an existing, unblocked contact. Browser permission prompts, relay metadata and OS-level notification timing are not hidden. Pushes and request floods can still consume bounded resources; this is consent gating, not proof-of-personhood or global spam prevention.

Being honest about what Breeze's end-to-end encryption does and does not defend against:

### Web-delivery code integrity (the structural limit of any browser-delivered E2EE app)

The strongest defense Breeze offers has an inherent ceiling: **the encryption runs in code the
server delivers on every page load.** A server compromise (or a compelled operator) could serve a
one-time, targeted `index.html` that exfiltrates keys or plaintext — and, unlike a native app,
there is no OS-level signature check to catch it. This is a property of *all* web-delivered secure
messengers, not a Breeze-specific bug; it is why in-browser E2EE is best described as protecting
against *passive* relay/network adversaries and honest-but-curious infrastructure, not a
fully-compromised or hostile server.

Mitigations, in order of assurance:
- **Native builds** (Tauri / Electron / Capacitor) ship the reviewed artifact as a
  signed, self-contained binary — no per-load code delivery. For a threat model that
  includes a hostile server, prefer the native app over the web PWA.
- **Reproducible artifact**: `build.sh` produces `breeze.zip`; publishing and pinning its
  SHA-256 lets a motivated user diff the served page against a known-reviewed build.
- **Zero external scripts.** The app loads no third-party or separate script file at all, so
  there is no supply-chain surface to pin with SRI. This replaced an SRI-pinned `lang.js`
  (the 924-language table, deleted — see "Removed: the 924-language table" below);
  `validate.sh` now gates on the absence of any external `<script src>` rather than on a hash.
- **Hash-pinned `script-src`** (no `'unsafe-inline'`): the browser executes only the inline
  bundle whose SHA-256 was published in `_headers`. An injected `<script>` or `onerror=`
  payload is refused, so an HTML-injection bug can no longer reach the identity private key in
  IndexedDB. `tools/csp-hash.mjs --check` runs in `validate.sh`, so a stale hash blocks the
  deploy rather than the app; `tests/e2e/csp.spec.js` boots the app under the real policy and
  proves a corrupted hash is fatal. Note this raises the bar for *injection*, not for a
  *compromised server*, which can simply publish a new hash — see the ceiling above.
- **Roadmap**: web-app code transparency (e.g. WEBCAT-style enrollment / signed,
  append-only web-app manifests) to give the PWA a verifiable-code guarantee closer to
  the native builds. Tracked, not yet deployed.

### Removed: server-side link previews (v3.6.1)

Rendering a message containing a URL used to POST that URL to the relay for an Open Graph
preview — **including messages you received**. So the relay learned link contents out of
end-to-end encrypted messages, for a recipient who never chose to share them, and the
sender-side variant reported every link before it was even sent. It was also the only
server-side fetch of user-supplied URLs in the product, i.e. the entire SSRF surface
(`isSSRFBlocked`/`ssrfSafeFetch` existed solely to contain it). Deleted; links still render
as clickable links, without a preview card.

### Removed: server-side AI and translation (v3.6.1)

Breeze previously proxied message text to third-party LLM and translation providers
(Anthropic/OpenAI/Groq, DeepL/Google/LibreTranslate/MyMemory) for translation, summaries, smart
replies and an `/ai` command. Those features decrypted a message and sent the **plaintext off the
device**, which is flatly incompatible with the zero-knowledge property the rest of this document
describes — a user could not tell, from the security model, that tapping "translate" published
their message to a third party. The endpoints and all client wiring have been deleted rather than
gated: an opt-in toggle still leaves the contradiction one tap away, and a relay that *can* read
plaintext is a different threat model from one that cannot.

`/summarize` and smart replies survive, computed **locally** on-device with no network egress.

### Removed: the 924-language table (`lang.js`)

`lang.js` shipped 924 languages × 25 core UI strings (569 KB — 44% of the app's total
payload) and was fetched by every user on every cold load. Measured, it supplied **zero**
strings to the UI: `t()` resolves `full locale → English → lang.js`, and the inline English
table is the complete reference (every key the app uses is guaranteed present by
`tools/i18n-check.mjs`), so English short-circuited it every time. 18 of its 25 keys were
shadowed that way; the other 7 are never passed to `t()` anywhere in the app.

An earlier fix had repaired the *detection* half of this (`detectLang()` re-runs when the
async file lands, so `LANG` really did become e.g. `sw`) and stopped there — the strings
still never rendered, which is the outcome that fix existed to deliver. Verified in a real
browser before and after: a Swahili-locale client showed an English UI either way.

Deleted rather than repaired, because repairing it could only ever reach ~25 of 667 strings
(3.7%) — a 96%-English UI with 25 foreign words reads as broken, not translated. The seven
locales with complete translation files (`ja`, `ko`, `zh-TW`, `es`, `th`, `id`, `pt-BR`)
are unaffected and still fully work. RTL for Arabic/Hebrew/Persian/Urdu also still works:
it never needed the table, only `navigator.language`, and now reads that directly.

### Removed: multi-account billing

README, `.env.example`, and the in-app Terms of Service/Privacy Policy described a working
Free/Lite/Plus/Pro multi-account subscription system (Stripe Checkout, webhook fulfillment,
Customer Portal). It's gone from the code — `index.html` still carries comments confirming it
once existed ("the billing system is gone but the TURN fetch must remain") — but the removal was
never documented the way the AI/translation and link-preview removals were, so the docs and
in-app legal text kept describing it as live. Today there is no checkout, webhook, or portal
route anywhere in `_worker.js`, and no call to `api.stripe.com` anywhere in the repo. The
`slots:{userId}` KV record that once scaffolded plans was removed from the Worker entirely
(D29) — no route reads, writes, or deletes it — and the client never checked it: every
account, self-hosted or hosted, can add unlimited local accounts today with no plan
enforcement. Documentation and in-app legal text have been corrected
to stop advertising this as available rather than rebuilding it retroactively; that remains
separate, explicitly-scoped future work if it's wanted.

### Other known limitations

- **Relay state has TTLs, and TTLs are a liveness property.** Device registries and group
  records are refreshed on read (once per day per record) so state that is actively *used*
  cannot expire underneath its users; prekey records self-heal — the client detects a 404 from
  `/prekey/status` and re-registers, so a long-quiet identity becomes reachable again instead
  of staying permanently unreachable to new contacts. Cloud backups are the deliberate
  exception (see below): they expire on schedule and now say so.
- **Account deletion erases beyond the userId-keyed stores (stage-0, 2026-11-13).**
  `/api/account/delete` additionally (a) sweeps every group roster for the deleted id —
  including groups the deleting device never declared — removing the member (epoch bump)
  or deleting creator-owned groups; (b) removes the account's *sent* copies from other
  users' plain-path inboxes (plain entries carry `from` in the clear); and (c) deletes
  `frank:{id}`/`report:{id}` records for the frankIds the client supplies (senders persist
  each sent message's frankId locally for this). Two honest limits: sealed-queue copies
  cannot be swept — sealed sender means the relay cannot tell who sent an envelope, so
  undelivered sealed copies expire with the 7-day queue TTL instead — and a moderation
  webhook that already fired for a report lives outside KV and is not recalled.
- **The sealed queue is a bounded value whose append semantics depend on the mailbox
  backend (D16, two stages).** The append is one composite store operation; what it
  guarantees is stated per tier, because the two backends genuinely differ:
  - **Durable Object backend (`MAILBOX_BACKEND=do`): exactly-once.** The append runs as a
    single operation inside the recipient's per-mailbox serialized core — the dedup check,
    the strictly-increasing timestamp assignment, the caps and the overflow accounting are
    one atomic step, so no second writer can interleave and erase an envelope, and a
    retransmitted envelope is deduplicated from the stored queue itself, across isolates.
    The same serialization makes the poll's recovery-count claim atomic: exactly one poll
    surfaces a given count.
  - **KV backend (default): best-effort with verified recovery, not exactly-once.**
    Cloudflare KV offers no transactions, so the queue's read-modify-write can lose an
    envelope if two senders write to the same recipient in the same instant from different
    PoPs — and both senders would be answered 200, making the loss silent. The append
    therefore **reads the key back and re-appends its own envelope if it is missing**,
    which recovers the common case for one extra read on the cold send path. Since D16
    stage 1 the repair is itself verified: the append re-reads after every re-append and
    retries (bounded), and a send whose envelope still cannot be confirmed fails honestly
    (`STORE_UNCONFIRMED`) so the sender's outbox retries, instead of a 200 for a delivery
    that never landed. Every repair is also counted per mailbox and confessed to the
    recipient's next poll (`recovered: n`, shown in `/security`) — the track record from
    which a per-envelope key split will be decided for mailboxes where loss is actually
    observed. Deliberately not the textbook fix on this tier: a key per envelope removes
    the race outright but replaces one `get` per poll with a `list` plus a `get` per
    message on the hottest path, in a relay that already throttles presence writes to
    survive the free tier.
  On both tiers, content-keyed dedup, the client retry queue and the overflow confession
  (`dropped: n`) still back the path, and P2P delivery plus re-send remain the ultimate
  recovery paths.
- **Metadata**: Sealed Sender **v2** hides the sender from the relay *cryptographically*:
  all sender-identifying fields (id, public key, display name, signature keys, the reply
  preview, multi-device markers — and the X3DH bootstrap header's initiator identity key,
  which used to expose the sender on first contact) are encrypted to the recipient's
  identity key (ephemeral ECDH → HKDF `breeze-seal-v2` → AES-256-GCM; AAD binds
  recipient+timestamp against splicing). The relay stores only {recipient, timestamp,
  ratchet ciphertext, sealed blob}. **Honesty note**: pre-v2 envelopes carried the sender in
  cleartext inside the stored JSON — "the Worker doesn't parse it" was an implementation
  choice, not a guarantee; treat pre-v2 traffic as sender-visible to the relay. v2 is
  capability-negotiated (`seal-v2` in the prekey-bundle caps, read via `/prekey/status`
  which consumes no one-time prekey). Only peers whose successful status answer lacks
  `seal-v2` use sender-visible legacy envelopes or `/msg` fallback. Capable-peer retries,
  redundant copies and alternate-home fallbacks stay v2; a failed seal or unavailable
  capability answer queues the message, never authorizes a plaintext downgrade. Restored
  pre-change queue entries are resealed before deposit; valid queued v2 wires are reused
  unchanged. A cached positive capability survives refresh failure; an expired negative
  answer cannot authorize legacy traffic during an outage. Sealing/capability failures
  do not exhaust delivery attempts; transport exhaustion retains the existing dead-letter
  queue. Old device-only entries can recover the recipient key from a successful status
  answer whose identity matches the addressed 12-character key prefix. Capability
  discovery remains relay-reported, not an authenticated anti-stripping protocol.
  The relay still sees recipient, timing, and message size (padded to size buckets —
  256 / 1024 / 4096 B, then multiples of 4096, since D02 — so only the bucket leaks).
  Cover traffic was considered and rejected in D02 (constant dummy traffic would burn the
  default relay's free quota and put relay costs on the creator); onion routing is
  deferred (see SPEC §12).
- **Relay identity (stage-2 step 4)**: the relay holds a persistent Ed25519 key
  (`relayKey` in `/api/health`). On first contact a client verifies the key by
  challenge — the relay must sign `breeze-relay-attest:{relayKey}:{nonce}` for
  a client-chosen nonce (`POST /api/relay/attest`) — and pins the verified key
  per account. Later contacts re-verify; a changed key or a signature that
  fails against the pinned key stops all relay calls for that account (API,
  signaling, and the wake-up socket) until the user re-trusts it out-of-band.
  The threat this answers is a *substituted* relay: someone who controls the
  address a user was handed can present a well-formed fake, but cannot hold
  the pinned key. **The pin authenticates continuity, not virtue** — a pinned
  but hostile relay still sees everything the Metadata bullet above lists;
  pinning never makes a relay trustworthy, only recognizable. Relays that
  predate step 4 advertise no key and are used exactly as before (implicit
  trust, no pin).
- **The plain relay path is deprecated (stage-0, 2026-11-13).** `/api/msg/send` and
  `/api/msg/poll` store sender id, display name, public key, group name and message-type
  flags in plaintext — everything sealed v2 exists to hide. Every plain-path response now
  carries a `Deprecation: true` header, and operators can disable the path outright with
  `PLAIN_PATH_DISABLED=true` (410 `PLAIN_PATH_DISABLED`). The handlers may be deleted once
  (1) every client an operator serves negotiates `seal-v2`, (2) the operator has run with
  `PLAIN_PATH_DISABLED=true` for a full inbox TTL (7 days) with no delivery failures —
  proof no live client still depends on the fallback — and (3) the client's
  legacy-envelope resend path has aged out. Note the one functional casualty of disabling:
  `/wipe`'s self-addressed remote-wipe signal travels the plain path, so with the path
  disabled that signal silently no-ops (the wipe itself still proceeds locally).
- **Read-receipt timing.** A receipt fired the instant a conversation opens is a precise
  timestamp of when a specific person looked at their phone, and correlating those against
  sends is a known de-anonymisation route against sealed-sender systems (NDSS'21). Since D01
  a fresh install holds receipts for 120 seconds with ±20% jitter by default, so the signal an
  observer gets is blurred without anyone opting in; `/quiet N` adjusts the hold (0 restores
  instant receipts; saved settings are never rewritten, so the new default reaches fresh
  installs only). The stronger setting remains "hide read receipts" (send none at all); the
  delay is the middle option for people who want to keep the courtesy without the precision.
- **Franking (I17)** proves a reported ciphertext was genuinely sent. The original symmetric
  commitment did not cryptographically bind *which* sender sent it under Sealed Sender; since
  D08 the sender additionally signs the commitment with their Ed25519 identity key (AMF,
  Tyagi et al. — CRYPTO-SPEC §6a), so a verified report is bound to its sender and a reporter
  cannot forge or re-attribute one. The residual limit is the mirror image: an adversarial
  client can withhold its AMF tag, which makes its messages unreportable rather than
  forgeable; reports from pre-AMF clients still verify at the symmetric level only.
- **Defaults (v3.7.1)**: authenticated X3DH v5 and group forward secrecy are **ON by
  default**. Both are capability-negotiated with an AND rule and fall back to the legacy path
  whenever any peer/member is un-upgraded, so first contact is authenticated and group messages
  are forward-secret without breaking older clients. Call-signaling E2E (`CALL_E2E_SIGNAL`) is
  likewise on by default and capability-negotiated (`CAPS_CALL_E2E` in the prekey-bundle
  caps), so it engages only when both ends advertise it. Still opt-in: at-rest key wrapping
  (needs a user passphrase, `/keywrap`). Worker-side auth gates: the two
  registration gates (`PRESENCE_REQUIRE_AUTH`, `TURN_REQUIRE_AUTH` — prekey-bundle existence
  only, no signature) are **on by default** since the 2026-11-13 stage-0 hardening; the
  Ed25519-signature `*_REQUIRE_AUTH` flags remain operator choices, because clients on
  runtimes without WebCrypto Ed25519 cannot sign at all and a mandatory default would cut
  them off — see `wrangler.toml`.
- **Durable relay ownership:** `prekey-owner:<userId>` retains the Ed25519 owner
  without expiration. Uploads lazily migrate an existing bundle's key, reject
  unsigned replacement regardless of flags, and require the old owner's proof
  to rotate. Owner-backed queue reads/ACKs and mailbox subscriptions verify this
  key even after bundle expiry; unsigned access is rejected. Unsigned-runtime
  accounts without an owner keep the previous behavior. Authenticated account
  erasure removes ownership; loss of the owner private key has no reset path.
  The client bounds signing initialization to five seconds before continuing
  unsigned polls: those polls remain unauthorized for owner-backed accounts
  until signing recovers. First registration and already-expired, unmigrated
  accounts remain TOFU. KV consistency/concurrent-write limitations and the
  existing five-minute replay window are unchanged; proofs are not single-use.
- **@alias resolution** is answered by the relay, which returns an unsigned `{pub}`. Since
  v3.6.1 an alias add runs the key-transparency audit first: a **tampered** hash chain blocks the
  add outright, a **rolled** key warns. This detects a relay rewriting key *history*; it cannot
  detect a relay that has served one consistent wrong key from the start (TOFU). Adding by raw
  public key or QR avoids the question entirely — there the key *is* the identity.
- **The plan/account-slot limit is not a security control.** `getAccountSlots()` reads
  `localStorage['brz-acc-slots']` and the check is a client-side `if (accs.length >= slots)
  return`. The relay keeps no per-account slot record at all (the legacy `slots:{userId}` KV
  entry was removed in D29) and gates no actual resource on it, because
  "accounts" are local browser profiles — nothing is allocated server-side per slot. Anyone can
  raise their own limit with one `localStorage.setItem`. This is noted so the limit is not
  mistaken for an enforced boundary; it is a nudge. Making it real would require the server to
  own a per-slot resource, which today it does not.
- **Presence discloses online status, not identity.** A `/presence` check answers only
  `online` plus protocol capabilities. It no longer returns the account's display name
  (removed v3.7): the endpoint is unauthenticated, so anyone holding a 12-character user id
  could read the chosen name of the person behind it. Online-status itself remains visible to
  anyone who knows an id — reduce exposure by not sharing your id publicly.
- **An invite token is effectively group membership.** `/group/info` returns the full member
  list (ids, public keys, names) to any token holder without joining — but restricting that
  read would not help: `/group/join` accepts the same token with no signature and no approval,
  and its response contains the roster anyway, along with message access. Gating the weaker
  read while the stronger write stays open is a control that looks like security and is not;
  it was implemented, measured, and reverted for exactly that reason. **Treat an invite link
  as equivalent to membership**: share it the way you would add someone to the group, and
  rotate the group to revoke. Making this genuinely restrictive means gating *join* (e.g.
  admin approval), which is a product decision rather than a privacy patch.
- **Post-quantum**: initial key agreement is PQXDH — a hybrid of X25519 and ML-KEM-768 —
  and is on by default (CRYPTO-SPEC §2a). The ML-KEM-768 implementation is vendored
  pure JavaScript, so it does not depend on browser support. This protects the session
  establishment against harvest-now-decrypt-later collection. Ongoing sessions are
  protected by the classical Double Ratchet only: a post-quantum ratchet that re-keys
  with fresh ML-KEM material during the session is not deployed yet (backlog item I9).
- **Multi-device (Phase 1)**: a linked device is a full Breeze identity with its own ratchets;
  the account is a **root-Ed25519-signed device registry** on the relay, re-verified by every
  sender before fan-out. Consequences to understand:
  - **The relay cannot inject a device** — an unverifiable or unsigned registry makes senders
    fall back to single-device (fail-closed on trust, fail-open on delivery). But the relay
    *can withhold* the registry, silently degrading an account to single-device delivery.
  - **Root loss = device-management loss.** Only the root key signs the registry; if the
    primary device is lost, devices can no longer be added or removed (messaging on surviving
    devices keeps working). Keep a backup of the primary (`/backup`). Since recovery-plan
    step 1, backups carry the root signing key and the account record, so restoring one
    on a new device restores device management too; backups written before then carry
    neither and do not heal root loss.
  - **Revocation lags by the sender-side cache TTL (≤5 min).** After `/unlink`, a contact who
    fetched the registry recently may fan out to the removed device for up to 5 more minutes.
  - **Opt-in linked-device history:** `/history` (also offered on linking) backfills direct
    conversations and groups over encrypted, authenticated self-sync. Group backfill requires
    the current root-signed checkpoint and device consent, and a roster containing this
    account's root or a certified device. A receiver with an existing roster independently
    checks that roster; local records and membership win. Expired messages are excluded.
    Stored author-signature labels are preserved, not newly verified. Group descriptors
    carry no administrator trust, sender keys or ratchet state; imports send no ACKs or
    notifications. Message inserts are missing-only and use the normal per-device seal and
    vault adapter. Legacy receivers ignore version-2 group frames; raw-key legacy links
    do not authorize group backfill. Group chunks are bounded to 24,000 UTF-8 bytes; larger
    individual records are skipped. Backfill does not reconstruct past membership or prove
    the roster current independently of the trusted sending device.
  - **Secondary-device trust:** authenticated certificate linking transfers both root keys
    directly between devices. Legacy raw-key `/linkto` still uses relay-assisted signing-key
    TOFU, not an authenticated root signing pin. Both paths require registry membership.
  - **Cloud backups are opt-in, and expire.** A relay stores backups only when its operator
    enables backup storage (`BACKUP_STORAGE_ENABLED=true` — a relay run for the operator's
    own accounts); the shared default relay stores none at all, and clients are told so
    plainly rather than allowed to believe a backup exists there. Where storage is enabled,
    the relay keeps an uploaded backup for 90 days after its last
    upload and nothing renews it. The upload response now carries `expiresAt` and the client
    shows the date, because a safety net that quietly stopped existing is worse than no
    safety net. Re-upload before the date to keep the recovery path alive.
  - **Simple-mode recovery (account + passphrase) is the weakest of the three modes, by
    design and disclosed as such.** On a relay with backup storage enabled, a user may
    instead recover from a self-chosen account name + passphrase (≥8 chars): the backup
    (the same encrypted v2 payload) is stored under a locator derived from that pair
    (PBKDF2-HMAC-SHA256, 600k iterations; spec in `docs/CRYPTO-SPEC.md` §2c), never under
    the userId or public key. Uploads and deletions require an Ed25519 signature by the
    identity's signing key — the first upload binds the slot to that key — so knowing a
    locator grants no write access to anyone else's backup. Download takes the locator
    alone: it is a capability, computable only by someone who knows the account name and
    passphrase at one 600k-iteration PBKDF2 per guess, and a wrong passphrase derives a
    different locator, indistinguishable from a nonexistent account (no existence
    oracle). Honest limits: the mode's strength is exactly the passphrase's entropy —
    weaker than the 256-bit recovery phrase, which remains the recommended default, and
    the setup flow says so before anything is created. The placement's operator sees the
    ciphertext, the owner public key, the blob size and update times — never the
    plaintext, the passphrase, or the account name (only its keyed hash). Slots expire
    after 90 days unless refreshed by an update; `/wipe` deletes the slot with an
    owner-signed request. The mode is never offered against a relay that has not opted
    into backup storage, so it does not exist on the shared default relay.
  - **Non-destructive recovery.** File, simple and cloud backup imports into a populated
    account require the same identity and add only missing contacts/messages. Existing
    records win by primary key, including edits, deletion markers, blocked status and
    contact keys. Identity, signing, prekey, group-key and session records are not merged.
    Full identity/key recovery requires every destination account store to be empty,
    matching vault restore. Account emptiness and insert-only writes share one atomic
    transaction; storage failures abort without quota-driven deletion of local history.
    Expired backup messages remain filtered. Added/skipped totals count contacts/messages,
    not key material. Missing-only import cannot recover a deletion marker already purged
    locally, nor make a different device's old history globally current.
  - **Backup restore is migration, not multi-device.** Full restoration clones the
    identity; running the original and the clone simultaneously forks every Double-Ratchet
    session and corrupts conversations — the exact failure `/link` exists to prevent. The
    presence heartbeat carries a per-install instance id (deliberately excluded from
    backups), and the relay flags the same identity heartbeating from two live installs;
    the client then warns the user to retire one install or use `/link`. Detection is
    best-effort (isolate-local cache, ≤5-min-stale KV): a miss is possible, a flag is
    always real. It is a safety net, not a lock — the relay cannot prevent concurrent use.
  - **Mutations follow messages.** Edit/delete/reaction signals fan out to the contact's
    devices and self-sync to the sender's own devices. A registry-verified sibling device may
    mutate messages marked `mine` — it *is* the same account holder — while a contact remains
    restricted to mutating only their own messages (the `stored.mine` guard). Signal delivery
    is best-effort via the same queues as messages.
  - **Sender attribution is registry-gated, never claim-gated.** A secondary device names its
    account root in the envelope (`acctRoot`), but the recipient attributes the message to that
    account only after re-verifying the root-signed registry (with the root's *pinned* signing
    key) lists the sending device's pub — and the ratchet decrypt must then succeed against
    that exact pub. A forged claim fails the registry check and falls back to today's
    stranger-contact path. Attributed senders skip the per-contact Ed25519 TOFU pin (their key
    legitimately differs from the root's); identity is carried by the registry, not the pin.
  - **The registry is publicly readable** (senders must fetch it): anyone who knows an
    accountId can learn the account's *device count* and device public keys. This is metadata
    of the same class as Signal's public prekey bundles — it reveals nothing about message
    content, contacts, or traffic.

## Security Architecture

### First-session identity binding

Relay-fetched and offline-injected bundles must match the contact's exact encryption public key and,
when present, its pinned Ed25519 signing key. Identity mismatches stop the send with
a localized warning: they do not trigger another relay lookup or legacy bootstrap.
Without a signing pin, a relay bundle key is TOFU-pinned only after its signed prekey
verifies; offline bundles still require the pairing's existing pin. Incoming signed
text likewise pins only after successful verification.
Before bootstrapping a received first message, `pkm.ik` must equal the expected
peer encryption key, including messages forwarded through a peer relay. A mismatch
is dropped before a session or message is saved. These checks do not authenticate
a person's name or replace out-of-band identity verification; KT remains warn-only.

Breeze uses the following cryptographic primitives:

| Layer | Algorithm | Purpose |
|-------|-----------|---------|
| Key Exchange (1:1) | X3DH v5: Ed25519-signed SPK, DH(IK,SPK)+DH(EK,IK)+DH(EK,SPK)+DH(EK,OPK) | Authenticated first-contact key agreement (I1) |
| Key Exchange (DH) | X25519 (preferred), P-256 (fallback) | DH ratchet + X3DH DHs |
| Signing | Ed25519 | SPK signing (X3DH auth), signed 1:1 text |
| Encryption | AES-256-GCM | Message confidentiality |
| Key Derivation | HKDF-SHA256 | Root/chain/commitment/ratchet/X3DH KDF |
| Key Commitment | HKDF(msgKey,'breeze-commit') + constant-time verify | Invisible-salamanders defense (I16) |
| At-Rest | PBKDF2 ≥600k SHA-256 + AES-256-GCM | App-lock / identity key wrapping (I4) |
| Protocol (1:1) | Signal Double Ratchet (v4/v5) | Per-message FS; Nr reset on DH step |
| Protocol (group) | Sender Key chain-ratchet + epoch rotation | Group FS (I2) + PCS/kick (I3) |
| Group Auth | Ed25519 `BreezeGroupAuthor/v1` signatures under locally pinned signing keys | Insider sender forgery rejected in negotiated strict groups; unsigned legacy explicitly unverified |
| Franking | HMAC-SHA256 commitment/opening | Verifiable abuse reporting without escrow (I17) |
| Sealed Sender v2 | Ephemeral X25519 ECDH + HKDF('breeze-seal-v2') + AES-256-GCM (AAD: to+ts) | Sender anonymity vs the relay, incl. first-contact X3DH header |
| Anti-Replay | Counter + msgId dedup + TTL-expiring skipped-key cache | Replay + stale-key FS (I7) |
| Trusted Types | breeze-sanitizer policy | DOM XSS prevention |
| File Validation | Magic bytes (PE/ELF/Mach-O/shebang) | Executable upload blocking |
| Timing | Constant-time ctEqual() | Commitment + MAC comparisons |
| Memory | zeroBuffer() | Key material erasure after use |

Group receive checks membership and author signatures before Sender-Key/legacy decryption,
ratchet advancement, deduplication, persistence or delivery ACK. Direct `group_msg` frames
also match the connected peer's full encryption key. Explicit forwarding preserves the
enclosed author's signature: the forwarding contact supplies neither authority nor name.
The verification key comes from the author's local contact/member pin (`sigPub`), never
an envelope or relay roster. Own-account root copies use the locally pinned link-time
`rootEd`; this is not a remotely supplied signing key. Missing pins reject signed traffic.

`group-author-sig-v1` is independent of `group-v5`. The N-party AND floor uses explicit
capability proofs signed by every member's pinned identity and carried in authenticated
1:1 Sender-Key distributions. Relay-only caps cannot activate strict mode. Strict is
persisted monotonically and survives roster changes/restarts; entering
strict rotates fresh Sender-Key material into a new epoch. Invalid signatures reject in
every group. Unsigned legacy messages remain permitted before strict activation,
with **Legacy — author not verified** shown live and on history reload. Such groups still
permit symmetric-key insider forgery of unsigned traffic; the label is not an author proof.
Host-only (`announceOnly`) channels narrow that legacy allowance once the claimed poster
has carried `group-author-host-v1` in an authenticated Sender-Key distribution: current
posters sign regardless of reader caps, and unsigned posts from that poster reject before
decryption or display. The older `group-author-sig-v1` proof alone does not activate this
rejection, so pre-upgrade posters remain compatible and visibly legacy; until the host
proof arrives, symmetric-key insider forgery remains possible.

The deployed signature is one long-term Ed25519 identity signature, not reference
`src/crypto/group.js`'s experimental two-layer/AFKS scheme. It covers the exact transported
ciphertext string plus group, full encryption author, epoch and counter. It does NOT
authenticate outer timestamps, reply previews, expiration or display metadata. Local names
do not establish a human identity. Durable replay windows retain 1024 counters per
group/full author/current epoch; failed decryption or aborted persistence consumes nothing.
Acceptance, receiver ratchet and replay state share one IDB transaction. Web Locks serialize
sender allocation and receiver processing across tabs; runtimes without signing/Web Locks
stay legacy-only. Message-at-rest sealing and backup-dirty notifications are preserved.

**Explicit legacy admission:** a strict group's floor can only be excepted by a root
Ed25519-signed, monotonically sequenced roster authorized by its locally pinned admin.
The creator signs new invitations (including the signed invitation carried in new join
links). An existing group never learns admin authority from relay roles, capabilities,
or a newly received invitation: users must verify the admin contact's both-key safety
number, then explicitly confirm that contact from the group screen. Without that anchor,
existing strict groups remain strict. A changed admin pin also fails closed.
The creator may instead explicitly confirm its own signing identity, proved with its
local private key, from the group screen. This exception requires the existing local
`createdBy` creation record and local roster membership, rechecked after confirmation.
Only local creation writes that field: join responses and received invitations discard
creator/admin role fields. Relay `creatorId`, `admins` or an in-memory role claim cannot
authorize this exception. Other members still verify and confirm the creator contact.

Before admitting a roster containing legacy capability claims the anchored admin sees
an impersonation warning with Cancel focused; cancellation persists across reloads.
The exception covers only that exact signed roster, not later relay changes. Upgraded
members retain bounded, vault-covered drop/restoration notices in the group header.
Removal of legacy members through the admin flow, or fresh authenticated signature
proofs from every legacy member, restores rejection of unsigned messages. The sticky
strict floor is never erased. Old clients ignore the E2EE profile control extension;
they cannot enforce this policy or display these notices. A relay can withhold updates
and split availability, not mint an admin or authorize a downgrade; this is not group
membership consensus. Imported/old unsigned join links do not establish an admin anchor.

**Deferred rollout work:** membership
consensus, per-message forward-secure signing keys, selective relay ACK redesign, and
group consumption of root-signed **device signing-key** bindings. Opt-in linking now
issues both-key certificates, but the group protocol does not consume them yet.
Secondary senders therefore remain unsigned in legacy groups and
cannot send into a strict group until they have an authenticated local signing-key pin;
no message-supplied device key is trusted to work around this. Signed root messages still
reach linked-device mailboxes. A missing author module fails group sends/receives closed.
Sealed relays already preserve opaque bytes; older plain `/msg` relays that strip the new
fields must be upgraded for strict delivery (stripping cannot trigger legacy fallback).
Protocol, vectors and limits: [Group author signatures](docs/GROUP_AUTHOR_SIG.md).

## Security Headers

| Header | Value |
|--------|-------|
| Content-Security-Policy | `default-src 'self'; script-src 'self' 'sha256-…'` (hash-pinned — **no `'unsafe-inline'`**), `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, `require-trusted-types-for 'script'` |
| Cross-Origin-Opener-Policy | same-origin |
| Permissions-Policy | camera=(self), microphone=(self), geolocation=() |
| Strict-Transport-Security | max-age=63072000; includeSubDomains; preload |

## Design Principles

- **Zero-knowledge server**: Worker relays signals only; cannot read message content
- **No phone/email**: Identity = cryptographic key pair
- **Client-side encryption**: All crypto operations in browser WebCrypto API
- **Forward secrecy**: Every message uses a unique ephemeral key via Double Ratchet
- **Sealed Sender v2**: sender metadata encrypted to the recipient (ECIES-style), including retries and alternate-relay fallbacks; only capability-confirmed legacy peers use sender-visible envelopes. Unknown capabilities or failed sealing defer delivery rather than downgrade. The relay still sees routing, timing, size buckets and network-origin metadata.
- **Key change warning**: 3 decrypt failures → yellow banner (MITM detection)
- **P2P-only mode**: Functions without server when P2P connections are active
- **Dual-path delivery**: P2P direct + sealed sender relay with dedup

## Supported Versions

| Version | Supported |
|---------|-----------|
| 3.6.x   | ✓ Yes |
| < 3.6   | ✗ No  |
