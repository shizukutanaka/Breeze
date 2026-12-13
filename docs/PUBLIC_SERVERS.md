# Running a Server for Others

This page is for relay operators: people who run a Breeze relay
that others connect to. There is no official server and no central
registry run by the author — operators are independent, and this
document is the whole of the arrangement.

## What you are running

A relay is a mailbox, not a platform. It accepts end-to-end
encrypted envelopes, holds them until the recipient's device polls,
and hands them over. It cannot read message contents. Setup —
Docker, Cloudflare, or bare Node — is covered in
[SELF_HOSTING.md](SELF_HOSTING.md); both deployments run identical
handler code.

## Your responsibilities

- **Uptime is the product.** A mailbox that is down is mail that
  does not arrive. Run it like infrastructure: automatic restart,
  a watched data volume, backups of the relay identity.
- **Your relay identity is your reputation.** The fingerprint
  printed at first boot is what clients pin when they add your
  connect string. Losing the identity key means every client that
  pinned you sees a mismatch and refuses the connection — treat
  the key material like a root credential.
- **Metadata is yours to protect.** You cannot see message
  contents, but you can see that mailboxes exist and when envelopes
  move. Do not log more than operations require, and say plainly
  what you do keep.
- **Abuse is handled by you.** Registration policy is your lever:
  open registration, an allowlist of Breeze IDs, or invite-only.
  The relay ships with registration closed by default; opening it
  is your decision and your moderation load.

## Publishing your connect string

Clients join by connect string (address + identity fingerprint).
The app's share-your-server flow generates it for the relay you
have open in Settings. Publish it where your intended users will
find it — your own page, your community's page — with, at minimum:

- who operates the relay (a name or handle people can reach),
- whether registration is open or allowlist-only,
- whether it is free or paid, and if paid, the terms,
- how long undelivered mail is retained,
- an abuse contact.

Any public list of operators is **self-declared**: you write your
own entry, and the entry must say that the operator is not the
author of Breeze. There is no verification programme and no
ranking; a listing is a claim, not a credential.

## Charging

A relay may charge through its own payment gateway using the
monetization gateway built into the server: the gateway's payment
notification makes the relay issue a time-boxed usage pass, which
the user enters in the app. Money moves only between the user and
you — the author is not a payment party, holds no user payment
data, and takes no cut. Tax, refunds, and consumer obligations for
what you charge are yours.

## What you must not do

- Do not present your relay as "the official Breeze server". There
  isn't one; that is the point.
- Do not ask users for phone numbers or identity documents as a
  condition Breeze itself does not impose.
- Do not modify the relay to weaken the client-side identity
  checks; clients pin your fingerprint precisely so a swapped or
  altered relay is visible.
