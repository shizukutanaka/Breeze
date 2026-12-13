// Auth-challenge parity: every *_REQUIRE_AUTH family verifies an Ed25519
// signature over a `breeze-<op>:…` challenge the client produces. The contract
// is byte-for-byte template parity between index.html (signer) and _worker.js
// (verifier) — a drift on either side is silently green tests + SIG_INVALID in
// production. This gate extracts every `breeze-…` template literal from both
// files, normalizes ${…} slots, and asserts the verified ops produce identical
// skeletons.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// Modularization: the backup signer challenges moved with the backup
// subsystem into src/app/backup.js — the client side of the parity is
// index.html plus that module.
const BACKUP_MOD = fs.readFileSync(path.join(ROOT, 'src', 'app', 'backup.js'), 'utf8');
const DEVICE_MOD = fs.readFileSync(path.join(ROOT, 'src', 'app', 'device-alerts.js'), 'utf8');
// The alias claim (and its breeze-alias-set/-delete challenges) moved
// with the profile subsystem into src/app/profile.js (2026-12-13).
const PROFILE_MOD = fs.readFileSync(path.join(ROOT, 'src', 'app', 'profile.js'), 'utf8');
const WORKER = fs.readFileSync(path.join(ROOT, '_worker.js'), 'utf8');

