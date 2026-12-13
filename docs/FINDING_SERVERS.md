# Finding a Server

Breeze has **no official server**. The author does not run one, and
the app ships with no default relay you are silently connected to.
That is deliberate: a relay holds your mailbox, and who holds it is
your choice to make, not ours.

A "server" in Breeze is a relay — a dumb, interchangeable mailbox.
It stores end-to-end encrypted envelopes until your device picks
them up. It cannot read message contents. Every client works with
every relay, and you can change relays without changing your
identity or losing your contacts.

## The three ways in

### 1. Someone shares theirs with you

The most common route. A friend, a family member, a community, or a
supporter who runs a relay can hand you a **connect string** — one
line of text (or a QR code) that carries the relay's address and its
identity fingerprint.

- In Breeze: **Settings → Add server**, paste the connect string.
- Breeze verifies the relay's identity against the fingerprint in
  the string before trusting it. If they do not match, the add is
  refused — a string someone tampered with will not quietly point
  you at a different machine.

If someone you trust runs a relay, this is the intended door.

### 2. Pick a public operator

Independent operators may run relays that accept the public. Any
list of them is **self-declared**: operators describe their own
server, in their own words, and listing is not endorsement.

- An operator is **not the author** of Breeze, and the author does
  not vet, rank, or guarantee operators.
- What differs between operators is policy, not capability: whether
  registration is open or allowlist-only, whether they charge (see
  below), how long undelivered mail is kept, and how they handle
  abuse reports.
- Because messages are end-to-end encrypted, a relay operator
  cannot read your conversations. They can see connection metadata
  (that a mailbox exists, when envelopes arrive) — the same position
  any mailbox holder is in. Choose accordingly.

Some operators charge for mailbox space through their own payment
gateway. Payment is between you and the operator; Breeze's author
is not a party to it and receives none of it.

### 3. Run your own — and lend it

The relay is small enough to run at home: one container, one data
volume, on a spare machine or a cheap VPS. See
[SELF_HOSTING.md](SELF_HOSTING.md). If you run one, you can be
someone else's way in: the app has a built-in **share-your-server**
flow (Settings) that produces the connect string above for your
relay, so a household, a team, or a neighbourhood can share one
mailbox machine instead of everyone needing their own.

Running a relay for others makes you an operator — the notes in
[PUBLIC_SERVERS.md](PUBLIC_SERVERS.md) are for you.

## What never happens

- No phone number is asked for, at any step.
- No central directory of users exists; a relay knows mailboxes,
  not a social graph.
- Switching relays does not change your Breeze ID or your @name.