// `breeze-…` template literals with slots normalized to {}. A trailing ':' is
// an empty-bind slot (client writes `…:${ts}:` where the worker appends '').
function skeletons(src) {
  const out = [];
  for (const m of src.matchAll(/`breeze[^`]*`/g)) {
    const raw = m[0].slice(1, -1);
    if (!raw.includes('${')) continue; // doc comments/deep-links, not challenges
    const skel = raw.replace(/\$\{[^}]*\}/g, '{}').replace(/:$/, ':{}');
    out.push(skel);
  }
  return out;
}

const clientSkels = skeletons(INDEX + '\n' + BACKUP_MOD + '\n' + DEVICE_MOD + '\n' + PROFILE_MOD);
const workerSkels = skeletons(WORKER);

// Ops whose verification lives on main — exact skeleton parity required.
const MAIN_VERIFIED = [
  'breeze-activity-read:{}:{}',
  'breeze-alias-set:{}:{}',
  'breeze-alias-delete:{}:{}',
  'breeze-push-unsubscribe:{}:{}:{}',
  'breeze-backup-upload:{}:{}',
  'breeze-backup-download:{}:{}',
  'breeze-backup-simple-upload:{}:{}',   // recovery plan step 4 (simple mode)
  'breeze-backup-simple-delete:{}:{}',   // recovery plan step 4 (simple mode)
  'breeze-device-set:{}:{}:{}',
  'breeze-account-delete:{}:{}',
  'breeze-inst:{}:{}',
  'breeze-sig:{}:{}:{}',
  'breeze-{}:{}:{}',               // queue ops: breeze-<op>:<id>:<ts> (checkQueueAuth)
  'breeze-prekey-upload:{}:{}:{}',
  'breeze-presence:{}:{}:{}',      // presence heartbeat proof: breeze-presence:<id>:<ts>:<digest> (checkPresenceAuth)
];

// push/subscribe: the worker composes the last slot from a subBind variable —
// `subBind = `${endpoint}:${p256dh}:${auth}`` — so its template skeleton is
// 3-field while the produced string (and the client's literal) is 6-field.
it('push/subscribe: client 6-field literal == worker skeleton + 3-field subBind', () => {
  expect(clientSkels).toContain('breeze-push-subscribe:{}:{}:{}:{}:{}');
  expect(workerSkels).toContain('breeze-push-subscribe:{}:{}:{}');
  expect(WORKER).toMatch(/subBind\s*=\s*`\$\{[^`]+\}:\$\{[^`]+\}:\$\{[^`]+\}`/);
});

describe('auth-challenge parity (index.html ↔ _worker.js)', () => {
  it.each(MAIN_VERIFIED)('challenge %s is byte-identical on both sides', (skel) => {
    expect(clientSkels, `client missing ${skel}`).toContain(skel);
    expect(workerSkels, `worker missing ${skel}`).toContain(skel);
  });

  it('worker has the generic group template breeze-group-{action}:{token}:{actorId}:{ts}:{bind}', () => {
    expect(workerSkels).toContain('breeze-group-{}:{}:{}:{}:{}');
  });

  it('every client group template fits the worker shape (action slot may be literal)', () => {
    const group = clientSkels.filter(s => /^breeze-group-(?!create)/.test(s));
    expect(group.length).toBeGreaterThan(0);
    for (const g of group) {
      const fields = g.split(':');
      // breeze-group-<action>:<token>:<actorId>:<ts>:<bind…> — ≥5 colon fields
      expect(fields.length, g).toBeGreaterThanOrEqual(5);
      // action field is a literal or the {} slot; token/actorId/ts are slots
      expect(fields[1], g).toBe('{}');
      expect(fields[2], g).toBe('{}');
      expect(fields[3], g).toBe('{}');
      // bind may be a slot or a literal compound ('promote:{id}') — must exist
      expect(fields.slice(4).join(':'), g).toBeTruthy();
    }
  });

  // Challenges the client signs but whose verifier is NOT on main — move each
  // into MAIN_VERIFIED parity when its worker-side check lands. (Queue ops
  // #283 and prekey-upload #284 graduated; group-create's verifier was never
  // merged.)
  const PENDING = [
    'breeze-group-create::{}:{}:{}', // #285 (empty token slot)
  ];

  it('client signs no challenge shape the worker can never verify', () => {
    for (const skel of clientSkels) {
      if (!skel.includes(':')) continue; // filenames etc., not challenges
      if (workerSkels.includes(skel)) continue;
      // push-subscribe's worker side is the composed-subBind form (see above).
      if (skel === 'breeze-push-subscribe:{}:{}:{}:{}:{}') continue;
      // Group mutations are verified via the worker's generic ${action}
      // template (structure asserted above); group-create stays PENDING.
      if (/^breeze-group-(?!create)/.test(skel)) continue;
      expect(PENDING, `unverified client challenge: ${skel}`).toContain(skel);
    }
  });

  // The op literal is part of the signed challenge but a slot on both sides,
  // so skeleton parity cannot see a typo'd op at a call site — pin the op-name
  // sets used by queueAuth('...') (signer) and checkQueueAuth(..., '...')
  // (verifier) to exactly the same values.
  it('queue ops: client queueAuth op names == worker checkQueueAuth op names', () => {
    const clientOps = [...INDEX.matchAll(/queueAuth\('([^']+)'\)/g)].map(m => m[1]);
    const workerOps = [...WORKER.matchAll(/checkQueueAuth\([^)]*'([^']+)'\)/g)].map(m => m[1]);
    expect(clientOps.length).toBeGreaterThan(0);
    expect([...new Set(clientOps)].sort()).toEqual([...new Set(workerOps)].sort());
  });

  it('alias/delete signs the sanitized alias (worker hashes clean, not raw)', () => {
    // clean = toLowerCase + charset strip + slice(0,20) — the client must apply
    // the same transform inside the slot or a mixed-case alias never verifies.
    expect(INDEX + '\n' + PROFILE_MOD).toMatch(/breeze-alias-delete:\$\{[^`]*\.toLowerCase\(\)\.replace\(\/\[\^a-z0-9_\]\/g, ''\)\.slice\(0, 20\)\}/);
  });

  it('alias/set signs the worker-sanitized alias (no 20-cap — worker rejects >20)', () => {
    const sets = (INDEX + '\n' + PROFILE_MOD).match(/breeze-alias-set:\$\{[^`]*\}:\$\{[^}]*\}/g) || [];
    expect(sets.length).toBeGreaterThan(0);
    for (const s of sets) {
      expect(s, s).toMatch(/toLowerCase\(\)\.replace\(\/\[\^a-z0-9_\]\/g, ''\)/);
      expect(s, 'alias/set clean has no slice(0,20) — do not add one').not.toMatch(/slice\(0, 20\)/);
    }
  });
});
