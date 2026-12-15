/**
 * Breeze Worker v3.6.1
 * 41 API endpoints. Cloudflare Pages Functions.
 *
 * KV schema:
 *   sig:{room}         → signal data (TTL)
 *   msg:{userId}:{ts}  → relay message (TTL)
 *   alias:{name}       → { pub, name, setAt } (TTL 90d — dead handles recycle)
 *   group:{id}         → group metadata
 *   prekey:{userId}    → signed + one-time prekeys
 *   push:{userId}      → push subscription
 *   backup:{userId}    → encrypted backup (only when BACKUP_STORAGE_ENABLED=true)
 *   sbackup:{locator}  → simple-mode backup { backup, pub, updatedAt } (TTL 90d;
 *                          locator = client-derived from account name + recovery
 *                          passphrase, so a cold client can name its slot without
 *                          any identity key; only when BACKUP_STORAGE_ENABLED=true)
 */

const MAX_BODY_BYTES = 524288; // 512KB max request body
// Backup uploads may carry a 5MB encrypted backup string inside its JSON envelope.
// Keep the 512KB ceiling on every other route and admit only the two upload paths
// whose handlers already enforce the 5MB backup-field cap.
const MAX_BACKUP_BODY_BYTES = 6 * 1024 * 1024;
const MAX_STRING_LEN = 10000; // Max string field length
const TTL = { // KV expirationTtl values (seconds)
  MIN:     60,
  HOUR:    3600,
  DAY:     86400,
  WEEK:    604800,
  MONTH:   86400 * 30,
  QUARTER: 86400 * 90,
  YEAR:    86400 * 365,
};
const TIMEOUT_MS = { // fetchWithTimeout values (milliseconds)
  PUSH:    5000,   // Web Push endpoint — tight: a slow push service is already failing
  TURN:    5000,   // TURN credential API — fail fast so WebRTC can fall back
  WEBHOOK:        5000,   // Abuse report webhook — fire-and-forget; don't wait on slow receivers
  REQ_TS:         300000, // 5-min request timestamp validation window (anti-replay)
  POW_AGE:        600000, // 10-min PoW freshness window
  POW_FUT:        300000, // 5-min PoW future clock-skew tolerance
  MULTITAB_GRACE:   10000,  // multi-tab delivery grace period in handleMsgPoll keep filter
  PRESENCE_WRITE:  300000,  // minimum interval between presence store writes (throttle)
  // Freshness window for presence checks. MUST be >= PRESENCE_WRITE: KV presence records
  // are flushed only once per PRESENCE_WRITE (5min) and expire at the 6-min TTL, so the
  // old 60s window reported a heartbeating user OFFLINE for ~4 of every 5 minutes whenever
  // the checker landed on a different isolate than the heartbeats — and background-tab
  // users (120s heartbeat) failed even same-isolate reads half the time. 360s = the KV
  // TTL: a live user's record is always re-flushed before expiry, so an existing record
  // means online; a departed user's record can no longer be read once it expires.
  PRESENCE_FRESH:  360000,
};
const DEPOSIT_LIMIT = { // stage-1 step 3: per-mailbox sealed-deposit frequency caps,
  // enforced inside MailboxDO (see checkDeposit on the MailboxStore). The only
  // pre-existing frequency control is per-IP (30/min for /api/sealed/send across
  // ALL recipients), so these caps bind only multi-source floods and extreme
  // group fan-in: 120/min to ONE mailbox needs ≥4 saturated sender IPs, and
  // 1200/hour is a sustained 20/min — both far above human correspondence,
  // while still capping how fast an attacker can churn a victim's 100-entry
  // queue (evicting undelivered mail) or burn the recipient DO's write quota.
  // The hour cap is 10× the minute cap (not 60×) so sustained floods are
  // throttled harder than bursts. Starting values, deliberately permissive.
  MIN_WINDOW_MS:  60000,
  MIN_MAX:        120,
  HOUR_WINDOW_MS: 3600000,
  HOUR_MAX:       1200,
};
const USAGE_QUOTA = { // Fair-use budget per mailbox (2026-11-14; the
  // "API model" cost policy, docs/COST_MODEL.md §10): the default relay
  // is a free ENTRANCE with a bounded frame, not an unlimited commons —
  // usage past the frame belongs on the user's own relay/account, and
  // donations are never the meter that pays everyone's variable cost.
  // The unit is ONE admitted deposit = one full delivery cycle
  // (COST_MODEL §2.3: Worker 4 / DO 12 / DO rows 7 read + 6 write /
  // KV 1 read), counted inside the recipient's DO by the same
  // serialized 'deposit' op that runs the frequency gate above (see
  // MailboxCore), so enforcement exists exactly where that gate does:
  // MAILBOX_BACKEND=do. Measured profiles (COST_MODEL §2.6): a light
  // user receives ~450 deposits/month (~15/day); a heavy user ~6,000
  // (~200/day); extreme group fan-in stays in the low thousands/day.
  // These caps sit far above human use — the daily cap is 50× the
  // heavy day, the monthly ~33× the heavy month — so ordinary personal
  // use never touches them, while one mailbox's worst-case metered
  // cost stays bounded (~200k cycles/month ≈ a few dollars) instead
  // of scaling with an attacker's patience. The daily cap also binds
  // BELOW the frequency gate's theoretical maximum (1,200/hour ≈
  // 28,800/day), which is what makes it a budget rather than a second
  // rate limit. Operators retune or disable it via the USAGE_QUOTA_*
  // env vars (usageQuotaConfig below); a relay run for its owner's
  // own accounts should disable it — the frame exists for the shared
  // default entrance, not for your own frame.
  DAILY_MAX:   10000,
  MONTHLY_MAX: 200000,
};

// Resolve the fair-use quota an operator configured for this
// deployment, or null when it is disabled. Read by the worker-side
// mailbox store on every deposit check and carried in the op body,
// because MailboxCore is host-agnostic and never sees env itself.
// Default ON (the deployment this code ships as is the public
// entrance); USAGE_QUOTA_ENABLED=false turns it off, and non-positive
// or unparseable limits fall back to the USAGE_QUOTA defaults rather
// than silently becoming "block everything" or "no limit".
function usageQuotaConfig(env) {
  if (!env || env.USAGE_QUOTA_ENABLED === 'false') return null;
  const parse = (v, fallback) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    daily: parse(env.USAGE_QUOTA_DAILY, USAGE_QUOTA.DAILY_MAX),
    monthly: parse(env.USAGE_QUOTA_MONTHLY, USAGE_QUOTA.MONTHLY_MAX),
  };
}

// Truncate to at most maxLen UTF-16 code units WITHOUT splitting a surrogate
// pair: a plain slice() can cut an astral character (emoji etc.) in half at
// the boundary, leaving a lone high surrogate that renders as U+FFFD. Drop
// the dangling half instead. The index.html sanStr twin must stay identical —
// challenge digests bind the sanitized output on both sides.
function sliceNoSplit(s, maxLen) {
  const out = s.slice(0, maxLen);
  if (out.length) {
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) return out.slice(0, -1);
  }
  return out;
}

function sanitizeString(val, maxLen = MAX_STRING_LEN) {
  if (typeof val !== 'string') return '';
  // Strip C0 controls (except \t/\n kept by callers' own handling) and the bidi
  // controls U+202A–U+202E / U+2066–U+2069: a display name carrying RLO renders
  // reversed, enabling Trojan-Source-style name spoofing (D27).
  return sliceNoSplit(val, maxLen).replace(/[\x00-\x08\x0a-\x0c\x0d\x0e-\x1f\u202a-\u202e\u2066-\u2069]/g, '');
}

function validateUserId(id) {
  // Upper bound 128: the longest KV key prefix is 'prekey:otp:...:99' (14 chars);
  // 128+14 = 142 bytes — well within the Cloudflare KV 512-byte key limit.
  // A 512-char userId would produce composite keys up to 526 bytes, causing silent
  // kvGet→null / kvPut→false failures. The generic body guard (line ~266) already
  // caps named userId fields at 128; this makes validateUserId consistent with it.
  return typeof id === 'string' && id.length >= 8 && id.length <= 128 && /^[A-Za-z0-9+/=_-]+$/.test(id);
}

// N3: sanitize a client-advertised capability array (prekey bundle + presence). Keeps
// ≤20 string entries, each ≤32 chars; drops non-strings. Returns undefined for a
// non-array so callers can omit the field entirely (backward-compat for v4 clients).
function sanitizeCaps(caps) {
  if (!Array.isArray(caps)) return undefined;
  return caps.slice(0, 20).filter((c) => typeof c === 'string').map((c) => c.slice(0, 32));
}

// Stage-2 step 6: sanitize a bundle's home hint — at most 3 entries, each an
// http(s) ORIGIN (paths/queries are dropped: a home is an origin, not a URL)
// plus an optional pin (the relay's advertised Ed25519 identity key, which
// senders verify by attestation before trusting — see the step-4 design).
// Returns undefined when nothing usable remains, so the bundle simply
// carries no hint (the pre-step-6 shape).
function sanitizeHomeList(home) {
  if (!Array.isArray(home)) return undefined;
  const out = [];
  for (const e of home) {
    if (out.length >= 3) break; // the cap binds the SANITIZED list, not the raw input
    if (!e || typeof e !== 'object' || typeof e.url !== 'string') continue;
    let u;
    try { u = new URL(e.url); } catch { continue; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    const entry = { url: u.origin };
    if (typeof e.pin === 'string' && e.pin) entry.pin = e.pin.slice(0, 128);
    if (!out.some(x => x.url === entry.url)) out.push(entry);
  }
  return out.length ? out : undefined;
}

// Defensive JSON.parse: returns fallback instead of throwing on corrupt KV data.
function safeJsonParse(str, fallback = null) {
  try { return JSON.parse(str); } catch { return fallback; }
}

// v3.6: External API timeout wrapper (prevents Worker hanging on slow 3rd-party APIs)
async function fetchWithTimeout(url, opts, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...opts, signal: controller.signal });
    clearTimeout(timer);
    return resp;
  } catch(e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') throw new Error('External API timeout (' + timeoutMs + 'ms)');
    throw e;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const reqId = crypto.randomUUID?.() || Math.random().toString(36).slice(2);
    const _startMs = Date.now();

    // CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(request) });
    }

    // Static files → serve from Pages
    if (!path.startsWith('/api/')) {
      return env.ASSETS?.fetch(request) ?? new Response('Not found', { status: 404 });
    }

    // Health check — no auth, no rate limit
    if (path === '/api/health') {
      const kvOk = !!env.KV;
      // v3.6: Probabilistic cleanup — 10% of health checks clean stale signal data
      if (kvOk && Math.random() < 0.1) {
        try {
          const list = await env.KV.list({ prefix: 'sig:', limit: 20 });
          const now = Date.now();
          for (const key of list.keys) {
            if (key.expiration && key.expiration * 1000 < now) await kvDel(env, key.name);
          }
        } catch(e) { console.error('[cleanup]', e?.message ?? e); }
      }
      return json({
        ok: kvOk,
        version: '3.8.0',
        protocol: 4,
        endpoints: 42,
        reqId,
        serverTime: Date.now(), // v3.6: Client can detect clock drift
        kv: kvOk,
        push: !!(env.VAPID_PUBLIC_KEY),
        turn: !!(env.TURN_URL),
        // P2P_PLAN Step 5: the EFFECTIVE TURN mode (see turnProviderMode) —
        // `turn` above only reflects TURN_URL, so it read false for the
        // recommended Cloudflare Calls setup and true-but-meaningless for
        // the open-relay fallback. Operators verify their configuration
        // here; clients may surface it for the same reason.
        turnProvider: turnProviderMode(env),
        // Stage 6 step 3: the operator's TURN issuance budget state —
        // how much of this month's metered issuance is already used.
        turnIssueCap: parseInt(env.TURN_MONTHLY_ISSUE_CAP) || 0,
        turnIssuedThisMonth: await turnIssueCount(env),
        vapidPublicKey: env.VAPID_PUBLIC_KEY || null,
        // Operator billing (phase 1): whether this relay requires a paid
        // pass, and where the operator's payment page lives. The payment
        // page is the OPERATOR's gateway page — money never flows to the
        // app author, and the client says so in its paid-relay UI.
        billing: { required: billingEnabled(env), checkoutUrl: billingCheckoutUrl(env) },
        // Stage-2 step 4: the relay's persistent Ed25519 identity (public
        // half), for the client's TOFU pin — null when the operator has not
        // provisioned one, in which case clients keep the pre-step-4
        // implicit trust in their serving origin. relayIdentity() requires
        // BOTH halves, so a relay never advertises a key it cannot attest.
        relayKey: relayIdentity(env)?.publicKey || null,
        features: {
          push: !!(env.VAPID_PUBLIC_KEY),
          turn: !!(env.TURN_URL),
          backup: kvOk,
          // Recovery plan step 4 (the simple mode): backup STORAGE is a
          // separate, opt-in fact from KV health — clients offer the
          // simple recovery mode only where the operator enabled it
          // (the user's own placement; the default relay never does).
          backupStorage: env.BACKUP_STORAGE_ENABLED === 'true',
          // Stage-1 step 5: WebSocket delivery is live only when the
          // operator enabled it AND mailboxes run on the DO backend —
          // the exact predicate the route itself serves under, so a
          // client that sees ws:true can rely on the upgrade working.
          ws: mailboxWsEnabled(env),
          signalWake: mailboxWsEnabled(env),
        },
        // Always-on endpoint capabilities (independent of env config) so a client can
        // feature-detect during a staged rollout — e.g. show the delete-account /
        // leave-group / transfer-ownership UI only when the relay actually supports it,
        // instead of probing each endpoint or hard-coding a minimum server version.
        capabilities: [
          'account-delete', 'group-leave', 'group-delete', 'group-admin',
          'group-transfer', 'group-rename', 'group-posting', 'msg-disappear-enforce',
          'sealed-sender', 'franking', 'prekey-x3dh', 'push-manage',
          'batch-alias', 'group-caps', 'ktlog-get', 'push-unsubscribe', 'prekey-fetch-batch', 'prekey-status', 'alias-delete', 'alias-auth', 'backup-auth', 'push-auth', 'drop-server-id', 'group-auth', 'group-ban', 'queue-auth', 'prekey-auth', 'plain-deprecation', 'delete-sweep', 'relay-attest', 'prekey-home', 'backup-simple', 'presence-auth', ...(billingEnabled(env) ? ['billing-pass'] : []),
        ],
        crypto: ['X25519', 'Ed25519', 'AES-256-GCM', 'HKDF-SHA256', 'Double Ratchet', 'Sender Key O(1)'],
        ts: Date.now(),
        responseMs: Date.now() - _startMs,
      }, kvOk ? 200 : 503, request);
    }

    // WebSocket delivery (stage-1 step 5): the one non-POST API route.
    // A WebSocket handshake is a GET carrying an Upgrade header by
    // protocol, so it is served here, ahead of the POST-only gate. With
    // the feature off (mailboxWsEnabled false) this branch is skipped
    // entirely and the path keeps its pre-step-5 behaviour exactly
    // (GET → 405 below, POST → 404 in the switch).
    if (path === '/api/mailbox/ws' && mailboxWsEnabled(env)) {
      return await handleMailboxWs(request, env, url);
    }

    // Stateless same-origin Cloudflare API proxy for browser-based self-hosting
    // setup (api.cloudflare.com does not send browser CORS headers). Strict path
    // + method allowlist; never logs or stores the caller's Bearer token.
    if (path.startsWith('/api/cf-proxy/')) {
      return await handleCloudflareProxy(request, url);
    }

    // All other API routes: POST only
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405, request);
    }

    // Rate limit: per-IP, per-path, per-minute (in-memory, per-isolate). Note: this is a
    // single IP+path layer — there is no separate per-userId bucket (a true cross-isolate
    // per-user limit needs a Durable Object; deferred). 'unknown' IPs are capped tighter
    // below so requests without CF-Connecting-IP can't monopolise a shared bucket.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (env.KV) {
      const limits = {
        '/api/billing/webhook': 60,
        '/api/billing/claim': 10,
        '/api/billing/check': 20,
        '/api/billing/revoke': 10,
        '/api/signal': 60,
        '/api/msg/send': 30,
        '/api/msg/poll': 40,
        '/api/sealed/send': 30,
        '/api/sealed/poll': 40,
        '/api/sealed/ack': 40,
        '/api/presence': 20,
        '/api/prekey/upload': 5,
        '/api/prekey/fetch': 10,
        '/api/prekey/fetch/batch': 5,
        '/api/prekey/status': 20,
        '/api/ktlog/get': 20,
        '/api/relay/attest': 20,
        '/api/backup/upload': 2,
        '/api/backup/download': 5,
        '/api/backup/simple-upload': 2,
        '/api/backup/simple-download': 5,
        '/api/backup/simple-delete': 5,
        '/api/drop/create': 10,
        '/api/drop/read': 20,
        '/api/abuse/record': 30,
        '/api/abuse/report': 10,
        '/api/alias/set': 10,
        '/api/device/set': 5,
        '/api/device/list': 30,
        '/api/account/activity': 30,
        '/api/alias/get': 30,
        '/api/alias/delete': 5,
        // Group create/join write to KV on every call; cap them like prekey/upload (5) and
        // drop/create (10) to protect the free-tier KV write quota (1000/day).
        // The 30 rpm default left both endpoints able to exhaust the daily write budget
        // in ~33 minutes from a single IP.
        '/api/group/create': 5,
        '/api/group/join': 10,
        '/api/group/info': 20,
        '/api/group/kick': 5,
        '/api/group/admin': 10,
        '/api/group/transfer': 5,
        '/api/group/rename': 10,
        '/api/group/posting': 10,
        '/api/group/leave': 10,
        '/api/group/delete': 5,
        '/api/account/delete': 3,
        '/api/push/subscribe': 5,
        '/api/push/manage': 10,
        '/api/push/unsubscribe': 5,
        '/api/turn': 10,
      };
      // Cap 'unknown' IP (no CF-Connecting-IP) at 5 rpm regardless of path —
      // prevents a shared bucket from being monopolized in non-CF deployments.
      const limit = ip === 'unknown' ? Math.min(limits[path] || 30, 5) : (limits[path] || 30);

      // v3.6: In-memory rate limiter (saves KV writes — critical for free tier)
      // KV free tier: 1000 writes/day. In-memory resets per isolate (~5min).
      // Trade-off: slightly less accurate across isolates, but saves 90%+ KV writes.
      const minute = Math.floor(Date.now() / 60000);
      const rlKey = `${ip}:${path}:${minute}`;
      // v3.6: In-memory counter on globalThis. Must use the globalThis.* form —
      // a bare `_rateLimitMap` reference throws ReferenceError under ESM strict mode
      // before the global is ever assigned, which 500s every request.
      const rlMap = (globalThis._rateLimitMap ||= new Map());
      // Opportunistic prune of stale minute buckets (bounded, avoids unreliable
      // setInterval timers in the Workers runtime).
      if (rlMap.size > 2000) {
        const cutoff = minute - 2;
        for (const k of rlMap.keys()) { if (parseInt(k.slice(k.lastIndexOf(':') + 1)) < cutoff) rlMap.delete(k); }
      }
      const rlCount = rlMap.get(rlKey) || 0;
      if (rlCount >= limit) {
        // Seconds until the current minute bucket rolls over. Use ceil + a floor of 1 so we
        // never return retryAfter:0 (which says "retry now" while the bucket is still full
        // for up to ~1s) and so the JSON body and the Retry-After header always agree.
        const retryAfter = Math.max(1, Math.ceil(60 - (Date.now() / 1000) % 60));
        return new Response(JSON.stringify({ error: 'Rate limited', code: 'RATE_LIMITED', retryAfter }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter), 'X-RateLimit-Limit': String(limit), 'X-RateLimit-Remaining': '0', ...corsHeaders(request) },
        });
      }
      rlMap.set(rlKey, rlCount + 1);
    }

    // Reject oversized requests. Fast-path: check Content-Length header early to avoid
    // reading a large body. Belt-and-suspenders: also check actual body size after reading
    // (Content-Length can be omitted or spoofed to bypass the header-only check).
    // The after-read check compares BYTE length: String.length counts UTF-16 code
    // units, so a body of 3-byte characters would otherwise slip up to ~3x the cap
    // past it (the node host counts chunk bytes — the cap must mean bytes on both).
    const maxBodyBytes = (path === '/api/backup/upload' || path === '/api/backup/simple-upload') ? MAX_BACKUP_BODY_BYTES : MAX_BODY_BYTES;
    const contentLength = parseInt(request.headers.get('Content-Length') || '0');
    if (contentLength > maxBodyBytes) {
      return json({ error: 'Request too large', code: 'BODY_TOO_LARGE', max: maxBodyBytes }, 413, request);
    }
    let bodyText;
    try { bodyText = await request.text(); } catch { return json({ error: 'Invalid body', code: 'INVALID_BODY' }, 400, request); }
    if (new TextEncoder().encode(bodyText).byteLength > maxBodyBytes) {
      return json({ error: 'Request too large', code: 'BODY_TOO_LARGE', max: maxBodyBytes }, 413, request);
    }

    let body;
    try { body = JSON.parse(bodyText); } catch { return json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400, request); }

    // The body must be a JSON object. Literal `null` is valid JSON but throws on
    // `body.userId` below (→ 500); primitives (numbers/strings/arrays) would flow
    // into handlers as non-objects. Reject all of them with a clean 400.
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return json({ error: 'Body must be a JSON object', code: 'INVALID_BODY' }, 400, request);
    }

    // Validate userId if present (business-grade: reject malformed early)
    if (body.userId && !validateUserId(body.userId)) {
      return json({ error: 'Invalid userId format', code: 'INVALID_USER_ID' }, 400, request);
    }

    // v3.6: Request timestamp validation (anti-replay, 5-minute window)
    if (body.ts && typeof body.ts === 'number') {
      const drift = Math.abs(Date.now() - body.ts);
      if (drift > TIMEOUT_MS.REQ_TS) {
        return json({ error: 'Request expired', code: 'TIMESTAMP_EXPIRED' }, 400, request);
      }
    }

    // Input validation — prevent KV abuse + injection
    for (const key of ['id', 'room', 'sender', 'type', 'userId', 'to', 'from', 'alias', 'token', 'frankId', 'kickId', 'adminId', 'creatorId', 'memberId']) {
      if (body[key] && typeof body[key] === 'string' && body[key].length > 128) {
        return json({ error: key + ' too long (max 128)', code: 'FIELD_TOO_LARGE' }, 400, request);
      }
      // Block control characters in identifiers
      if (body[key] && typeof body[key] === 'string' && /[\x00-\x1f]/.test(body[key])) {
        return json({ error: key + ' contains invalid characters', code: 'INVALID_FIELD' }, 400, request);
      }
    }
    if (body.data && typeof body.data === 'string' && body.data.length > 65536) {
      return json({ error: 'data too long (max 64KB)', code: 'PAYLOAD_TOO_LARGE' }, 400, request);
    }
    // Payload size limit (encrypted messages)
    if (body.payload && typeof body.payload === 'string' && body.payload.length > 512 * 1024) {
      return json({ error: 'payload too large (max 512KB)', code: 'PAYLOAD_TOO_LARGE' }, 400, request);
    }
    // Envelope size limit (sealed sender)
    if (body.envelope && typeof body.envelope === 'string' && body.envelope.length > 512 * 1024) {
      return json({ error: 'envelope too large (max 512KB)', code: 'PAYLOAD_TOO_LARGE' }, 400, request);
    }

    try {
      if (!env.KV) {
        return json({ error: 'Storage not configured. Bind a KV namespace named "KV" in Pages settings.', code: 'KV_NOT_CONFIGURED' }, 503, request);
      }
      const billingBlock = await billingGate(path, body, env, request);
      if (billingBlock) return billingBlock;
      switch (path) {
        case '/api/signal':    return await handleSignal(body, ip, env, request, ctx);
        case '/api/msg/send':  return plainDeprecated(await handleMsgSend(body, ip, env, request));
        case '/api/msg/poll':  return plainDeprecated(await handleMsgPoll(body, env, request));
        case '/api/presence':  return await handlePresence(body, env, request);
        case '/api/alias/set': return await handleAliasSet(body, env, request);
        case '/api/alias/get': return await handleAliasGet(body, env, request);
        case '/api/device/set': return await handleDeviceSet(body, env, request);
        case '/api/device/list': return await handleDeviceList(body, env, request);
        case '/api/account/activity': return await handleAccountActivity(body, env, request);
        case '/api/alias/delete': return await handleAliasDelete(body, env, request);
        case '/api/group/create': return await handleGroupCreate(body, env, request);
        case '/api/group/join':   return await handleGroupJoin(body, env, request);
        case '/api/group/info':   return await handleGroupInfo(body, env, request);
        case '/api/push/subscribe':   return await handlePushSubscribe(body, env, request);
        case '/api/push/manage':      return await handlePushManage(body, env, request);
        case '/api/push/unsubscribe': return await handlePushUnsubscribe(body, env, request);
        case '/api/turn':           return await handleTurn(body, env, request);
        case '/api/prekey/upload':    return await handlePreKeyUpload(body, env, request);
        case '/api/prekey/fetch':     return await handlePreKeyFetch(body, env, request);
        case '/api/prekey/fetch/batch': return await handlePreKeyFetchBatch(body, env, request);
        case '/api/prekey/status':      return await handlePreKeyStatus(body, env, request);
        case '/api/ktlog/get':        return await handleKtLogGet(body, env, request);
        case '/api/billing/webhook': return await handleBillingWebhook(body, env, request, bodyText);
        case '/api/billing/claim':   return await handleBillingClaim(body, env, request);
        case '/api/billing/check':   return await handleBillingCheck(body, env, request);
        case '/api/billing/revoke':  return await handleBillingRevoke(body, env, request);
        case '/api/relay/attest':     return await handleRelayAttest(body, env, request);
        case '/api/sealed/send':      return await handleSealedSend(body, env, request);
        case '/api/sealed/poll':      return await handleSealedPoll(body, env, request);
        case '/api/sealed/ack':       return await handleSealedAck(body, env, request);
        case '/api/backup/upload':    return await handleBackupUpload(body, env, request);
        case '/api/backup/download':  return await handleBackupDownload(body, env, request);
        case '/api/backup/simple-upload':   return await handleBackupSimpleUpload(body, env, request);
        case '/api/backup/simple-download': return await handleBackupSimpleDownload(body, env, request);
        case '/api/backup/simple-delete':   return await handleBackupSimpleDelete(body, env, request);
        case '/api/group/kick':       return await handleGroupKick(body, env, request);
        case '/api/group/admin':      return await handleGroupAdmin(body, env, request);
        case '/api/group/transfer':   return await handleGroupTransfer(body, env, request);
        case '/api/group/rename':     return await handleGroupRename(body, env, request);
        case '/api/group/posting':    return await handleGroupPosting(body, env, request);
        case '/api/group/leave':      return await handleGroupLeave(body, env, request);
        case '/api/group/delete':     return await handleGroupDelete(body, env, request);
        case '/api/account/delete':   return await handleAccountDelete(body, env, request);
        case '/api/drop/create':      return await handleDropCreate(body, env, request);
        case '/api/drop/read':        return await handleDropRead(body, env, request);
        case '/api/abuse/record':     return await handleAbuseRecord(body, env, request);
        case '/api/abuse/report':     return await handleAbuseReport(body, env, request);
        default:            return json({ error: 'Not found', code: 'NOT_FOUND' }, 404, request, reqId);
      }
    } catch (e) {
      // Last-resort boundary for any handler that throws unexpectedly. Every other catch
      // in this file logs (see `[kv]`/`[push]`/`[cleanup]`), but this one only ever
      // returned the client a bare rid with nothing recorded server-side to match it —
      // an unanticipated bug here left zero diagnostic trail. Log path + reqId so a
      // client-reported rid is actually correlatable, and the stack so the cause is
      // findable instead of just "something threw somewhere in this route".
      console.error('[unhandled]', path, reqId, e?.stack || e?.message || e);
      return json({ error: 'Server error', code: 'SERVER_ERROR', rid: reqId }, 500, request, reqId);
    }
  }
};

// ============================================================
// SIGNAL — WebRTC signaling (join/offer/answer/ICE)
// Ephemeral: all signaling data has 60s TTL.
// After P2P connects, signaling is no longer needed.
// ============================================================

async function handleSignal(body, ip, env, request, ctx) {
  const room = sanitizeString(body.room, 256);
  const sender = sanitizeString(body.sender, 512);
  const type = sanitizeString(body.type, 32);
  const data = body.data; // Opaque encrypted payload — don't sanitize
  if (!room || !sender || !type) return json({ error: 'room, sender, type required', code: 'MISSING_FIELDS' }, 400, request);
  if (data !== undefined && (typeof data !== 'string' || data.length > 64 * 1024)) return json({ error: 'data too large (max 64KB)', code: 'PAYLOAD_TOO_LARGE' }, 400, request);

  // dm:/call: rooms embed their two member ids sorted — anyone who knows the pair (both
  // are public account ids) could otherwise poll the room and read every typing/read/SDP
  // signal, and a world-readable poll also DELETES what it returns (read = consume), so
  // this was both a metadata leak and a starvation primitive. Require sender to be one of
  // the embedded ids, and when that id has a registered auth root require a fresh
  // signature; unregistered senders stay unsigned for compat — they can only claim an id
  // that has no identity to impersonate.
  const roomM = /^(?:dm|call):([^:]{1,64}):([^:]{1,64})$/.exec(room);
  let authenticated = false;
  if (roomM) {
    if (sender !== roomM[1] && sender !== roomM[2])
      return json({ error: 'sender is not a room member', code: 'NOT_ROOM_MEMBER' }, 403, request);
    const pkRaw = await kvGet(env, `prekey:${sender}`);
    const bundle = pkRaw ? safeJsonParse(pkRaw) : null;
    const edKey = (bundle && typeof bundle.edIdentityKey === 'string' && bundle.edIdentityKey) || null;
    if (edKey) {
      const ts = body.ts;
      const sig = body.sig;
      if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS || typeof sig !== 'string' || !sig)
        return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
      const ok = await verifyEd25519(edKey, utf8ToB64(`breeze-sig:${room}:${sender}:${ts}`), sig);
      if (ok !== true) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
      authenticated = true;
    }
  }

  if (type === 'poll') {
    // Return all signaling messages for this room (excluding own)
    const raw = await kvGet(env, `sig:${room}`);
    if (!raw) return json({ messages: [] }, 200, request);
    const signals = safeJsonParse(raw, []);
    if (!Array.isArray(signals)) return json({ messages: [] }, 200, request);
    const filtered = signals.filter(s => s.sender !== sender);
    // v3.6: Clean consumed signals — keep only unread ones + those <30s old
    const now = Date.now();
    const remaining = signals.filter(s => s.sender === sender || (typeof s.ts === 'number' && Number.isFinite(s.ts) && now - s.ts < 30000));
    if (remaining.length < signals.length) {
      if (remaining.length > 0) await kvPut(env, `sig:${room}`, JSON.stringify(remaining), { expirationTtl: TTL.MIN * 5 });
      else await kvDel(env, `sig:${room}`);
    }
    return json({ messages: filtered }, 200, request);
  }

  // Store signaling message
  const raw = await kvGet(env, `sig:${room}`);
  const parsed = safeJsonParse(raw, []);
  const signals = Array.isArray(parsed) ? parsed : [];
  const signal = { sender, type, data, ts: Date.now() };
  signals.push(signal);
  // Keep last 50 signals, expire in 5 min (allow slow NAT traversal)
  const trimmed = signals.slice(-50);
  const stored = await kvPut(env, `sig:${room}`, JSON.stringify(trimmed), { expirationTtl: TTL.MIN * 5 });
  if (!stored) return json({ error: 'Failed to store signal', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify (same KV last-write-wins class as the message queues): two
  // signaling writes to the same room in the same instant clobber each other —
  // offer+answer crossing, or offer+ICE burst — and the loser got ok while their
  // signal never existed. A lost offer is a call that silently never connects.
  // Re-append if absent; identity is sender+type+ts+data (the ts is ours, so the
  // tuple is unique even when a racer's signal shares the field values).
  const verifyRaw = await kvGet(env, `sig:${room}`);
  const seen = verifyRaw ? safeJsonParse(verifyRaw, []) : [];
  if (Array.isArray(seen) && !seen.some(s => s && s.sender === signal.sender && s.type === signal.type && s.ts === signal.ts && s.data === signal.data)) {
    seen.push(signal);
    await kvPut(env, `sig:${room}`, JSON.stringify(seen.slice(-50)), { expirationTtl: TTL.MIN * 5 });
  }

  if (authenticated && room.startsWith('dm:') && mailboxWsEnabled(env)) {
    const recipient = roomM[1] === sender ? roomM[2] : roomM[1];
    const notify = async () => {
      try {
        const stub = env.MAILBOX_DO.get(env.MAILBOX_DO.idFromName(recipient));
        const res = await stub.fetch('https://mailbox.internal/op', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'signal-wake' }),
        });
        if (!res.ok) throw new Error('signal wake rejected');
      } catch(e) { console.error('[signal-wake]', e?.message ?? e); }
    };
    if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(notify());
    else await notify();
  }
  return json({ ok: true }, 200, request);
}

// ============================================================
// MESSENGER — 1:1 encrypted message relay + presence
// Messages are E2E encrypted (ECDH). Server stores only ciphertext.
// Recipient polls and retrieves. Messages deleted after delivery.
// ============================================================

// Bound a relay queue by approximate serialized BYTES (not just message count), evicting
// oldest first. KV's value limit is 25MB, and the count cap alone (100) doesn't prevent a
// queue of large (up to 256KB) messages from exceeding it — which would make every kvPut
// fail (STORE_FAILED) and wedge the queue, so an offline recipient receives nothing new
// until they poll. FIFO eviction always keeps the newest (just-appended) item, so a normal
// send is never blocked; a best-effort relay drops the oldest undelivered instead. Sizes are
// approximated from the dominant field (payload/envelope) + per-message overhead to stay O(n)
// and serialize only once. maxBytes leaves wide headroom under the 25MB KV cap.
function capQueueBytes(items, sizeOf, maxBytes = 16 * 1024 * 1024) {
  let total = 0;
  for (const it of items) total += sizeOf(it);
  while (items.length > 1 && total > maxBytes) total -= sizeOf(items.shift());
  return items;
}

// ============================================================
// MAILBOX STORE (stage-1 steps 1–2, step 3 limits, 2026-11-13)
//
// Every read/write of a recipient's message queues goes through this
// handle — never kvGet/kvPut/kvDel with a hand-built key. The two queue
// families (plain `inbox:{id}` and sealed `sealed:{id}`), each with its
// `:hwm` high-water mark, plus the sealed family's `:dropped` overflow
// counter, form ONE mailbox per (family, recipient).
//
// Step 3 adds one method to the surface: checkDeposit() →
// { ok: true } | { ok: false, retryAfterSec }. The fair-use quota
// (2026-11-14, USAGE_QUOTA above) rides the same method and the same
// op: a quota denial is { ok: false, retryAfterSec, quotaExceeded:
// true, quotaScope: 'daily' | 'monthly', quotaLimit }, checked and
// recorded atomically with the frequency gate, and a denial by either
// layer records nothing in the other. It is the per-mailbox
// deposit frequency gate the router's rate-limit comment long deferred
// ("a true cross-isolate per-user limit needs a Durable Object"): the
// DO backend checks-and-records atomically inside the recipient's DO
// against DEPOSIT_LIMIT, with ONE window spanning both families (step 2:
// "per-mailbox limits span the whole mailbox"). The KV backend is a
// documented no-op — a KV counter would spend the scarce write quota on
// a check that eventual consistency makes racy anyway, so enforcement
// exists exactly when MAILBOX_BACKEND=do, the same flag doctrine as the
// backends themselves. RPC failure fails OPEN ({ ok: true }): the gate
// is a mitigation layer, not a correctness invariant — a DO outage must
// not take down sealed delivery, and the queue caps (100 entries /
// 16 MB via capQueueBytes) still bound what a flood can store.
//
// The quota layer counts DEPOSITS ONLY, as the proxy for the whole
// delivery cycle (COST_MODEL §2.3 counts the cycle as one unit, and
// polls/acks are bounded by deposits: nothing can be acked that was
// never deposited, and a poll that returns mail is paid for by the
// deposit that put it there). Polls themselves are deliberately NOT
// counted: an idle poll is the cheapest op in the system (1 DO
// request + 1 row read on the DO backend), its volume is set by
// online time rather than usage — the fixed-cost problem COST_MODEL
// §7 and the P2P plan address structurally — and counting it would
// spend a counter WRITE per poll, i.e. buy the most expensive metered
// op to meter one of the cheapest. Signal/presence polling is
// likewise out of scope here: signal rooms are keyed by room, not by
// identity, so there is no per-identity counter they could honestly
// charge; their reduction is the P2P plan's step, not a quota's.
//
// Two backends honour this surface, selected by MAILBOX_BACKEND:
//
// - kv (default): the step-1 implementation — one KV value per queue,
//   deliberately behaviour-identical to the raw helper calls it
//   replaced: same keys, same TTLs, same contracts (read →
//   string|null, write/delete → boolean).
// - do (step 2): one MailboxDO instance per recipient (see the class
//   below) holding BOTH families in Durable Object storage — strong
//   consistency and per-mailbox serialization instead of KV's
//   read-modify-write on an eventually-consistent value. Migration is
//   drain-based: on first DO access for a recipient the DO seeds
//   itself from the KV copies, then the KV copies are deleted; no
//   dual-write window. MAILBOX_BACKEND only takes effect when the
//   MAILBOX_DO binding is present; anything else stays on KV, so a
//   misconfigured deploy degrades to the pre-step-2 behaviour instead
//   of losing queues.
//
// The handlers above the seam are backend-agnostic. D16 stage 2
// moved the append itself behind the seam as one composite op
// (appendQueue, claimPoll and acknowledge): on the DO
// backend the op runs inside MailboxCore's
// per-mailbox serialization and is exactly-once; the KV methods carry
// the stage-1 read-back recovery the handlers used to run inline.
// SECURITY.md states the two tiers; the staged remainder is in
// docs/MAILBOX_STAGE1_PLAN.md.
// Non-mailbox storage (prekey bundles, groups, …) stays on the kv*
// helpers by design. Presence was the one other write-budget consumer
// of the same class; it got its own seam in step 4 (PRESENCE STORE,
// below the MailboxDO class) rather than joining this one.
// ============================================================
function mailboxBackend(env) {
  return env.MAILBOX_BACKEND === 'do' && env.MAILBOX_DO ? 'do' : 'kv';
}

function mailboxStoreForKey(env, queueKey) {
  return mailboxBackend(env) === 'do'
    ? doMailboxStoreForKey(env, queueKey)
    : kvMailboxStoreForKey(env, queueKey);
}

// Keep read-modify-write sections exclusive within one isolate and KV
// binding. Never share I/O promises across Worker requests. Other isolates
// can still race us, so KV also checks for visible changes and lost writes.
const activeSealedUpdates = new WeakMap();
async function kvSealedUpdate(kv, key, kind, operation) {
  if (!kv) return null;
  let mailboxes = activeSealedUpdates.get(kv);
  if (!mailboxes) {
    mailboxes = new Map();
    activeSealedUpdates.set(kv, mailboxes);
  }
  // A cancelled request may never reach finally. Expire its marker so it
  // cannot prevent later receipts for the lifetime of the isolate.
  const previous = mailboxes.get(key);
  const current = previous?.until > Date.now() ? previous : null;
  // A poll can claim an already written deposit during its read-back.
  // If a repair is needed it must incorporate that claim's marker.
  if (current && !(kind === 'poll' && current.verifying && !current.polling)) return null;
  const state = current || { count: 0, until: Date.now() + TTL.MIN * 1000 };
  mailboxes.set(key, state);
  if (kind === 'poll') state.polling = true;
  state.count++;
  try { return await operation(state); }
  finally {
    if (kind === 'poll') state.polling = false;
    state.count--;
    if (!state.count && mailboxes.get(key) === state) mailboxes.delete(key);
  }
}

function kvMailboxStoreForKey(env, queueKey) {
  const hwmKey = `${queueKey}:hwm`;
  const droppedKey = `${queueKey}:dropped`;
  const kind = queueKey.slice(0, queueKey.indexOf(':'));
  const store = {
    queueKey,
    readQueue: () => kvGet(env, queueKey),
    writeQueue: (value, ttlSec) => kvPut(env, queueKey, value, { expirationTtl: ttlSec }),
    deleteQueue: () => kvDel(env, queueKey),
    readHwm: () => kvGet(env, hwmKey),
    writeHwm: (value, ttlSec) => kvPut(env, hwmKey, value, { expirationTtl: ttlSec }),
    deleteHwm: () => kvDel(env, hwmKey),
    readDropped: () => kvGet(env, droppedKey),
    writeDropped: (value, ttlSec) => kvPut(env, droppedKey, value, { expirationTtl: ttlSec }),
    deleteDropped: () => kvDel(env, droppedKey),
    // No per-mailbox deposit gate on KV (see the store header), and
    // no fair-use quota either — both ride the same op: always ok.
    checkDeposit: async () => ({ ok: true }),
    // D16 stage 2 (KV tier): the append as ONE store call. KV has no
    // serialization to move it into, so this method carries the
    // stage-1 semantics unchanged — for the sealed family: write,
    // read back, and if a racing writer's last-write-wins put erased
    // the entry, re-append and READ BACK AGAIN, up to
    // SEALED_MAX_REPAIRS rounds (identity is the envelope itself,
    // never the ts — a racer's entry can share the millisecond). A
    // send still unseen after every round reports `unconfirmed` so
    // the handler fails honestly (STORE_UNCONFIRMED) instead of
    // answering a delivery that never landed; each repair bumps the
    // recovery count folded into the queue value, surfaced once by
    // the recipient's next poll claim. A repair carries forward the
    // latest poll mark. The plain family carries its own
    // read-back (identity is the server-assigned msg.id) and the
    // tail+hwm ts recompute. Best-effort with verified recovery, NOT
    // exactly-once — the DO tier's append op is the exactly-once one
    // (SECURITY.md states the tiers).
    appendQueue: async (item, ttlSec, update) => {
      if (kind === 'sealed') {
        const envelope = item?.envelope;
        if (typeof envelope !== 'string' || !envelope) return { ok: false };
        // A failed read is not an empty mailbox. In particular a verification
        // error cannot supply the base for a repair write.
        let existing;
        try { existing = await kvGet(env, queueKey, true); }
        catch { return { ok: false }; }
        const { q: queue, hwm: queueHwm, rc: queueRc } = parseSealedQueue(existing);
        // A previous attempt may have committed before its read-back failed.
        const duplicate = queue.find(row => row.envelope === envelope);
        if (duplicate) return { ok: true, duplicate: true, ts: duplicate.ts };
        const newTs = nextSealedTimestamp(queue, queueHwm);
        const ackId = crypto.randomUUID().replace(/-/g, '');
        queue.push({ envelope, ts: newTs, ackId });
        const trimmed = capQueueBytes(queue.slice(-100), m => (typeof m.envelope === 'string' ? m.envelope.length : 0) + 128);
        const droppedNow = queue.length - trimmed.length;
        if (droppedNow > 0) {
          const prev = parseInt(await kvGet(env, droppedKey) || '0') || 0;
          await kvPut(env, droppedKey, String(Math.min(prev + droppedNow, 99999)), { expirationTtl: TTL.WEEK });
        }
        const stored = await kvPut(env, queueKey, sealedQueueValue(trimmed, queueHwm, queueRc), { expirationTtl: ttlSec });
        if (!stored) return { ok: false };
        const mine = (m) => m && typeof m.envelope === 'string'
          && m.envelope.length === envelope.length && m.envelope === envelope;
        let repairs = 0;
        for (;;) {
          let snap;
          update.verifying = true;
          try { snap = parseSealedQueue(await kvGet(env, queueKey, true)); }
          catch { return { ok: false, unconfirmed: true }; }
          finally { update.verifying = false; }
          const found = snap.q.find(mine);
          // A racing poll may have already installed a newer high-water
          // mark and a short grace deadline. Leave its write intact.
          if (found) return { ok: true, ts: found.ts };
          if (update.polling || repairs >= SEALED_MAX_REPAIRS) return { ok: false, unconfirmed: true };
          // The verification read could predate a poll's claim. Refresh
          // under exclusive access before building a replacement queue.
          try { snap = parseSealedQueue(await kvGet(env, queueKey, true)); }
          catch { return { ok: false, unconfirmed: true }; }
          const recovered = snap.q.find(mine);
          if (recovered) return { ok: true, ts: recovered.ts };
          // Recompute the re-append ts from the CURRENT tail: reusing
          // newTs could re-enter with a ts equal to the racing
          // winner's, and an ack filtering on `m.ts > hwm` would then
          // delete this envelope unpolled (audit 2026-11-13 §2.3).
          const reTs = nextSealedTimestamp(snap.q, snap.hwm, newTs);
          snap.q.push({ envelope, ts: reTs, ackId });
          const requeued = capQueueBytes(snap.q.slice(-100), (m) => (typeof m.envelope === 'string' ? m.envelope.length : 0) + 128);
          repairs++;
          // The count written is the snapshot's plus THIS send's
          // repair rounds: a clobbered repair takes its own increment
          // with it, so snapshot-only counting would under-report
          // exactly the multi-clobber cases the count exists to catch.
          const repaired = await kvPut(env, queueKey, sealedQueueValue(requeued, snap.hwm, snap.rc + repairs), { expirationTtl: ttlSec });
          if (!repaired) return { ok: false, unconfirmed: true };
        }
      }
      // Plain inbox: the same read-modify-write shape, with the
      // read-back keyed on the server-assigned msg.id (unique per
      // message, so it cannot false-positive on a racer's entry) and
      // the re-append ts recomputed from the current tail AND the
      // persistent hwm, so the recovered message stays strictly above
      // the recipient's poll cursor.
      const existing = await kvGet(env, queueKey);
      const inboxParsed = existing ? safeJsonParse(existing, []) : [];
      const inbox = Array.isArray(inboxParsed) ? inboxParsed : [];
      const hwmRaw = await kvGet(env, hwmKey);
      const hwmParsed = hwmRaw !== null ? parseInt(hwmRaw) : NaN;
      const inboxHwm = Number.isFinite(hwmParsed) ? hwmParsed : null;
      const msg = { ...item };
      // Strictly-increasing ts against the tail, then past the
      // persistent hwm (the §4 residual anchor that survives drains).
      if (inbox.length > 0) {
        const lastStoredTs = inbox[inbox.length - 1].ts;
        if (Number.isFinite(lastStoredTs) && msg.ts <= lastStoredTs) msg.ts = lastStoredTs + 1;
      }
      if (inboxHwm !== null && msg.ts <= inboxHwm) msg.ts = inboxHwm + 1;
      inbox.push(msg);
      const trimmed = capQueueBytes(inbox.slice(-100), m => (typeof m.payload === 'string' ? m.payload.length : 0) + 1024);
      const noteDropped = async (n) => {
        if (n <= 0) return;
        const prev = parseInt(await kvGet(env, droppedKey) || '0') || 0;
        await kvPut(env, droppedKey, String(Math.min(prev + n, 99999)), { expirationTtl: TTL.WEEK });
      };
      await noteDropped(inbox.length - trimmed.length);
      const stored = await kvPut(env, queueKey, JSON.stringify(trimmed), { expirationTtl: ttlSec });
      if (!stored) return { ok: false };
      let storedTs = msg.ts;
      const verifyRaw = await kvGet(env, queueKey);
      const seenInbox = verifyRaw ? safeJsonParse(verifyRaw, []) : [];
      if (Array.isArray(seenInbox) && !seenInbox.some(m => m && m.id === msg.id)) {
        const tail = seenInbox.length > 0 ? seenInbox[seenInbox.length - 1] : null;
        let reTs = msg.ts;
        if (tail && Number.isFinite(tail.ts)) reTs = Math.max(reTs, tail.ts + 1);
        if (inboxHwm !== null) reTs = Math.max(reTs, inboxHwm + 1);
        seenInbox.push({ ...msg, ts: reTs });
        const reTrimmed = capQueueBytes(seenInbox.slice(-100), m => (typeof m.payload === 'string' ? m.payload.length : 0) + 1024);
        await noteDropped(seenInbox.length - reTrimmed.length);
        if (await kvPut(env, queueKey, JSON.stringify(reTrimmed), { expirationTtl: ttlSec })) storedTs = reTs;
      }
      // Advance the persistent hwm to the newest ts this append stored
      // (best-effort: a failed hwm write degrades to pre-fix behaviour).
      if (inboxHwm === null || storedTs > inboxHwm) {
        await kvPut(env, hwmKey, String(storedTs), { expirationTtl: ttlSec });
      }
      return { ok: true, ts: storedTs };
    },
    // S08 (KV tier): the poll claim as a read-modify-write — the same
    // shape the handler used before, so on KV it stays best-effort:
    // two racing polls can still both read the count before either
    // reset lands. The DO tier's poll-claim op is the atomic one.
    // Returns the claimed count, 0 when the queue is absent (nothing
    // claimed, nothing reset — a later poll retries), or null when
    // the reset write failed (the count stays stored for a later poll).
    claimPoll: async (hwm, ttlSec, polledTail, polledValue) => {
      let raw;
      try { raw = await kvGet(env, queueKey, true); }
      catch { return null; }
      // KV reads can lag in either direction. A different snapshot is
      // unsafe to rewrite even if its tail appears to be older.
      if (polledValue !== undefined && raw !== polledValue) return null;
      if (raw === null) return 0;
      const { q, hwm: curHwm, rc, graceUntil: previous } = parseSealedQueue(raw);
      const newHwm = Number.isFinite(hwm) ? Math.max(curHwm || 0, hwm) : curHwm;
      // KV allows one write per key per second. Rewriting a live claim on
      // every retry would continually consume the following ACK's write.
      if (!rc && previous > Date.now() + TTL.MIN * 1000 && newHwm === curHwm) return 0;
      const graceUntil = sealedPollDeadline(q, polledTail, ttlSec, previous);
      const ok = await kvPut(env, queueKey, sealedQueueValue(q, newHwm, 0, graceUntil), { expirationTtl: sealedTtl(graceUntil) });
      return ok ? rc : null;
    },
    // KV has no compare-and-swap. Recheck after computing the receipt set
    // and rebase on a visible intervening change. If the snapshot keeps
    // moving, leave the queue intact and let the client retry.
    acknowledge: async ackIds => {
      let raw = await kvGet(env, queueKey, true);
      for (let attempt = 0; attempt <= SEALED_MAX_REPAIRS; attempt++) {
        const { kept, value, graceUntil, clearHwm } = await confirmSealed(raw, queueKey, ackIds,
          () => kvGet(env, hwmKey, true));
        const latest = await kvGet(env, queueKey, true);
        if (latest !== raw) {
          // A legacy ACK cannot be rebound to a newer reader's poll.
          if (ackIds === null) return null;
          raw = latest;
          continue;
        }
        if (value === undefined) return kept;
        const ok = value === null ? await kvDel(env, queueKey)
          : await kvPut(env, queueKey, value, { expirationTtl: sealedTtl(graceUntil) });
        // Do not write again on a mismatch. A later poll can safely
        // reconcile the surviving rows, including any new deposits.
        if (!ok || await kvGet(env, queueKey, true) !== value) return null;
        if (clearHwm) await kvDel(env, hwmKey);
        return kept;
      }
      return null;
    },
  };
  if (kind !== 'sealed') return store;
  return {
    ...store,
    appendQueue: async (item, ttl) => (await kvSealedUpdate(env.KV, queueKey, 'append',
      update => store.appendQueue(item, ttl, update))) ?? { ok: false },
    claimPoll: (...args) => kvSealedUpdate(env.KV, queueKey, 'poll', () => store.claimPoll(...args)),
    acknowledge: ids => kvSealedUpdate(env.KV, queueKey, 'ack', () => store.acknowledge(ids)),
  };
}

// The mailbox of one recipient in one queue family ('inbox' | 'sealed').
function mailboxStore(env, kind, userId) {
  return mailboxStoreForKey(env, `${kind}:${userId}`);
}

// Key names of every stored entry in a queue family, satellite keys
// (`:hwm`) included — account deletion's sent-copies sweep lists the
// 'inbox' family and skips the satellites by suffix.
// NOTE (step 2): this lists the KV namespace only. Under
// MAILBOX_BACKEND=do a drained mailbox no longer exists in KV and DO
// instances cannot be enumerated, so the sweep reaches only
// not-yet-drained mailboxes; sent copies inside drained mailboxes are
// bounded by the 7-day queue TTL — the same doctrine the sweep already
// applies to sealed copies, which it deliberately never touches.
async function listMailboxKeys(env, kind) {
  return kvListNames(env, `${kind}:`);
}

// In-flight deletions for BOTH of a user's mailboxes: exactly the six
// keys handleAccountDelete used to enumerate by hand (queue, hwm and
// dropped counter per family — the plain family gained its dropped
// counter with the D4 honesty fix). Returned as promises so the caller
// folds them into its own Promise.all batch unchanged. A leftover hwm would
// anchor a re-registered id to a stale delivery cursor (and a leftover
// sealed hwm leaks the last-delivery ts), so satellites are erased
// with the queues, not left to their TTLs.
// Under the DO backend the five calls above erase the DO copy (the
// store routes there), and the SAME five keys are additionally deleted
// from KV: a mailbox that was never drained lives only in KV, and
// account deletion must not leave that pre-migration copy behind.
function eraseMailboxes(env, userId) {
  const plain = mailboxStore(env, 'inbox', userId);
  const sealed = mailboxStore(env, 'sealed', userId);
  const dels = [
    plain.deleteQueue(),
    plain.deleteHwm(),
    plain.deleteDropped(),
    sealed.deleteQueue(),
    sealed.deleteHwm(),
    sealed.deleteDropped(),
  ];
  if (mailboxBackend(env) === 'do') {
    const kvPlain = kvMailboxStoreForKey(env, `inbox:${userId}`);
    const kvSealed = kvMailboxStoreForKey(env, `sealed:${userId}`);
    dels.push(
      kvPlain.deleteQueue(),
      kvPlain.deleteHwm(),
      kvPlain.deleteDropped(),
      kvSealed.deleteQueue(),
      kvSealed.deleteHwm(),
      kvSealed.deleteDropped(),
    );
  }
  return dels;
}

// ============================================================
// MAILBOX CORE (stage-2 step 1, decision D1 in docs/RELAY_STAGE2_PLAN.md)
//
// The execution half of the mailbox op protocol, factored out of
// MailboxDO.fetch: op dispatch and validation, the { v, exp } entry
// semantics, the per-mailbox deposit gate, and the queue-changed
// wake-up signal. One core serves ONE recipient's mailbox — both queue
// families plus the presence record — exactly like one DO instance,
// and it lives here rather than in a separate file because the
// deployed worker is a single self-contained module (zero imports);
// the step-2 Node host imports it from here, as the tests do.
//
// Everything host-specific is injected:
// - storage: a single-key get/put/delete with Durable Object storage
//   semantics (get → the stored value, or undefined when absent). The
//   core's raw keys are the DO's own storage layout ('inbox:queue',
//   'sealed:hwm', 'presence', 'deposits'), so the DO's stored data is
//   untouched by the move; a SQLite host namespaces one storage
//   adapter per recipient (server/sqlite-mailbox-storage.js).
// - onQueueChanged(family): the wake-up fan-out, invoked after a
//   queue put lands. The DO adapter maps it to its hibernation socket
//   registry; other hosts may omit it.
// - seedMailbox / seedPresence(userId): optional first-access hooks,
//   awaited after validation and before the op runs. The DO adapter
//   supplies its KV drain migrations; hosts with nothing to drain
//   omit them. A hook must not throw (the DO's never do — a failed
//   drain retries on the next access instead).
//
// execute() answers { status, body } — the HTTP status and JSON
// payload MailboxDO used to build its Response from — and never
// touches Response or any other host global, so the core runs
// anywhere. Calls are serialized per core instance through a promise
// chain: the deposit gate's check-and-record stays atomic even on a
// host whose storage would interleave the reads and writes across
// awaits. On the DO the chain merely restates the serialization the
// runtime already provides.
// ============================================================
export class MailboxCore {
  constructor({ storage, onQueueChanged = null, seedMailbox = null, seedPresence = null }) {
    this._storage = storage;
    this._onQueueChanged = onQueueChanged;
    this._seedMailbox = seedMailbox;
    this._seedPresence = seedPresence;
    this._tail = Promise.resolve();
  }

  // Execute one op-protocol request ({ op, family, slot, value?,
  // ttlSec?, userId }), in arrival order: an op starts only after the
  // previous op for this mailbox has settled.
  async execute(body) {
    const run = this._tail.then(() => this._execute(body || {}));
    this._tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async _execute(body) {
    const { op, family, slot, userId } = body;
    if (op === 'signal-wake') {
      try {
        const sigGen = (await this._storage.get('sigGen') || 0) + 1;
        await this._storage.put('sigGen', sigGen);
        if (this._onQueueChanged) this._onQueueChanged('signal');
        return { status: 200, body: { ok: true } };
      } catch(e) {
        console.error('[signal-wake] generation failed:', e?.message ?? e);
        return { status: 500, body: { ok: false } };
      }
    }
    // family 'presence' (stage-1 step 4) is this recipient's single
    // presence record, stored under the key 'presence'; its only slot
    // is 'record'. It shares the { v, exp } entry shape and the
    // get/put/del ops with the mailbox families below.
    const isPresence = family === 'presence';
    if (!isPresence && family !== 'inbox' && family !== 'sealed') return { status: 400, body: { ok: false } };
    // 'deposit' (stage-1 step 3) is a mailbox-wide op: it carries no
    // slot and is meaningless for the presence record.
    if (op === 'deposit' && isPresence) return { status: 400, body: { ok: false } };
    // Composite ops (append / poll-claim / acknowledge): slot-less and
    // mailbox-family only. Each runs its whole read-modify-write
    // inside this serialized execute() — that is what makes it atomic
    // where the plain get/put ops are not.
    if (op === 'append' || op === 'poll-claim' || op === 'acknowledge') {
      if (isPresence || (op !== 'append' && family !== 'sealed')) return { status: 400, body: { ok: false } };
      if (op === 'acknowledge') {
        const legacy = body.legacy === true && body.ackIds === null;
        if (!userId || (!legacy && !validAckIds(body.ackIds))) return { status: 400, body: { ok: false } };
      }
      if (typeof userId === 'string' && userId && this._seedMailbox) await this._seedMailbox(userId);
      try {
        if (op === 'acknowledge') return await this._acknowledge(body);
        return op === 'append' ? await this._append(family, body) : await this._pollClaim(body);
      } catch (e) {
        console.error('[mailbox-core] storage op failed:', e?.message ?? e);
        return { status: 500, body: { ok: false } };
      }
    }
    if (op !== 'deposit' && (isPresence ? slot !== 'record' : (slot !== 'queue' && slot !== 'hwm' && slot !== 'dropped'))) return { status: 400, body: { ok: false } };
    if (typeof userId === 'string' && userId) {
      if (isPresence) { if (this._seedPresence) await this._seedPresence(userId); }
      else if (this._seedMailbox) await this._seedMailbox(userId);
    }
    const st = this._storage;
    const key = isPresence ? 'presence' : `${family}:${slot}`;
    try {
      if (op === 'deposit') {
        // Stage-1 step 3: per-mailbox deposit frequency gate. ONE log
        // per recipient spanning both families (the limits are a
        // property of the mailbox, not of one queue), pruned to the
        // hour window on every admitted call, so the stored log never
        // exceeds HOUR_MAX entries. Check-and-record is atomic here
        // because execute() serializes this mailbox's ops (on the DO,
        // the runtime serialized them before this class existed). The
        // log is deliberately NOT erased by the slot deletes account
        // deletion performs: it is rate-limit state, not mailbox
        // content, and a re-registered id inherits at most an hour of
        // window instead of a reset button.
        const now = Date.now();
        // D31 gate fold (COST_MODEL §7 lever 2): the frequency log and the
        // usage counters below are ONE 'gate' record, written once per
        // admitted deposit — they share this op, this lifecycle, and the
        // same "budget state, not mailbox content" status, so keeping them
        // in two rows bought nothing. Legacy 'deposits'/'usage' rows from
        // before the fold are read as a fallback and deleted by the first
        // admitted deposit that rewrites the gate, so no mailbox loses
        // its rate window or its spent budget in the transition (a denial
        // still records nothing, in either form).
        const gateRaw = await st.get('gate');
        const gate = (gateRaw && typeof gateRaw === 'object') ? gateRaw : null;
        let rawLog, rawUsage, legacyGate = false;
        if (gate) { rawLog = gate.log; rawUsage = gate.usage; }
        else {
          rawLog = await st.get('deposits');
          rawUsage = await st.get('usage');
          legacyGate = rawLog !== undefined || rawUsage !== undefined;
        }
        const log = Array.isArray(rawLog)
          ? rawLog.filter(t => Number.isFinite(t) && now - t < DEPOSIT_LIMIT.HOUR_WINDOW_MS)
          : [];
        const inMin = log.filter(t => now - t < DEPOSIT_LIMIT.MIN_WINDOW_MS);
        if (inMin.length >= DEPOSIT_LIMIT.MIN_MAX) {
          return { status: 200, body: { ok: false, retryAfterSec: Math.max(1, Math.ceil((inMin[0] + DEPOSIT_LIMIT.MIN_WINDOW_MS - now) / 1000)) } };
        }
        if (log.length >= DEPOSIT_LIMIT.HOUR_MAX) {
          return { status: 200, body: { ok: false, retryAfterSec: Math.max(1, Math.ceil((log[0] + DEPOSIT_LIMIT.HOUR_WINDOW_MS - now) / 1000)) } };
        }
        // Fair-use usage quota (2026-11-14, USAGE_QUOTA / COST_MODEL
        // §10): this mailbox's day/month deposit budgets. The limits
        // arrive in the op body from the worker-side store
        // (usageQuotaConfig(env)) because the core never sees env;
        // hosts that send none get no counting at all. Checked BEFORE
        // anything is recorded, so a quota denial leaves the
        // frequency log untouched just as a frequency denial leaves
        // the usage record untouched — neither gate's denial is
        // itself a billable event. Windows are UTC calendar day and
        // month; retryAfterSec runs to the window's end. The usage
        // record ({ d, dc, m, mc }) is budget state, not mailbox
        // content — like the log above it is NOT erased by the slot
        // deletes account deletion performs, so delete-and-re-register
        // inherits the spent budget instead of a reset button. Since
        // the D31 fold it rides inside the 'gate' record, so the layer
        // costs no extra put: the cycle is 4 row-writes total.
        const quota = (body.quota && Number.isFinite(body.quota.daily) && Number.isFinite(body.quota.monthly)
          && body.quota.daily > 0 && body.quota.monthly > 0) ? body.quota : null;
        let usageNext = null;
        if (quota) {
          const dNow = new Date(now);
          const dayKey = dNow.toISOString().slice(0, 10);
          const monthKey = dayKey.slice(0, 7);
          const u = (rawUsage && typeof rawUsage === 'object') ? rawUsage : {};
          const dayCount = (u.d === dayKey && Number.isFinite(u.dc)) ? u.dc : 0;
          const monthCount = (u.m === monthKey && Number.isFinite(u.mc)) ? u.mc : 0;
          if (dayCount >= quota.daily) {
            const next = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth(), dNow.getUTCDate() + 1);
            return { status: 200, body: { ok: false, quotaExceeded: true, quotaScope: 'daily', quotaLimit: quota.daily, retryAfterSec: Math.max(1, Math.ceil((next - now) / 1000)) } };
          }
          if (monthCount >= quota.monthly) {
            const next = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth() + 1, 1);
            return { status: 200, body: { ok: false, quotaExceeded: true, quotaScope: 'monthly', quotaLimit: quota.monthly, retryAfterSec: Math.max(1, Math.ceil((next - now) / 1000)) } };
          }
          usageNext = { d: dayKey, dc: dayCount + 1, m: monthKey, mc: monthCount + 1 };
        }
        log.push(now);
        // Carry the previous usage record when this deposit did not
        // update it (quota not configured on this call): folding must
        // not erase a spent budget the operator may re-enable.
        const usageCarry = usageNext || (rawUsage && typeof rawUsage === 'object' ? rawUsage : null);
        await st.put('gate', { log, usage: usageCarry });
        if (legacyGate) { await st.delete('deposits'); await st.delete('usage'); }
        return { status: 200, body: { ok: true } };
      }
      if (op === 'get') {
        const signalInfo = body.signalGeneration && !isPresence && slot === 'queue' ? { sigGen: await st.get('sigGen') || 0 } : {};
        const entry = await st.get(key);
        if (!entry || typeof entry.v !== 'string') return { status: 200, body: { ok: true, value: null, ...signalInfo } };
        if (entry.exp !== null && entry.exp !== undefined && Date.now() >= entry.exp) {
          await st.delete(key);
          return { status: 200, body: { ok: true, value: null, ...signalInfo } };
        }
        return { status: 200, body: { ok: true, value: entry.v, ...signalInfo } };
      }
      if (op === 'put') {
        const ttl = Number.isFinite(body.ttlSec) ? body.ttlSec : null;
        await st.put(key, {
          v: String(body.value),
          exp: ttl !== null ? Date.now() + Math.max(ttl, 0) * 1000 : null,
        });
        // A queue rewrite is a deposit landing (a send, or the send
        // path's read-back re-append): wake the mailbox's sockets so
        // a foreground client polls now instead of at its next timer
        // tick (stage-1 step 5). Poll-cleanup writes also pass here;
        // the extra wake costs the owner one empty poll, and a poll
        // that changes nothing writes nothing back — no notify loop.
        // The callback is best-effort: the write has already landed,
        // so a fan-out failure must not fail the op.
        if (slot === 'queue' && this._onQueueChanged) {
          try { this._onQueueChanged(family); } catch { /* socket already gone; polling still delivers */ }
        }
        return { status: 200, body: { ok: true } };
      }
      if (op === 'del') {
        await st.delete(key);
        return { status: 200, body: { ok: true } };
      }
    } catch (e) {
      console.error('[mailbox-core] storage op failed:', e?.message ?? e);
      return { status: 500, body: { ok: false } };
    }
    return { status: 400, body: { ok: false } };
  }

  // Entry read with the get op's expiry semantics: an expired entry
  // reads as absent (the next write replaces it).
  async _readLiveValue(key) {
    const e = await this._storage.get(key);
    if (!e || typeof e.v !== 'string') return null;
    if (e.exp !== null && e.exp !== undefined && Date.now() >= e.exp) return null;
    return e.v;
  }

  // D16 stage 2: the composite append. The dedup check, the
  // strictly-increasing ts assignment, the 100-entry / byte caps and
  // the dropped accounting all happen HERE, inside the per-mailbox
  // serialization — so on this backend an append is exactly-once: no
  // second writer can interleave between the read and the write, and
  // a duplicate (the same envelope for sealed; the same server id for
  // the plain family) is answered from the stored queue itself rather
  // than a per-isolate memory. The KV store's appendQueue keeps the
  // stage-1 verified-recovery semantics instead — SECURITY.md states
  // the two tiers plainly.
  async _append(family, body) {
    const st = this._storage;
    const item = body.item;
    if (!item || typeof item !== 'object') return { status: 400, body: { ok: false } };
    const ttl = Number.isFinite(body.ttlSec) ? body.ttlSec : null;
    const exp = ttl !== null ? Date.now() + Math.max(ttl, 0) * 1000 : null;
    const qKey = `${family}:queue`;
    const raw = await this._readLiveValue(qKey);
    let dropped = 0;
    let result;
    if (family === 'sealed') {
      const env = item.envelope;
      if (typeof env !== 'string' || !env) return { status: 400, body: { ok: false } };
      const { q, hwm, rc } = parseSealedQueue(raw);
      const dup = q.find(e => e && e.envelope === env);
      if (dup) return { status: 200, body: { ok: true, duplicate: true, ts: dup.ts } };
      // Strictly-increasing ts: handleSealedAck filters on `m.ts > hwm`,
      // so an entry sharing the last entry's millisecond would be acked
      // away unpolled (the handler-side bump this replaces raced across
      // isolates; here the tail read and the write are one step).
      const ts = nextSealedTimestamp(q, hwm);
      q.push({ envelope: env, ts, ackId: crypto.randomUUID().replace(/-/g, '') });
      const trimmed = capQueueBytes(q.slice(-100), m => (typeof m.envelope === 'string' ? m.envelope.length : 0) + 128);
      dropped = q.length - trimmed.length;
      await st.put(qKey, { v: sealedQueueValue(trimmed, hwm, rc), exp });
      result = { ok: true, ts };
    } else {
      if (typeof item.payload !== 'string' || !item.payload) return { status: 400, body: { ok: false } };
      if (!Number.isFinite(item.ts)) return { status: 400, body: { ok: false } };
      let msgs = [];
      if (raw) { try { const p = JSON.parse(raw); if (Array.isArray(p)) msgs = p; } catch { msgs = []; } }
      if (item.id) {
        const dup = msgs.find(m => m && m.id === item.id);
        if (dup) return { status: 200, body: { ok: true, duplicate: true, ts: dup.ts } };
      }
      // Strictly-increasing ts against BOTH anchors — the current tail
      // and the persistent hwm (which survives the queue draining to
      // empty, when the tail anchor is gone) — so the poll cursor
      // `m.ts > lastTs` can never skip a stored message.
      const hwmRaw = await this._readLiveValue(`${family}:hwm`);
      const hwmParsed = hwmRaw !== null ? parseInt(hwmRaw, 10) : NaN;
      const hwm = Number.isFinite(hwmParsed) ? hwmParsed : null;
      let ts = item.ts;
      const tail = msgs.length > 0 ? msgs[msgs.length - 1].ts : null;
      if (Number.isFinite(tail) && ts <= tail) ts = tail + 1;
      if (hwm !== null && ts <= hwm) ts = hwm + 1;
      msgs.push({ ...item, ts });
      const trimmed = capQueueBytes(msgs.slice(-100), m => (typeof m.payload === 'string' ? m.payload.length : 0) + 1024);
      dropped = msgs.length - trimmed.length;
      await st.put(qKey, { v: JSON.stringify(trimmed), exp });
      await st.put(`${family}:hwm`, { v: String(ts), exp });
      result = { ok: true, ts };
    }
    if (dropped > 0) {
      // Overflow drops the OLDEST entries; count them so the
      // recipient's next poll can say "N messages were lost".
      const prev = parseInt(await this._readLiveValue(`${family}:dropped`) || '0', 10) || 0;
      await st.put(`${family}:dropped`, { v: String(Math.min(prev + dropped, 99999)), exp: Date.now() + TTL.WEEK * 1000 });
      result.dropped = dropped;
    }
    // A deposit landed: wake the mailbox's sockets (the put op's rule).
    if (this._onQueueChanged) {
      try { this._onQueueChanged(family); } catch { /* socket already gone; polling still delivers */ }
    }
    return { status: 200, body: result };
  }

  // Run the entire receipt update on the same serial queue as new deposits.
  async _acknowledge({ userId, ackIds }) {
    const key = 'sealed:queue';
    const raw = await this._readLiveValue(key);
    const { kept, value, graceUntil, clearHwm } = await confirmSealed(raw, 'sealed:' + userId, ackIds,
      () => this._readLiveValue('sealed:hwm'));
    if (value === null) await this._storage.delete(key);
    else if (value !== undefined) await this._storage.put(key, { v: value, exp: graceUntil ?? Date.now() + TTL.WEEK * 1000 });
    if (clearHwm) await this._storage.delete('sealed:hwm');
    return { status: 200, body: { ok: true, kept } };
  }

  // S08: claim a sealed poll's recovery count. The grace rewrite
  // (fold the new hwm in, reset rc to 0) and the read of the count
  // being surfaced are ONE serialized step, so exactly one poll
  // claims a given count. The handler-side sequence it replaces
  // (read rc → rewrite → surface the pre-read count) let two racing
  // polls both surface the same count, and an EMPTY poll never
  // rewrote at all, re-surfacing the count on every poll until a
  // message arrived. An absent queue claims nothing, writes nothing.
  async _pollClaim(body) {
    const st = this._storage;
    const key = 'sealed:queue';
    const raw = await this._readLiveValue(key);
    if (raw === null) {
      // A legacy batch read before another ACK cleared the mailbox
      // has nowhere to record its boundary. Ask that reader to re-poll.
      const missingBatch = body.polledTail !== undefined && body.hwm > 0;
      return { status: 200, body: { ok: true, claimed: missingBatch ? null : 0 } };
    }
    const { q, hwm, rc, graceUntil: previous } = parseSealedQueue(raw);
    const newHwm = Number.isFinite(body.hwm) ? Math.max(hwm || 0, body.hwm) : hwm;
    const graceUntil = sealedPollDeadline(q, body.polledTail, body.ttlSec, previous);
    const exp = graceUntil ?? (Number.isFinite(body.ttlSec) ? Date.now() + TTL.WEEK * 1000 : null);
    await st.put(key, { v: sealedQueueValue(q, newHwm, 0, graceUntil), exp });
    // The grace rewrite is a queue put; the put op wakes the mailbox's
    // sockets for the same reason — parity kept.
    if (this._onQueueChanged) {
      try { this._onQueueChanged('sealed'); } catch { /* socket already gone; polling still delivers */ }
    }
    return { status: 200, body: { ok: true, claimed: rc } };
  }
}

// ============================================================
// MAILBOX DURABLE OBJECT (stage-1 step 2)
//
// One instance per recipient (idFromName(userId)) holding BOTH queue
// families — queue, hwm and dropped for 'inbox' and 'sealed' — in DO
// storage, so every store operation is a single serialized, strongly
// consistent step instead of a read-modify-write over an eventually
// consistent KV value. Entries carry their own expiry (DO storage has
// no TTL): a write stores { v, exp } and an expired entry reads as
// absent, mirroring KV semantics for the caller TTLs.
//
// The worker-side handle speaks to the DO over a tiny JSON RPC
// ({ op: 'get'|'put'|'del', family, slot, value?, ttlSec?, userId });
// the surface honoured is exactly the MailboxStore contract, including
// failure semantics (RPC/DO failure → read null, write/delete false,
// never a throw into a handler).
//
// Drain migration: the first RPC for a recipient seeds the DO from
// that recipient's KV copies (both families, all slots), marks itself
// seeded, and only then deletes the KV copies — the DO never serves a
// queue it has not first taken over, and there is no dual-write
// window. Seeding is funnelled through one memoized promise per
// instance, so concurrent first accesses wait for the same drain
// instead of racing it. Seeded entries get a fresh TTL.WEEK expiry:
// KV's plain get does not expose the remaining TTL, and queues are
// TTL-bounded by design (the plan's migration-safety argument), so a
// drained entry lives at most one extra week.
// ============================================================
function doMailboxStoreForKey(env, queueKey) {
  const idx = queueKey.indexOf(':');
  const kind = queueKey.slice(0, idx);
  const userId = queueKey.slice(idx + 1);
  const call = async (op, slot, value, ttlSec, extra) => {
    try {
      const stub = env.MAILBOX_DO.get(env.MAILBOX_DO.idFromName(userId));
      const res = await stub.fetch('https://mailbox.internal/op', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, family: kind, slot, value, ttlSec, userId, ...(extra || {}) }),
      });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch (e) {
      console.error('[mailbox-do] RPC failed:', e?.message ?? e);
      return null;
    }
  };
  const read = (slot) => async (onSignalGeneration) => {
    const r = await call('get', slot, undefined, undefined, typeof onSignalGeneration === 'function' ? { signalGeneration: true } : undefined);
    if (r && typeof onSignalGeneration === 'function' && Number.isSafeInteger(r.sigGen)) onSignalGeneration(r.sigGen);
    return r && typeof r.value === 'string' ? r.value : null;
  };
  const write = (slot) => async (value, ttlSec) => {
    const r = await call('put', slot, value, ttlSec);
    return !!(r && r.ok);
  };
  const del = (slot) => async () => {
    const r = await call('del', slot);
    return !!(r && r.ok);
  };
  return {
    queueKey,
    readQueue: read('queue'),
    writeQueue: write('queue'),
    deleteQueue: del('queue'),
    readHwm: read('hwm'),
    writeHwm: write('hwm'),
    deleteHwm: del('hwm'),
    readDropped: read('dropped'),
    writeDropped: write('dropped'),
    deleteDropped: del('dropped'),
    // Per-mailbox deposit frequency gate (stage-1 step 3) + fair-use
    // usage quota (2026-11-14). The DO answers 200 { ok: false,
    // retryAfterSec } for a frequency denial, 200 { ok: false,
    // quotaExceeded: true, quotaScope, quotaLimit, retryAfterSec }
    // for a quota denial, and 200 { ok: true } for an admitted (and
    // now recorded) deposit; a null result here means the RPC itself
    // failed, which fails open — see the store header for why the
    // gate must not block delivery. The operator's quota config is
    // resolved HERE, from env, on every call and carried in the op
    // body: MailboxCore is host-agnostic and never sees env, and a
    // config change takes effect without restarting anything.
    checkDeposit: async () => {
      const quota = usageQuotaConfig(env);
      const r = await call('deposit', undefined, undefined, undefined, quota ? { quota } : undefined);
      if (!r) return { ok: true };
      if (r.ok) return { ok: true };
      if (r.quotaExceeded) {
        return {
          ok: false, quotaExceeded: true,
          quotaScope: r.quotaScope === 'monthly' ? 'monthly' : 'daily',
          quotaLimit: Number.isFinite(r.quotaLimit) ? r.quotaLimit : null,
          retryAfterSec: Number.isFinite(r.retryAfterSec) ? r.retryAfterSec : 60,
        };
      }
      return { ok: false, retryAfterSec: Number.isFinite(r.retryAfterSec) ? r.retryAfterSec : 60 };
    },
    // D16 stage 2 (DO tier): the composite append op — dedup, ts
    // assignment, caps and dropped accounting run inside the
    // recipient's MailboxCore serialization, so an append on this
    // tier is exactly-once. The result shape mirrors the KV store's
    // appendQueue; `unconfirmed` never occurs here (a committed op
    // is visible to every later op by construction). An RPC failure
    // maps to { ok: false } — the handler's STORE_FAILED — never a
    // throw into the handler.
    appendQueue: async (item, ttlSec) => {
      const r = await call('append', undefined, undefined, ttlSec, { item });
      if (!r || !r.ok) return { ok: false };
      return { ok: true, ts: r.ts, ...(r.duplicate ? { duplicate: true } : {}), ...(r.dropped ? { dropped: r.dropped } : {}) };
    },
    // S08 (DO tier): the atomic poll claim — exactly one poll claims
    // a given recovery count. null on RPC failure: the handler
    // surfaces nothing and the count stays stored for a later poll.
    claimPoll: async (hwm, ttlSec, polledTail) => {
      const r = await call('poll-claim', undefined, undefined, ttlSec, { hwm, polledTail });
      if (!r || !r.ok) return null;
      return Number.isFinite(r.claimed) ? r.claimed : null;
    },
    acknowledge: async ackIds => {
      const r = await call('acknowledge', undefined, undefined, undefined, { ackIds, legacy: ackIds === null });
      return r?.ok && Number.isInteger(r.kept) ? r.kept : null;
    },
  };
}

export class MailboxDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this._seedPromise = null;
    this._presenceSeedPromise = null;
    // Stage-2 step 1 (decision D1): the op protocol's execution half
    // lives in MailboxCore over injected storage. This class is the
    // Cloudflare adapter around it — it contributes state.storage
    // itself, the hibernation socket registry (as the core's
    // queue-changed callback) and the two KV drain migrations (as the
    // core's seed hooks): the three things only the DO host has.
    this._core = new MailboxCore({
      storage: state.storage,
      onQueueChanged: (family) => this._notifyQueueChanged(family),
      seedMailbox: (userId) => this._ensureSeeded(userId),
      seedPresence: (userId) => this._ensurePresenceSeeded(userId),
    });
  }

  // Copy this recipient's KV mailbox (both families, all slots) into
  // DO storage exactly once. The KV copies are deleted only after the
  // seeded marker is stored, so a failure mid-drain retries against an
  // intact KV mailbox on the next access instead of a half-moved one.
  async _seed(userId) {
    const st = this.state.storage;
    if (await st.get('seeded')) return;
    for (const fam of ['inbox', 'sealed']) {
      const base = `${fam}:${userId}`;
      const slots = [['queue', base], ['hwm', `${base}:hwm`], ['dropped', `${base}:dropped`]];
      for (const [slot, kvKey] of slots) {
        const val = await kvGet(this.env, kvKey);
        if (val !== null) {
          await st.put(`${fam}:${slot}`, { v: val, exp: Date.now() + TTL.WEEK * 1000 });
        }
      }
    }
    await st.put('seeded', 1);
    for (const fam of ['inbox', 'sealed']) {
      const base = `${fam}:${userId}`;
      await kvDel(this.env, base);
      await kvDel(this.env, `${base}:hwm`);
      await kvDel(this.env, `${base}:dropped`);
    }
  }

  _ensureSeeded(userId) {
    if (!this._seedPromise) {
      this._seedPromise = (async () => {
        try {
          await this._seed(userId);
        } catch (e) {
          console.error('[mailbox-do] seed failed:', e?.message ?? e);
          this._seedPromise = null; // retry the drain on the next access
        }
      })();
    }
    return this._seedPromise;
  }

  // Copy this user's KV presence record into DO storage exactly once,
  // INDEPENDENTLY of the mailbox drain above. PRESENCE_BACKEND and
  // MAILBOX_BACKEND are separate flags: a presence first-access must
  // never drain (and delete) mailbox copies the KV mailbox backend still
  // serves from, and a mailbox first-access must never move the presence
  // record the KV presence backend still serves from. Same ordering
  // doctrine as _seed — copy, marker, then delete the KV copy — so a
  // failure before the marker retries against the intact KV record on
  // the next access. The seeded entry gets a fresh TTL.MIN*6 expiry:
  // that is the presence record's own KV TTL (mailbox slots seed with
  // TTL.WEEK because that is THEIR TTL). Freshness is judged from the
  // record's own `at`, so a seeded record can never make a departed
  // user look online past the normal window.
  async _seedPresence(userId) {
    const st = this.state.storage;
    if (await st.get('presenceSeeded')) return;
    const val = await kvGet(this.env, `presence:${userId}`);
    if (val !== null) {
      await st.put('presence', { v: val, exp: Date.now() + TTL.MIN * 6 * 1000 });
    }
    await st.put('presenceSeeded', 1);
    await kvDel(this.env, `presence:${userId}`);
  }

  _ensurePresenceSeeded(userId) {
    if (!this._presenceSeedPromise) {
      this._presenceSeedPromise = (async () => {
        try {
          await this._seedPresence(userId);
        } catch (e) {
          console.error('[presence-do] seed failed:', e?.message ?? e);
          this._presenceSeedPromise = null; // retry the drain on the next access
        }
      })();
    }
    return this._presenceSeedPromise;
  }

  // Wake every socket attached to this mailbox (stage-1 step 5). The
  // frame is content-free by design — no envelope, no sender, no
  // count: the client's poll stays the only path that moves message
  // data, so a frame lost to hibernation or a dead socket changes
  // nothing about what polling would reveal or recover. Sockets are
  // enumerated from the runtime registry at send time, never from
  // instance state, so a DO that hibernated between attach and
  // deposit still notifies exactly the sockets the runtime holds.
  _notifyQueueChanged(family) {
    if (typeof this.state.getWebSockets !== 'function') return;
    let sockets;
    try { sockets = this.state.getWebSockets(); } catch { return; }
    if (!sockets || sockets.length === 0) return;
    const frame = JSON.stringify(family === 'signal' ? { type: 'signal' } : { type: 'mail', family });
    for (const ws of sockets) {
      try { ws.send(frame); } catch { /* socket already gone; the runtime drops it from the registry */ }
    }
  }

  // Hibernation event handlers (stage-1 step 5). The runtime owns the
  // socket registry — closed/errored sockets leave getWebSockets() on
  // their own — and the DO stores no per-socket state, so there is
  // nothing to clean up and nothing a wake can find missing. Inbound
  // frames carry no commands; only a keepalive ping is answered.
  async webSocketMessage(ws, message) {
    if (message === 'ping') {
      try { ws.send('pong'); } catch { /* peer vanished mid-reply */ }
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    // No-op by design: no per-socket state exists to release.
  }

  async webSocketError(ws, error) {
    try { ws.close(); } catch { /* already closed */ }
  }

  async fetch(request) {
    // WebSocket attach (stage-1 step 5). The worker forwards a
    // recipient's upgrade here only after verifying that recipient's
    // ownership signature (handleMailboxWs) — the DO does no auth of
    // its own and is reachable solely through the worker's binding.
    // This instance IS the recipient (idFromName(userId)), so every
    // socket accepted here subscribes to this mailbox and no other.
    // acceptWebSocket (not the legacy accept()) is what makes the
    // socket hibernatable: the DO may be evicted while the connection
    // lives, and deposits after the wake still find it registered.
    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      if (typeof this.state.acceptWebSocket !== 'function') {
        return Response.json({ ok: false }, { status: 501 });
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    let body;
    try { body = await request.json(); } catch { return Response.json({ ok: false }, { status: 400 }); }
    // The op protocol's execution — validation, seeding order, the
    // { v, exp } semantics, the deposit gate, the wake-up fan-out —
    // lives in MailboxCore (stage-2 step 1, decision D1). This adapter
    // owns only the HTTP wrap: parse the body, delegate, and turn the
    // core's { status, body } answer back into a Response.
    const { status, body: result } = await this._core.execute(body);
    return Response.json(result, { status });
  }
}

// ============================================================
// PRESENCE STORE (stage-1 step 4, 2026-11-13)
//
// Presence is not a mailbox, but it was the same write-budget problem:
// with mailboxes behind the MailboxStore, the throttled heartbeat flush
// (one KV write per PRESENCE_WRITE per user, ~288/day/user worst case)
// was the largest remaining consumer of the free tier's 1,000 KV
// writes/day — a ~3-user ceiling all by itself. This seam gives the
// presence record the same treatment as the mailboxes, one step later:
//
// - kv (default): byte-for-byte the pre-step-4 behaviour — one KV value
//   `presence:{id}`, flushed through kvPut with a TTL.MIN*6 TTL.
// - do: the record lives in the RECIPIENT'S OWN MailboxDO instance
//   (storage key 'presence'), selected by PRESENCE_BACKEND=do and only
//   when the MAILBOX_DO binding is present; anything else stays on KV,
//   the same misconfiguration doctrine as MAILBOX_BACKEND. A separate
//   PresenceDO class was evaluated and rejected: presence is a single
//   overwritten record per user — no queue, no ordering, no satellite
//   slots — so a new class + binding + migration would add deployment
//   surface for zero capability the recipient's existing DO lacks.
//
// The two flags are independent and their migrations are too: the DO
// drains the presence record through its own seeded marker
// (_seedPresence), never as a side effect of a mailbox access, so an
// operator can move presence without touching mailboxes or vice versa.
//
// The 5-minute write throttle is KEPT on both backends. Its job changes
// (under DO it no longer protects the KV ceiling), but DO storage
// writes are metered too: an unthrottled 30 s heartbeat would spend
// ~2,880 DO writes/day/user instead of ≤288 — the same budget problem
// one layer down — and PRESENCE_FRESH (360 s) plus the 6-minute record
// lifetime were tuned around 5-minute flushes. Storage and cadence do
// not change in the same step.
//
// Surface (the MailboxStore contract shape): read() → string|null,
// write(value, ttlSec) → boolean, delete() → boolean; failures surface
// as null/false, never a throw into a handler.
// ============================================================
function presenceBackend(env) {
  return env.PRESENCE_BACKEND === 'do' && env.MAILBOX_DO ? 'do' : 'kv';
}

function presenceStore(env, userId) {
  if (presenceBackend(env) !== 'do') {
    const key = `presence:${userId}`;
    return {
      read: () => kvGet(env, key),
      write: (value, ttlSec) => kvPut(env, key, value, { expirationTtl: ttlSec }),
      delete: () => kvDel(env, key),
    };
  }
  const call = async (op, value, ttlSec) => {
    try {
      const stub = env.MAILBOX_DO.get(env.MAILBOX_DO.idFromName(userId));
      const res = await stub.fetch('https://mailbox.internal/op', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, family: 'presence', slot: 'record', value, ttlSec, userId }),
      });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch (e) {
      console.error('[presence-do] RPC failed:', e?.message ?? e);
      return null;
    }
  };
  return {
    read: async () => {
      const r = await call('get');
      return r && typeof r.value === 'string' ? r.value : null;
    },
    write: async (value, ttlSec) => {
      const r = await call('put', value, ttlSec);
      return !!(r && r.ok);
    },
    delete: async () => {
      const r = await call('del');
      return !!(r && r.ok);
    },
  };
}

// In-flight presence deletions for account deletion, mirroring
// eraseMailboxes: under the DO backend the store erases the DO copy,
// and the KV key is deleted too — a record that was never drained
// lives only in KV, and deletion must not leave that pre-migration
// copy behind. Returned as promises for the caller's Promise.all.
function erasePresence(env, userId) {
  const dels = [presenceStore(env, userId).delete()];
  if (presenceBackend(env) === 'do') {
    dels.push(kvDel(env, `presence:${userId}`));
  }
  return dels;
}

// ============================================================
// PLAIN RELAY PATH — DEPRECATED (stage-0 notice, 2026-11-13)
//
// /api/msg/send + /api/msg/poll are the legacy unsealed relay: the relay stores
// sender id, display name, public key, group name and message-type flags in
// plaintext (see SECURITY.md, metadata table). The sealed path (/api/sealed/*)
// has been the preferred route for every current client — the plain path only
// carries fallback traffic (sealed failure, pre-seal-v2 peers, the offline
// retry queue's legacy envelopes). Deprecation plan:
//   1. (this change) Every plain-path response carries a `Deprecation: true`
//      header (router wraps both routes — see plainDeprecated), and operators
//      can kill the path outright with PLAIN_PATH_DISABLED=true (410 below).
//   2. Removal of these handlers is safe once an operator has run with
//      PLAIN_PATH_DISABLED=true for a full inbox TTL (7 days) with no
//      delivery failures — proof no live client still depends on the fallback
//      — and the client's legacy-envelope retry resend has aged out.
// Until then the handlers stay, byte-for-byte behaviour included.
// ============================================================
function plainPathDisabled(request) {
  return json({ error: 'Plain relay path is disabled on this server — sealed sender required', code: 'PLAIN_PATH_DISABLED' }, 410, request);
}

async function handleMsgSend(body, ip, env, request) {
  if (env.PLAIN_PATH_DISABLED === 'true') return plainPathDisabled(request);
  const { to, from, fromPub, fromName, payload, ts, isFile, isGroupInvite, isVoice, isCall, isVideoCall, isSenderKey, isGroupSK, isGroupKick, groupId, groupName, replyTo, disappearAt, sig, sigPub, authorSigV, authorSig } = body;
  if ((authorSigV !== undefined || authorSig !== undefined) && (authorSigV !== 1 || typeof authorSig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(authorSig))) return json({ error: 'Invalid group author signature', code: 'INVALID_AUTHOR_SIG' }, 400, request);
  if (!to || !from || !payload) return json({ error: 'to, from, payload required', code: 'MISSING_FIELDS' }, 400, request);
  // v3.3: Input type validation
  if (typeof to !== 'string' || typeof from !== 'string' || typeof payload !== 'string') return json({ error: 'Invalid types', code: 'INVALID_TYPE' }, 400, request);
  if (!validateUserId(to) || !validateUserId(from)) return json({ error: 'invalid userId format', code: 'INVALID_USER_ID' }, 400, request);
  if (to === from && !body.type) return json({ error: 'Cannot send to self', code: 'SELF_SEND' }, 400, request);
  if (payload.length > 256 * 1024) return json({ error: 'Payload too large', code: 'PAYLOAD_TOO_LARGE' }, 400, request);

  // v3.5: Replay protection — reject messages with timestamps outside ±5 min window.
  // A non-numeric ts (string/object) makes Math.abs(now - ts) === NaN, which is never
  // > TIMEOUT_MS.REQ_TS — silently bypassing this guard AND poisoning the stored msg.ts below,
  // which breaks the numeric poll-cursor comparison in handleMsgPoll. Reject a
  // non-numeric ts outright; an absent ts defaults to now.
  const now = Date.now();
  if (ts !== undefined && (typeof ts !== 'number' || !Number.isFinite(ts))) return json({ error: 'Invalid timestamp', code: 'INVALID_TIMESTAMP' }, 400, request);
  const msgTs = ts || now;
  if (Math.abs(now - msgTs) > TIMEOUT_MS.REQ_TS) return json({ error: 'Timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);

  // Announce-only groups (host-only posting, handleGroupPosting): on this
  // path the relay can see the group id and the sender id, so it refuses a
  // non-admin's content post outright instead of storing copies every
  // receiver would drop. Only content posts are gated — group-call control
  // (gctl) keeps flowing, because members must still be able to join and
  // answer calls in an announce-only group. Groups without a relay record
  // (local groups, legacy ids) resolve to no record and are unaffected;
  // the sealed path is opaque by design and is gated by the synced
  // clients (see handleGroupPosting).
  if (isGroupSK && !body.gctl && typeof groupId === 'string' && groupId.startsWith('g_')) {
    const grpToken = groupId.slice(2);
    if (/^[a-z0-9]{12}$/.test(grpToken)) {
      const grpRaw = await kvGet(env, `grp:${grpToken}`);
      const grp = grpRaw ? safeJsonParse(grpRaw) : null;
      if (grp && grp.announceOnly === true && grp.creatorId !== from && !(Array.isArray(grp.admins) && grp.admins.includes(from))) {
        return json({ error: 'Group is announce-only', code: 'ANNOUNCE_ONLY' }, 403, request);
      }
    }
  }

  // v3.6: In-memory dedup (saves 1 KV write per message — critical for free tier)
  // Trade-off: duplicate detection is per-isolate (~5min window), not global.
  // Client-side _replayCache provides secondary dedup layer.
  if (!globalThis._msgDedup) globalThis._msgDedup = new Map();
  // Dedup on payload content, not a time bucket: a time-bucket key collapsed two
  // *distinct* messages sent to the same recipient within 10s into one and silently
  // dropped the second. Ciphertext is unique per message but identical across a
  // client retransmission, so content-keyed dedup still catches genuine duplicates.
  const dedupKey = `${to}:${payload.length}:${payload.slice(0, 64)}`;
  if (globalThis._msgDedup.has(dedupKey)) return json({ ok: true, dedup: true }, 200, request);
  globalThis._msgDedup.set(dedupKey, 1);
  // Prune old entries every 100 messages
  if (globalThis._msgDedup.size > 500) {
    const entries = [...globalThis._msgDedup.entries()];
    globalThis._msgDedup = new Map(entries.slice(-200));
  }

  const mb = mailboxStore(env, 'inbox', to);
  // Enforce the same per-mailbox deposit frequency gate and usage quota as
  // handleSealedSend: MailboxCore tracks ONE window spanning both families
  // (`inbox` and `sealed`), so omitting checkDeposit here let callers bypass
  // DEPOSIT_LIMIT and USAGE_QUOTA via the legacy plain path.
  const gate = await mb.checkDeposit();
  if (!gate.ok) {
    globalThis._msgDedup.delete(dedupKey);
    if (gate.quotaExceeded) {
      return json({ error: 'Mailbox usage quota exceeded', code: 'USAGE_QUOTA_EXCEEDED', quotaScope: gate.quotaScope, quotaLimit: gate.quotaLimit, retryAfter: gate.retryAfterSec }, 429, request);
    }
    return json({ error: 'Mailbox deposit rate limited', code: 'MAILBOX_RATE_LIMITED', retryAfter: gate.retryAfterSec }, 429, request);
  }
  const safePub  = typeof fromPub  === 'string' ? fromPub.slice(0, 200)  : undefined;
  const safeName = typeof fromName === 'string' ? fromName.slice(0, 64)  : undefined;
  const msg = { from, fromPub: safePub, fromName: safeName, payload, ts: ts || Date.now() };
  // Multi-device self-sync markers pass through opaquely (validated client-side against the
  // signature-verified device registry; the relay only ferries them).
  if (body.selfSync === true && typeof body.sfFor === 'string') {
    msg.selfSync = true; msg.sfFor = body.sfFor.slice(0, 64);
    if (typeof body.sfPub === 'string') msg.sfPub = body.sfPub.slice(0, 200);
    if (typeof body.sfName === 'string') msg.sfName = body.sfName.slice(0, 64);
  }
  // Multi-device sender attribution: a secondary device names its account root; the recipient
  // verifies the claim against the root-signed device registry (relay just ferries it).
  if (typeof body.acctRoot === 'string') msg.acctRoot = body.acctRoot.slice(0, 200);
  // "No reply needed" marker: opaque to the relay, consumed by the recipient's UI. Passed
  // through on the /msg fallback so the flag survives when sealed sending is unavailable.
  if (body.nrn === true) msg.nrn = true;
  // Stage 5 flags, same fallback reasoning as nrn: without these the
  // recipient renders the control payload as raw text.
  if (body.isSticker === true) msg.isSticker = true;
  if (body.isContactCard === true) msg.isContactCard = true;
  if (body.isProfile === true) msg.isProfile = true;
  if (body.isLocation === true) msg.isLocation = true;
  // SHARE_PLAN stage 6 step 2: the sender's asserted home relays, so
  // the recipient can deposit replies where the sender actually
  // polls. Sanitized to the home-list contract; opaque beyond that.
  const fromRelays = sanitizeHomeList(body.fromRelays);
  if (fromRelays) msg.fromRelays = fromRelays;
  // Server-assigned unique message id — groundwork for an exclusive poll cursor.
  // Two messages stored in the same millisecond share a ts, and the ts-only cursor
  // (`m.ts > lastTs`) drops the second one if a poll lands between them. Current
  // clients ignore unknown fields; a future client can cursor/dedup on (ts, id).
  const idBytes = new Uint8Array(6);
  crypto.getRandomValues(idBytes);
  msg.id = Array.from(idBytes, b => b.toString(16).padStart(2, '0')).join('');
  if (isFile) msg.isFile = true;
  if (isGroupInvite) msg.isGroupInvite = true;
  if (isVoice) msg.isVoice = true;
  if (isCall) msg.isCall = true;
  if (isVideoCall) msg.isVideoCall = true;
  if (isSenderKey) msg.isSenderKey = true;
  if (isGroupSK) msg.isGroupSK = true;
  if (authorSigV === 1) { msg.authorSigV = 1; msg.authorSig = sanitizeString(authorSig, 88); }
  if (isGroupKick) msg.isGroupKick = true;
  if (typeof groupId === 'string' && groupId) { msg.groupId = groupId.slice(0, 64); msg.groupName = typeof groupName === 'string' ? groupName.slice(0, 50) : undefined; }
  if (typeof replyTo === 'string' && replyTo) msg.replyTo = replyTo.slice(0, 128);
  if (disappearAt) msg.disappearAt = (typeof disappearAt === 'number' && Number.isFinite(disappearAt)) ? disappearAt : undefined;
  if (sig) msg.sig = typeof sig === 'string' ? sig.slice(0, 200) : undefined;
  if (sigPub) msg.sigPub = typeof sigPub === 'string' ? sigPub.slice(0, 200) : undefined;
  // D16 stage 2: the append is ONE store op now. The strictly-
  // increasing ts guarantee (against the queue tail AND the persistent
  // hwm — the §4 residual anchor that survives the inbox draining to
  // empty, audit 2026-11-13 §2.2), the caps and the dropped accounting
  // all live inside it: on the DO backend they run in the recipient's
  // serialized mailbox core (exactly-once); on KV the store method
  // carries the read-back recovery this handler used to run inline
  // (identity is the server-assigned msg.id, the re-append ts is
  // recomputed from the current tail and hwm). SECURITY.md states
  // the two tiers.
  const appended = await mb.appendQueue(msg, TTL.WEEK);
  if (!appended.ok) {
    // Un-mark the dedup key on a failed store: it was set BEFORE this
    // write, so leaving it would make the client's retry of the
    // identical ciphertext hit the dedup short-circuit (ok:true,
    // dedup:true) and be silently dropped — a message lost despite
    // never being stored. Deleting it lets the retry actually persist.
    globalThis._msgDedup.delete(dedupKey);
    return json({ error: 'Failed to store message', code: 'STORE_FAILED' }, 500, request);
  }

  // Trigger Web Push notification (non-blocking)
  // Cap push title to match the stored msg.groupName limit (50 chars) — prevents
  // an oversized raw groupName from bloating the encrypted Web Push payload past
  // the RFC 8030 4096-byte per-message limit and causing silent delivery failures.
  const rawTitle = groupName ? String(groupName).slice(0, 50) : (fromName || 'Breeze');
  const pushTitle = sanitizeString(rawTitle, 50);
  const pushBody = isCall ? (isVideoCall ? 'Video call' : 'Voice call') : isFile ? '📎 File' : isVoice ? '🎤 Voice' : 'New message';
  sendPushToUser(to, { title: pushTitle, body: pushBody, tag: 'breeze-' + (groupId || from), contactId: from }, env).catch(() => {});

  return json({ ok: true, ack: Date.now() }, 200, request);
}

// Queue-read auth (msg/poll, sealed/poll, sealed/ack). These three endpoints expose one
// capability — READ a user's undelivered queue and (via ack/cleanup) DELETE it — and were
// historically gated by nothing but knowledge of the userId. That id is NOT a secret: it's
// handed to every contact and appears in presence records, so any party who learns one could
// drain the ciphertext inbox (defeating the metadata purpose of Sealed Sender) or ack-wipe
// undelivered messages — a silent availability attack.
//
// Same rollout doctrine as BACKUP/GROUP/PUSH_REQUIRE_AUTH: callers may sign
// `breeze-<op>:<id>:<ts>` with the account's registered Ed25519 identity key; the signature
// is verified when present, and QUEUE_REQUIRE_AUTH=true makes it mandatory once clients
// ship the signing fields. A durable owner makes proof mandatory regardless of the flag.
// Per-op domain separation so a captured poll signature can't be
// replayed as a destructive ack.
//
// One op is the exception: 'mailbox-ws' (the WebSocket subscription,
// stage-1 step 5) requires the proof unconditionally, independent of
// QUEUE_REQUIRE_AUTH. A subscription is a standing channel rather
// than a one-shot read, and the capability has no legacy fleet to
// stay compatible with, so the proof is mandatory from day one.
// Clients that cannot sign keep the (fully supported) polling path.
async function readPrekeyOwner(env, id) {
  const raw = await kvGet(env, `prekey-owner:${id}`, true);
  if (raw === null) return null;
  const owner = safeJsonParse(raw);
  if (!owner || typeof owner.edIdentityKey !== 'string' || !owner.edIdentityKey)
    throw new Error('Invalid prekey owner record');
  return owner;
}

async function checkQueueAuth(body, env, request, op) {
  const { id, ts, sig } = body;
  let owner;
  try { owner = await readPrekeyOwner(env, id); }
  catch { return json({ error: 'Ownership unavailable', code: 'OWNER_UNAVAILABLE' }, 503, request); }
  const hasSig = ts !== undefined || sig !== undefined;
  if (!hasSig) {
    if (owner || op === 'mailbox-ws' || env.QUEUE_REQUIRE_AUTH === 'true')
      return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
    if (env.QUEUE_REQUIRE_AUTH === 'false') console.warn(`[auth] deprecated unsigned ${op} accepted under QUEUE_REQUIRE_AUTH=false`);
    return null;
  }
  if (ts === undefined || sig === undefined)
    return json({ error: 'ts and sig must both be provided together', code: 'PARTIAL_AUTH' }, 400, request);
  if (typeof sig !== 'string' || sig.length > 500)
    return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
  // Only legacy bundles use the cache; a durable owner always overrides it.
  // Cache the registered identity key per isolate — polls are the hottest read path in the
  // worker (every few seconds per device), so a KV read per request would double poll cost.
  // Only positive results are cached (an unregistered id may register next request), and a
  // signature-verification FAILURE drops the entry so an identity-key rotation self-heals on
  // the next attempt instead of wedging the owner until the isolate recycles.
  const keyCache = (globalThis._queueAuthKey ||= new Map());
  let edKey = owner?.edIdentityKey || keyCache.get(id) || null;
  if (!edKey) {
    const data = await kvGet(env, `prekey:${id}`);
    const bundle = data ? safeJsonParse(data) : null;
    edKey = (bundle && typeof bundle.edIdentityKey === 'string' && bundle.edIdentityKey) || null;
    if (edKey) {
      if (keyCache.size > 2000) globalThis._queueAuthKey = new Map([...keyCache.entries()].slice(-1000));
      globalThis._queueAuthKey.set(id, edKey);
    }
  }
  if (!edKey) return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
  const challenge = `breeze-${op}:${id}:${ts}`;
  const scope = op === 'sealed-ack' && body.ackMode === 'ids' ? ':' + body.ackIds.join(',') : '';
  const ok = await verifyEd25519(edKey, utf8ToB64(challenge + scope), sig);
  if (!ok) {
    // Delete via the global (the local `keyCache` may be a Map the overflow-prune replaced).
    globalThis._queueAuthKey.delete(id);
    return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
  }
  return null;
}

// ============================================================
// WEBSOCKET DELIVERY (stage-1 step 5)
//
// GET /api/mailbox/ws?id=<userId>&ts=<ms>&sig=<b64> attaches a
// hibernatable WebSocket to the recipient's OWN MailboxDO. The socket
// is a WAKE-UP channel only: when a deposit rewrites a queue, the DO
// sends one content-free frame ({ type: 'mail', family }) and the
// client runs its ordinary poll cycle to fetch. Delivery never
// depends on the socket — a lost frame, a hibernated DO or a dropped
// connection all degrade to the pre-step-5 polling cadence, and the
// (re)connect poll drains whatever arrived meanwhile. Correctness
// therefore never rests on socket state, which is what makes
// hibernation safe: the DO stores nothing per socket; the runtime's
// registry (state.getWebSockets()) is the subscriber list.
//
// Auth: the same Ed25519 ownership proof as the queue reads
// (checkQueueAuth, op domain 'mailbox-ws'), carried in the query
// string because the browser WebSocket API can set neither headers
// nor a body. A captured handshake URL replays only inside the same
// ±5-minute ts window as every other signed op, and what it buys is
// notifications for one's own mailbox — no content ever crosses the
// socket. The proof is mandatory (see checkQueueAuth): there is no
// legacy WS fleet, and an id alone must not be enough to stand in
// someone else's wake-up channel.
//
// Gating: MAILBOX_WS_ENABLED=true AND the DO mailbox backend — the
// wake-up is emitted inside the DO as it stores a deposit, so on the
// KV backend there is nothing to subscribe to. With either off, the
// route is not served at all (the router skips its branch) and
// clients keep polling. The handshake carries its own per-IP
// in-memory limit below rather than an entry in the router's limits
// map: that map is POST-switch parity-checked, and connections are
// long-lived, so this budget guards reconnect churn, not traffic.
// ============================================================
function mailboxWsEnabled(env) {
  return env.MAILBOX_WS_ENABLED === 'true' && mailboxBackend(env) === 'do';
}

async function handleMailboxWs(request, env, url) {
  if (request.method !== 'GET' || (request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return json({ error: 'WebSocket upgrade required', code: 'UPGRADE_REQUIRED' }, 426, request);
  }
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const limit = ip === 'unknown' ? 5 : 10;
  const minute = Math.floor(Date.now() / 60000);
  const rlMap = (globalThis._rateLimitMap ||= new Map());
  const rlKey = `${ip}:/api/mailbox/ws:${minute}`;
  const rlCount = rlMap.get(rlKey) || 0;
  if (rlCount >= limit) {
    const retryAfter = Math.max(1, Math.ceil(60 - (Date.now() / 1000) % 60));
    return json({ error: 'Rate limited', code: 'RATE_LIMITED', retryAfter }, 429, request);
  }
  rlMap.set(rlKey, rlCount + 1);

  const id = url.searchParams.get('id') || '';
  if (!validateUserId(id)) return json({ error: 'invalid id', code: 'INVALID_ID' }, 400, request);
  const tsParam = url.searchParams.get('ts');
  const wsAuthBody = {
    id,
    ts: tsParam === null ? undefined : Number(tsParam),
    sig: url.searchParams.get('sig') ?? undefined,
  };
  const authErr = await checkQueueAuth(wsAuthBody, env, request, 'mailbox-ws');
  if (authErr) return authErr;

  // The verified id selects the DO instance (idFromName): sockets
  // attached inside it can only ever be woken by THIS mailbox's
  // deposits — there is no cross-mailbox subscription to abuse.
  const stub = env.MAILBOX_DO.get(env.MAILBOX_DO.idFromName(id));
  return stub.fetch(request);
}

async function handleMsgPoll(body, env, request) {
  if (env.PLAIN_PATH_DISABLED === 'true') return plainPathDisabled(request);
  const { id, lastTs } = body;
  if (!id) return json({ error: 'id required', code: 'MISSING_ID' }, 400, request);
  if (!validateUserId(id)) return json({ error: 'invalid id', code: 'INVALID_ID' }, 400, request);
  const authErr = await checkQueueAuth(body, env, request, 'msg-poll');
  if (authErr) return authErr;

  const mb = mailboxStore(env, 'inbox', id);
  const signalInfo = {};
  const data = await mb.readQueue(mailboxWsEnabled(env) ? sigGen => { signalInfo.sigGen = sigGen; } : undefined);
  if (!data) return json({ messages: [], ...signalInfo }, 200, request);

  const all = safeJsonParse(data, []);
  if (!Array.isArray(all)) return json({ messages: [], ...signalInfo }, 200, request);
  // P4 FIX: Return only messages newer than lastTs, keep rest for other tabs.
  // Coerce a non-numeric lastTs to 0: a string cursor makes every `m.ts > cutoff`
  // comparison NaN→false, which both starves the poller AND (via the same cutoff in
  // the cleanup filter below) deletes still-undelivered messages older than 10s.
  const cutoff = (typeof lastTs === 'number' && Number.isFinite(lastTs)) ? lastTs : 0;
  // Server-side enforcement of disappearing messages. The client sets an ABSOLUTE
  // expiry (send time + timer) in msg.disappearAt and filters it at render — but an
  // UNDELIVERED expired message would otherwise sit in KV for up to the 7-day inbox
  // TTL. Expired messages are excluded from delivery AND from the keep-list below,
  // so the ciphertext is purged from KV on the first poll after expiry.
  const nowPoll = Date.now();
  const isExpired = (m) => Number.isFinite(m.disappearAt) && m.disappearAt <= nowPoll;
  // Use Number.isFinite to coerce non-finite ts values (NaN, Infinity) to 0.
  // (m.ts || 0) handles NaN (falsy) but not Infinity (truthy): a stored message
  // with ts:Infinity would pass every cutoff check and never be cleaned up.
  const newMsgs = all.filter(m => !isExpired(m) && (Number.isFinite(m.ts) ? m.ts : 0) > cutoff);
  // §4 residual fix: advance the recipient's persistent high-water mark to the
  // newest ts this poll returned, BEFORE the cleanup below runs — the cleanup may
  // drain the inbox and delete its key in this same request, and the mark is what
  // keeps a later below-cursor arrival visible (see handleMsgSend). Only written
  // when messages were returned, so idle polls stay write-free (mirrors
  // handleSealedPoll's hwm). Best-effort like the send-side advance.
  if (newMsgs.length > 0) {
    let maxReturned = 0;
    for (const m of newMsgs) { const t = Number.isFinite(m.ts) ? m.ts : 0; if (t > maxReturned) maxReturned = t; }
    if (maxReturned > 0) {
      const curRaw = await mb.readHwm();
      const cur = curRaw !== null ? parseInt(curRaw) : NaN;
      if (!Number.isFinite(cur) || maxReturned > cur) {
        await mb.writeHwm(String(maxReturned), TTL.WEEK);
      }
    }
  }
  // Remove delivered messages older than 10 seconds (grace period for multi-tab)
  const keep = all.filter(m => { if (isExpired(m)) return false; const t = Number.isFinite(m.ts) ? m.ts : 0; return t > cutoff || (nowPoll - t) < TIMEOUT_MS.MULTITAB_GRACE; });
  if (keep.length < all.length) {
    if (keep.length === 0) await mb.deleteQueue();
    else await mb.writeQueue(JSON.stringify(keep), TTL.WEEK);
  }

  // Surface queue-overflow losses once, then reset the counter (mirrors
  // handleSealedPoll): envelopes the caps dropped while the recipient was
  // away are reported with this poll, not lost wordlessly.
  const droppedStr = await mb.readDropped();
  const dropped = parseInt(droppedStr || '0') || 0;
  if (dropped > 0) await mb.deleteDropped();
  return json({ messages: newMsgs, ...(dropped > 0 ? { dropped } : {}), ...signalInfo }, 200, request);
}

// Presence heartbeat ownership proof (P2P defect wave 2). The presence
// store path was gated on registration only — bundle EXISTENCE — so anyone
// who learned a userId (it is handed to every contact; it is not a secret)
// could heartbeat AS that user: pin them "online" forever, and overwrite
// the presence record's pub / display name / advertised caps — the caps a
// peer negotiates the protocol floor against before fetching a bundle, so
// a forged beat was also a downgrade lever. The beat now carries the same
// class of Ed25519 proof as the other *_REQUIRE_AUTH families. The
// challenge binds every mutable field the beat stores, over the SANITIZED
// values (the client sanitizes identically before signing —
// auth-parity.test.js pins the template byte-for-byte):
//   breeze-presence:<id>:<ts>:<sha256Short(JSON [pub, name, caps, inst])>
// Rollout doctrine matches checkQueueAuth: verified when present;
// PRESENCE_SIGN_REQUIRE_AUTH=true makes it mandatory once clients ship
// the signing fields. A replay inside the ±5-minute ts window re-stores
// byte-identical data (heartbeats are idempotent), so the window is the
// whole replay exposure. `fields` carries the caller's sanitized values.
async function checkPresenceAuth(body, env, request, fields) {
  const { id, ts, sig } = body;
  const hasSig = ts !== undefined || sig !== undefined;
  if (!hasSig) {
    if (env.PRESENCE_SIGN_REQUIRE_AUTH === 'true')
      return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
    return null;
  }
  if (ts === undefined || sig === undefined)
    return json({ error: 'ts and sig must both be provided together', code: 'PARTIAL_AUTH' }, 400, request);
  if (typeof sig !== 'string' || sig.length > 500)
    return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
  const data = await kvGet(env, `prekey:${id}`);
  const bundle = data ? safeJsonParse(data) : null;
  const edKey = (bundle && typeof bundle.edIdentityKey === 'string' && bundle.edIdentityKey) || null;
  if (!edKey) return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
  const fieldsToSign = [fields.pub || '', fields.name || '', fields.caps ?? null, fields.inst || ''];
  if (body.privatePresence === true) fieldsToSign.push(true);
  const digest = await sha256Short(JSON.stringify(fieldsToSign));
  const ok = await verifyEd25519(edKey, utf8ToB64(`breeze-presence:${id}:${ts}:${digest}`), sig);
  if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
  return null;
}

async function handlePresence(body, env, request) {
  const { id, ids, pub, name, caps, check: isCheck } = body;
  // N3: capability advertisement carried in the heartbeat so a peer can negotiate the
  // protocol version (x3dh-v5 / group-v5) BEFORE fetching a 1:1 bundle — important for
  // groups, where a member learns the group's capability floor without fetching every
  // member's prekey bundle. (advertise() from src/crypto/negotiate.js.)
  const safeCaps = sanitizeCaps(caps);

  // Batch check: { ids: ['abc','def'], check: true }
  // v3.6: Check in-memory presence cache before KV for each id — the single-check
  // path always did this, but the batch path hit KV unconditionally, costing N reads
  // per group presence poll. A group of 10 members polling every 5 s = 10 KV reads/5s
  // → 120 reads/min per user. Hitting the cache for recently-active users drops this
  // to near 0 reads/min while isolates are warm.
  if (isCheck && ids && Array.isArray(ids)) {
    const online = {};
    // D14: registry-revision hints (see the beat path). Collected alongside
    // `online` and returned only when at least one record carries one, so
    // the legacy response shape is byte-identical for pre-D14 beats.
    const devTs = {};
    const memCache = globalThis._presenceCache || null;
    const validIds = ids.slice(0, 50).filter(x => typeof x === 'string' && validateUserId(x));
    // Cache hits resolve synchronously; only cache misses need a KV round-trip, and those
    // are independent reads — firing them concurrently instead of one-at-a-time turns up to
    // 50 sequential round-trips into one parallel batch (was the exact class of unconditional
    // KV cost this cache was added to avoid, just for the miss path instead of the hit path).
    const misses = [];
    for (const cid of validIds) {
      const memRaw = memCache ? memCache.get(`presence:${cid}:data`) : null;
      if (memRaw) {
        const p = safeJsonParse(memRaw);
        online[cid] = p && !p.privatePresence ? (Date.now() - p.at) < TIMEOUT_MS.PRESENCE_FRESH : false;
        if (p?.devTs && !p.privatePresence) devTs[cid] = p.devTs;
      } else {
        misses.push(cid);
      }
    }
    await Promise.all(misses.map(async (cid) => {
      const data = await presenceStore(env, cid).read();
      if (data) {
        const p = safeJsonParse(data);
        online[cid] = p && !p.privatePresence ? (Date.now() - p.at) < TIMEOUT_MS.PRESENCE_FRESH : false;
        if (p?.devTs && !p.privatePresence) devTs[cid] = p.devTs;
      } else {
        online[cid] = false;
      }
    }));
    return json(Object.keys(devTs).length ? { online, devTs } : { online }, 200, request);
  }

  if (!id) return json({ error: 'id required', code: 'MISSING_ID' }, 400, request);
  if (!validateUserId(id)) return json({ error: 'invalid id', code: 'INVALID_USER_ID' }, 400, request);

  if (isCheck) {
    // v3.6: Check in-memory cache first (same isolate = instant, no KV read)
    if (!globalThis._presenceCache) globalThis._presenceCache = new Map();
    const memData = globalThis._presenceCache.get(`presence:${id}:data`);
    // NOTE: `name` is deliberately NOT returned. This endpoint is unauthenticated, so any
    // party holding only a 12-char user id could read that account's chosen DISPLAY NAME —
    // a PII disclosure to strangers that no contact relationship gated and no user could
    // refuse (Socratic metadata lens). `caps` stays: it is protocol capability data the N3
    // negotiation needs, and it says nothing about the person. The batch path never leaked
    // the name either, and no client code consumed it.
    if (memData) {
      const p = safeJsonParse(memData);
      if (!p) return json({ online: false }, 200, request);
      return json({ online: !p.privatePresence && (Date.now() - p.at) < TIMEOUT_MS.PRESENCE_FRESH, caps: p.caps }, 200, request);
    }
    const data = await presenceStore(env, id).read();
    if (!data) return json({ online: false }, 200, request);
    const p = safeJsonParse(data);
    if (!p) return json({ online: false }, 200, request);
    return json({ online: !p.privatePresence && (Date.now() - p.at) < TIMEOUT_MS.PRESENCE_FRESH, caps: p.caps }, 200, request);
  }

  // Store presence heartbeat
  // Registration gate (PRESENCE_REQUIRE_AUTH): only ids with a registered prekey
  // bundle may write presence. This check involves NO signature — the bundle's
  // existence is the whole test — so it is ON BY DEFAULT (stage-0 hardening,
  // 2026-11-13): every client class registers its bundle at identity creation
  // and the client re-uploads automatically when the record expires
  // (checkAndReplenishPreKeys, incl. the 404-expiry path), while the heartbeat
  // itself is fire-and-forget, so a transient rejection degrades presence
  // display only and self-heals. Set PRESENCE_REQUIRE_AUTH=false to restore the
  // legacy unauthenticated writes. The check is cached in-memory per isolate so
  // a single KV read covers many heartbeats.
  if (env.PRESENCE_REQUIRE_AUTH !== 'false') {
    if (!globalThis._presenceVerified) globalThis._presenceVerified = new Map();
    if (!globalThis._presenceVerified.has(id)) {
      const pkData = await kvGet(env, `prekey:${id}`);
      if (!pkData) return json({ error: 'User not registered', code: 'UNREGISTERED' }, 401, request);
      globalThis._presenceVerified.set(id, 1);
      if (globalThis._presenceVerified.size > 2000) {
        const entries = [...globalThis._presenceVerified.entries()];
        globalThis._presenceVerified = new Map(entries.slice(-1000));
      }
    }
  }

  // Sanitized forms of every field the beat stores — computed once, here,
  // because the ownership proof below binds exactly these values.
  // Cap pub to 200 chars (a base64 X25519/P-256 key is ≤88 chars; large values are abuse).
  const safePub = typeof pub === 'string' ? pub.slice(0, 200) : undefined;
  const safeName = sanitizeString(name, 64);
  const rawInst = typeof body.inst === 'string' ? body.inst.slice(0, 32) : undefined;
  // D14: the beat may carry the ts of the sender's OWN device registry
  // (devTs) so peers can invalidate cached device lists the moment a
  // link/unlink lands, instead of waiting out the cache TTL. It is only
  // honoured from a beat whose install signature VERIFIED (same trust
  // rule as `inst` itself and the alias renewal below), and it is only a
  // HINT: the registry peers refetch is root-signed and verified
  // client-side, so a forged hint costs one verified refetch, never
  // false data.
  const rawDevTs = typeof body.devTs === 'number' && Number.isFinite(body.devTs) && body.devTs > 0 ? body.devTs : undefined;
  // Ownership proof for the beat itself (see checkPresenceAuth). Runs
  // before any cache/store mutation, so a rejected beat changes nothing.
  const presAuthErr = await checkPresenceAuth(body, env, request, { pub: safePub, name: safeName, caps: safeCaps, inst: rawInst });
  if (presAuthErr) return presAuthErr;

  // v3.6: In-memory presence cache — only writes through to the store every 5 minutes (saves ~90% of store writes)
  // Free tier: 1000 writes/day. 30s heartbeat = 2880/day per user = over limit!
  // 5min write interval = 288/day per user = safe for 3 users on free tier
  if (!globalThis._presenceCache) globalThis._presenceCache = new Map();
  // Cap: prune to 1000 most-recently-inserted entries when the map exceeds 2000.
  // Each unique user adds 2 entries (timer + data); 2000 / 2 = 1000 distinct users.
  // Cloudflare isolates are ephemeral but can serve many unique users before restart.
  if (globalThis._presenceCache.size > 2000) {
    const entries = [...globalThis._presenceCache.entries()];
    globalThis._presenceCache = new Map(entries.slice(-1000));
  }
  const presKey = `presence:${id}`;
  const lastWrite = globalThis._presenceCache.get(presKey) || 0;
  // Identity-clone detection: `inst` is a per-INSTALL random id. Two different live insts
  // heartbeating the same identity within a heartbeat window = the same identity running on
  // two installs at once (e.g. a backup restored while the original device stays active) —
  // a Double-Ratchet-fork hazard the client warns the user about. Best-effort: the previous
  // record may live in another isolate's memory or a ≤5-min-stale KV entry, so a miss is
  // possible; a hit is always real (inst is compared only within the same identity).
  // The inst must be SIGNED by the identity that owns this id. The beat as a whole is
  // registration-gated but (until PRESENCE_SIGN_REQUIRE_AUTH) not signature-gated, so an
  // unsigned inst let any stranger POST a random inst for someone else's id and make that user see a scary
  // "your identity is running on two devices" warning on demand — a spoofable security alarm
  // trains users to ignore the real one (Socratic crypto-edge lens). Unsigned or
  // badly-signed insts are ignored entirely: no conflict raised, nothing stored.
  let safeInst = rawInst;
  if (safeInst) {
    const instSig = typeof body.instSig === 'string' ? body.instSig.slice(0, 200) : '';
    const pk = safeJsonParse(await kvGet(env, `prekey:${id}`) || 'null');
    const ok = instSig && pk?.edIdentityKey
      && await verifyEd25519(pk.edIdentityKey, utf8ToB64(`breeze-inst:${id}:${safeInst}`), instSig);
    if (!ok) safeInst = undefined;
  }
  let conflict = false;
  if (safeInst) {
    let prevRaw = globalThis._presenceCache.get(presKey + ':data');
    if (!prevRaw) prevRaw = await presenceStore(env, id).read();
    const prev = prevRaw ? safeJsonParse(prevRaw) : null;
    if (prev?.inst && prev.inst !== safeInst && Date.now() - prev.at < 90000) conflict = true;
  }
  const presData = { pub: safePub, name: safeName, at: Date.now() };
  if (body.privatePresence === true) presData.privatePresence = true;
  if (safeInst) presData.inst = safeInst;
  if (safeInst && rawDevTs) presData.devTs = rawDevTs;
  if (safeCaps) presData.caps = safeCaps;
  const previous = safeJsonParse(globalThis._presenceCache.get(presKey + ':data') || 'null');
  if (Date.now() - lastWrite > TIMEOUT_MS.PRESENCE_WRITE || previous?.privatePresence !== presData.privatePresence) {
    await presenceStore(env, id).write(JSON.stringify(presData), TTL.MIN * 6); // 6min TTL (covers 5min interval + slack)
    globalThis._presenceCache.set(presKey, Date.now());
  }
  // Always update in-memory for fast reads within same isolate
  globalThis._presenceCache.set(presKey + ':data', JSON.stringify(presData));
  // Step 5 activity-linked alias renewal: only a heartbeat whose install
  // signature VERIFIED above counts as the owner's activity (safeInst is
  // undefined for unsigned/badly-signed insts, and the pub must match the
  // reverse record inside the helper). Best-effort and internally
  // throttled; a failure here never fails the heartbeat.
  if (safeInst) {
    try { await renewAliasForActivity(env, id, safePub); } catch { /* renewal is best-effort */ }
  }
  return json(conflict ? { ok: true, conflict: true } : { ok: true }, 200, request);
}

// ============================================================
// ALIAS — Short Breeze IDs (e.g. @alice → pubkey)
// ============================================================

// Step 5 (recovery plan §4): activity-linked renewal. A signed alias
// registration also writes a reverse record alias-owner:{userId} →
// { alias, pub, renewedAt }. Ordinary account activity whose ownership the
// Worker has cryptographically verified — a signature-verified prekey
// upload, or a presence heartbeat carrying a verified install signature —
// may then extend the alias record's 90-day TTL, so an active user's
// @handle never lapses mid-use while an abandoned one still expires.
// Renewal NEVER creates or resurrects a record: a missing/expired alias
// record stays gone (re-claim is the owner's explicit act, via a fresh
// signed registration), and both records must agree on `pub` or nothing
// is touched. Throttled twice — an in-isolate check cache (~6h) and the
// persisted renewedAt (~24h) — because presence heartbeats arrive every
// ~30s and a KV write per heartbeat would burn the free-tier write quota
// exactly like the presence store's own throttle guards against.
// Honest limit: aliases registered before this step (or under the
// ALIAS_REQUIRE_AUTH=false opt-out) have no reverse record, so activity
// cannot renew them until their next signed registration.
const ALIAS_RENEW_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const _aliasRenewChecked = new Map(); // userId → last check ms (isolate-local)

function aliasOwnerKey(userId) { return `alias-owner:${userId}`; }

async function renewAliasForActivity(env, userId, pub) {
  if (!env || !env.KV || typeof userId !== 'string' || !userId || typeof pub !== 'string' || !pub) return false;
  const now = Date.now();
  const lastCheck = _aliasRenewChecked.get(userId) || 0;
  if (now - lastCheck < ALIAS_RENEW_MIN_INTERVAL_MS / 4) return false;
  _aliasRenewChecked.set(userId, now);
  if (_aliasRenewChecked.size > 5000) {
    for (const k of [..._aliasRenewChecked.keys()].slice(0, 2500)) _aliasRenewChecked.delete(k);
  }
  try {
    const reverseRaw = await kvGet(env, aliasOwnerKey(userId));
    if (!reverseRaw) return false;
    const reverse = safeJsonParse(reverseRaw);
    if (!reverse || typeof reverse.alias !== 'string') return false;
    if (reverse.pub !== pub) {
      // Stale reverse record (identity rotated / alias re-registered under a
      // different key): drop it so it can never renew a stranger's handle.
      await kvDel(env, aliasOwnerKey(userId));
      return false;
    }
    if (now - (Number(reverse.renewedAt) || 0) < ALIAS_RENEW_MIN_INTERVAL_MS) return false;
    const aliasKey = `alias:${reverse.alias}`;
    const aliasRaw = await kvGet(env, aliasKey);
    if (!aliasRaw) return false; // expired/gone — renewal must not resurrect
    const current = safeJsonParse(aliasRaw);
    if (!current || current.pub !== pub) return false;
    // Content-identical rewrite: only the KV expiration moves. setAt is
    // preserved so renewal cannot launder a claim's age.
    const renewed = await kvPut(env, aliasKey, aliasRaw, { expirationTtl: TTL.QUARTER });
    if (!renewed) return false;
    // Lost-write guard: if the reverse record moved on while we rewrote
    // (rename / alias delete / account delete landed in between), undo our
    // rewrite when the record is still exactly the bytes we renewed.
    const reverse2 = safeJsonParse(await kvGet(env, aliasOwnerKey(userId)));
    if (!reverse2 || reverse2.alias !== reverse.alias || reverse2.pub !== pub) {
      const nowRaw = await kvGet(env, aliasKey);
      if (nowRaw === aliasRaw) await kvDel(env, aliasKey);
      return false;
    }
    reverse2.renewedAt = now;
    await kvPut(env, aliasOwnerKey(userId), JSON.stringify(reverse2), { expirationTtl: TTL.QUARTER });
    return true;
  } catch { return false; }
}

async function handleAliasSet(body, env, request) {
  const { alias, pub, name, pow } = body;
  if (!alias || !pub) return json({ error: 'alias and pub required', code: 'MISSING_FIELDS' }, 400, request);
  // alias must be a string — a numeric/array alias is truthy, passes the global
  // string-only guard, and would throw on .toLowerCase() below (→ 500).
  if (typeof alias !== 'string') return json({ error: 'alias must be a string', code: 'INVALID_FIELD' }, 400, request);

  // v3.5 SPEC: Proof-of-Work anti-spam verification.
  // Previously this only checked that the fields existed — the puzzle was never
  // verified, so any {nonce, hash} object passed and the anti-spam was a no-op.
  // Re-derive SHA-256(challenge:nonce) and require the top `difficulty` bits to be
  // zero (matches the client's generatePoW: first32 < 2^(32-difficulty)). The
  // challenge must embed this identity key so a solved token can't be replayed for
  // a different pubkey.
  // Cap pub size: P-256 JWK is ≤~300 chars, X25519 raw base64url is 44 chars.
  if (typeof pub !== 'string' || pub.length > 2000) return json({ error: 'pub too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  if (!pow || typeof pow.nonce !== 'number' || typeof pow.challenge !== 'string') {
    return json({ error: 'Proof-of-work token required', code: 'POW_REQUIRED' }, 400, request);
  }
  {
    const difficulty = Math.min(Math.max(parseInt(pow.difficulty) || 0, 0), 32);
    const minDifficulty = parseInt(env.MIN_POW_DIFFICULTY) || 20;
    if (difficulty < minDifficulty || pow.challenge.length > 512 || !pow.challenge.startsWith(pub + ':')) {
      return json({ error: 'Invalid proof-of-work', code: 'POW_INVALID' }, 400, request);
    }
    // Freshness check: makeChallengeString embeds a Unix-ms timestamp as the last
    // colon-delimited segment. If parseable + older than 10 min → expired.
    // Old-format challenges (e.g. "pubkey:breeze-test") have a non-numeric last
    // segment so parseInt returns NaN and Number.isFinite skips the check —
    // backward-compatible with pre-timestamp clients.
    // The challenge is fully client-controlled, so we must ALSO bound the future:
    // a far-future timestamp makes (now - ts) negative — passing the past-only
    // check forever — letting ONE solved token be replayed indefinitely to register
    // unlimited aliases (the challenge binds pub, not the alias). MAX_POW_FUTURE_MS
    // is the clock-skew tolerance; beyond it the token's replay window stays bounded.
    const MAX_POW_AGE_MS = TIMEOUT_MS.POW_AGE;
    const MAX_POW_FUTURE_MS = TIMEOUT_MS.POW_FUT;
    const parts = pow.challenge.split(':');
    const challengeTs = parseInt(parts[parts.length - 1], 10);
    if (Number.isFinite(challengeTs) &&
        (Date.now() - challengeTs > MAX_POW_AGE_MS || challengeTs - Date.now() > MAX_POW_FUTURE_MS)) {
      return json({ error: 'Proof-of-work expired', code: 'POW_EXPIRED' }, 400, request);
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pow.challenge + ':' + pow.nonce));
    const first32 = new DataView(digest).getUint32(0, false);
    const target = Math.pow(2, 32 - difficulty) >>> 0;
    if (first32 >= target) {
      return json({ error: 'Invalid proof-of-work', code: 'POW_INVALID' }, 400, request);
    }
  }

  // Validate alias: 3-20 chars, a-z0-9_
  const clean = alias.toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (clean.length < 3 || clean.length > 20) return json({ error: 'Alias must be 3-20 chars (a-z, 0-9, _)', code: 'INVALID_ALIAS' }, 400, request);

  // Ed25519 ownership binding (anti-impersonation) — MANDATORY by default
  // since recovery-plan step 5 (2026-11-15). The PoW above only rate-limits;
  // it does NOT prove the registrant controls `pub`, so a first-come
  // registrant could point an unclaimed @handle at someone else's identity
  // key (impersonation) or squat handles. The caller must supply
  // { userId, ts, sig } proving the signer's registered identity key equals
  // the alias target `pub` (the same ownership check handleAliasDelete
  // enforces). A supplied-but-invalid signature is always rejected.
  // ALIAS_REQUIRE_AUTH=false is the explicit legacy opt-out (PoW-only
  // registration), following the PRESENCE/TURN_REQUIRE_AUTH convention:
  // required unless set to the string 'false'. Every shipped client signs
  // (rename, identity creation, phrase restore), so the default breaks no
  // current client. Challenge is distinct from alias-delete to prevent
  // cross-endpoint replay.
  const { userId: aliasUserId, ts: aliasTs, sig: aliasSig } = body;
  const hasAliasSig = aliasTs !== undefined || aliasSig !== undefined;
  let aliasVerified = false;
  if (hasAliasSig) {
    if (aliasTs === undefined || aliasSig === undefined)
      return json({ error: 'ts and sig must both be provided', code: 'PARTIAL_AUTH' }, 400, request);
    if (typeof aliasSig !== 'string' || aliasSig.length > 500)
      return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
    if (typeof aliasTs !== 'number' || !Number.isFinite(aliasTs) || Math.abs(Date.now() - aliasTs) > TIMEOUT_MS.REQ_TS)
      return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
    if (!aliasUserId || !validateUserId(aliasUserId))
      return json({ error: 'valid userId required for signed alias registration', code: 'INVALID_USER_ID' }, 400, request);
    const bundleRaw = await kvGet(env, `prekey:${aliasUserId}`);
    const bundle = bundleRaw ? safeJsonParse(bundleRaw) : null;
    if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
      return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
    if (bundle.identityKey !== pub)
      return json({ error: 'alias target pub does not match the account identity key', code: 'PUB_MISMATCH' }, 403, request);
    const ok = await verifyEd25519(bundle.edIdentityKey, btoa(`breeze-alias-set:${clean}:${aliasTs}`), aliasSig);
    if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
    aliasVerified = true;
  } else if (env.ALIAS_REQUIRE_AUTH !== 'false') {
    return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
  }

  // Check if taken
  const existing = await kvGet(env, `alias:${clean}`);
  if (existing) {
    const data = safeJsonParse(existing);
    if (data && data.pub !== pub) return json({ error: 'Alias already taken', code: 'ALIAS_TAKEN' }, 409, request);
  }

  // Store with a 90-day TTL (recovery plan §2 item 4; step 5 completed
  // 2026-11-15): the alias table is an identifier mapping at rest on the
  // operator's storage, and a handle whose owner is gone must not burn
  // forever. Expiry is read-through (KV), so a lapsed record never blocks a
  // new claim — by a stranger OR by the owner's own re-registration, which
  // also refreshes the TTL. Between registrations, verified ordinary
  // account activity renews the TTL via renewAliasForActivity (the reverse
  // record written just below is what authorizes that).
  // SHARE_PLAN stage 6 step 2: a registration may publish the owner's
  // home relays (sanitized to the home-list contract), so resolving
  // the alias on ANY relay that holds the record — including the
  // owner's own, reached via an @alias@relay address — teaches the
  // resolver where the owner actually lives. The record is returned
  // whole by handleAliasGet, so the field flows with no get change.
  const aliasRelays = sanitizeHomeList(body.relays);
  const aliasSaved = await kvPut(env, `alias:${clean}`, JSON.stringify({ pub, name: sanitizeString(name, 64), setAt: Date.now(), ...(aliasRelays ? { relays: aliasRelays } : {}) }), { expirationTtl: TTL.QUARTER });
  if (!aliasSaved) return json({ error: 'Failed to store alias', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify: the taken-check above is check-then-act — two concurrent
  // registrations for the SAME handle both see it free, both write, and the second
  // write wins while the first caller is told ok:true and believes they own an
  // alias that now points at someone else's key. Re-read and confess the loss with
  // 409 instead of silently signing it (deliberately NOT repaired by rewriting —
  // the winner's claim is a valid registration; ours is the collision loser).
  const verifyRaw = await kvGet(env, `alias:${clean}`);
  const winner = verifyRaw ? safeJsonParse(verifyRaw) : null;
  if (winner && winner.pub !== pub)
    return json({ error: 'Alias already taken', code: 'ALIAS_TAKEN' }, 409, request);
  // Step 5: a signature-verified registration records the reverse mapping
  // userId → alias that activity-linked renewal (renewAliasForActivity)
  // and account deletion use. Best-effort: the registration itself already
  // succeeded, and a missing reverse record only means activity cannot
  // renew this handle until the next signed registration.
  if (aliasVerified) {
    await kvPut(env, aliasOwnerKey(aliasUserId), JSON.stringify({ alias: clean, pub, renewedAt: Date.now() }), { expirationTtl: TTL.QUARTER });
  }
  return json({ ok: true, alias: clean }, 200, request);
}

// ============================================================
// ALIAS DELETE — release a vanity alias without deleting the account
//
// Without this, the only way to free an alias is to delete the entire account.
// This endpoint lets a user reclaim or reassign their @handle while keeping
// their identity, contacts, messages and billing record intact.
//
// Auth: same Ed25519 pattern as handleAccountDelete but with a different
// challenge to prevent cross-endpoint replay:
//   sig = Ed25519-sign(`breeze-alias-delete:{alias}:{ts}`)
// Ownership is double-verified: the stored alias record's `pub` must equal
// the `identityKey` in the requester's prekey bundle — the same check
// handleAccountDelete does for optional alias release.
// ============================================================
async function handleAliasDelete(body, env, request) {
  const { alias, userId, ts, sig } = body;
  if (!alias || !userId || !sig || ts === undefined)
    return json({ error: 'alias, userId, ts, sig required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof alias !== 'string' || typeof sig !== 'string')
    return json({ error: 'invalid field types', code: 'INVALID_FIELD' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  if (sig.length > 500) return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);

  const clean = alias.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  if (clean.length < 3) return json({ error: 'invalid alias', code: 'INVALID_FIELD' }, 400, request);

  const data = await kvGet(env, `prekey:${userId}`);
  const bundle = data ? safeJsonParse(data) : null;
  if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
    return json({ error: 'No registered identity key to authenticate deletion', code: 'NO_IDENTITY_KEY' }, 403, request);

  const challenge = `breeze-alias-delete:${clean}:${ts}`;
  const ok = await verifyEd25519(bundle.edIdentityKey, btoa(challenge), sig);
  if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);

  const aliasRec = safeJsonParse(await kvGet(env, `alias:${clean}`));
  if (!aliasRec) return json({ ok: true, removed: false }, 200, request);
  if (aliasRec.pub !== bundle.identityKey)
    return json({ error: 'Alias not owned by this identity', code: 'NOT_OWNER' }, 403, request);

  const aliasDeleted = await kvDel(env, `alias:${clean}`);
  if (!aliasDeleted) return json({ error: 'Failed to delete alias', code: 'STORE_FAILED' }, 500, request);
  // Drop the step-5 reverse record too when it points at this handle, or
  // activity renewal would keep a stale mapping around (it could never
  // resurrect the alias — renewal requires the record to exist — but the
  // reverse entry is this account's data and dies with the claim).
  const reverse = safeJsonParse(await kvGet(env, aliasOwnerKey(userId)));
  if (reverse && reverse.alias === clean) await kvDel(env, aliasOwnerKey(userId));
  return json({ ok: true, removed: true }, 200, request);
}

// ============================================================
// DEVICE REGISTRY — multi-device Phase 1
//
// A "device" is just another Breeze identity (its own keypair, prekeys, inbox and ratchet
// sessions — all machinery that already exists per-pubkey). This registry is the ONLY new
// primitive: a root-signed list binding several device identities into one account, so a
// sender can fan the same message out to every device. The wire format is unchanged; a
// client that has no registry entry keeps being addressed as a single device.
//
// Trust model: the FIRST device's Ed25519 identity key is the account root and the sole
// signer. The relay stores the list but cannot forge it — clients re-verify the signature
// against the root key they already pinned for the contact. A malicious relay can at worst
// WITHHOLD the list, which degrades to today's single-device behaviour (fail-open by design).
// ============================================================
async function handleDeviceSet(body, env, request) {
  const { accountId, root, devices, ts, sig } = body;
  if (!accountId || !root || !Array.isArray(devices) || !ts || !sig)
    return json({ error: 'accountId, root, devices, ts, sig required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(accountId)) return json({ error: 'invalid accountId', code: 'INVALID_ID' }, 400, request);
  if (typeof root !== 'string' || root.length > 200) return json({ error: 'invalid root', code: 'INVALID_FIELD' }, 400, request);
  // accountId must be derived from root — the registry key is not free-form.
  if (root.slice(0, 12) !== accountId) return json({ error: 'accountId must match root', code: 'ID_MISMATCH' }, 400, request);
  if (devices.length < 1 || devices.length > 10) return json({ error: '1-10 devices', code: 'INVALID_FIELD' }, 400, request);
  for (const d of devices) {
    if (!d || typeof d.pub !== 'string' || d.pub.length > 200) return json({ error: 'invalid device pub', code: 'INVALID_FIELD' }, 400, request);
    d.name = sanitizeString(d.name || '', 30);
  }
  // The root device must itself be in the list (removing it would orphan the registry).
  if (!devices.some(d => d.pub === root)) return json({ error: 'root must be a device', code: 'ROOT_NOT_DEVICE' }, 400, request);
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);

  // Signature: root's REGISTERED Ed25519 key (from its prekey bundle) over a digest of the
  // canonical device list. Using the registered key means a stolen root X25519 pub alone
  // cannot rewrite the registry, and binding ts bounds replay of a captured set.
  const pkRaw = await kvGet(env, `prekey:${accountId}`);
  const bundle = pkRaw ? safeJsonParse(pkRaw) : null;
  if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
    return json({ error: 'No registered identity key for root', code: 'NO_IDENTITY_KEY' }, 403, request);
  const digest = await sha256Short(JSON.stringify(devices.map(d => d.pub)));
  const pinnedOwner = await readPrekeyOwner(env, accountId);
  const ok = await verifyEd25519(pinnedOwner?.edIdentityKey || bundle.edIdentityKey, utf8ToB64(`breeze-device-set:${accountId}:${ts}:${digest}`), sig);
  if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);

  // A signed set is public (/device/list returns it verbatim), so the signature alone does
  // not say who is posting it. Never step back to an older set: otherwise a device that was
  // just unlinked re-posts the previous one inside the ts window and is linked again.
  const prev = safeJsonParse(await kvGet(env, `devices:${accountId}`) || 'null');
  if (prev && typeof prev.ts === 'number' && ts < prev.ts)
    return json({ error: 'A newer device list is already stored', code: 'STALE_REGISTRY' }, 409, request);

  try {
    for (const device of prev?.devices || []) if (!devices.some(d => d.pub === device.pub)) await tombstonePushDevice(env, accountId, device.pub.slice(0, 12));
  } catch (e) { console.error('[push-unlink]', e?.message ?? e); return json({ error: 'Push revocation unavailable' }, 503, request); }

  const stored = await kvPut(env, `devices:${accountId}`,
    JSON.stringify({ root, devices, ts, sig }), { expirationTtl: TTL.MONTH * 3 });
  if (!stored) return json({ error: 'Failed to store device list', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true, count: devices.length }, 200, request);
}

async function handleAccountActivity(body, env, request) {
  const { userId, event } = body;
  if (!validateUserId(userId)) return json({ error: 'invalid userId' }, 400, request);
  const owner = await readPrekeyOwner(env, userId);
  if (!owner?.edIdentityKey) return json({ error: 'No owner' }, 404, request);
  if (event) {
    if (event.userId !== userId || event.pub !== owner.identityKey || event.ed !== owner.edIdentityKey || !['session', 'push'].includes(event.kind) || typeof event.id !== 'string' || !/^[a-f0-9]{32,64}$/.test(event.id) || !Number.isSafeInteger(event.ts) || Math.abs(Date.now() - event.ts) > TIMEOUT_MS.REQ_TS || typeof event.sig !== 'string' || event.sig.length > 500) return json({ error: 'Invalid activity' }, 400, request);
    const clean = { userId, pub: sanitizeString(event.pub, 200), ed: sanitizeString(event.ed, 200), kind: event.kind, id: sanitizeString(event.id, 64), ts: event.ts, sig: event.sig };
    const text = 'BreezeAccountActivity/v1:' + JSON.stringify([clean.userId, clean.pub, clean.ed, clean.kind, clean.id, clean.ts]);
    if (!await verifyEd25519(owner.edIdentityKey, utf8ToB64(text), clean.sig)) return json({ error: 'Invalid signature' }, 403, request);
    const key = `activity:${userId}:${clean.kind}:${clean.id}`;
    const old = await kvGet(env, key, true);
    if (!await kvPut(env, key, old || JSON.stringify(clean), { expirationTtl: TTL.MONTH * 3 })) return json({ error: 'Activity not saved' }, 503, request);
    return json({ ok: true }, 200, request);
  }
  const { ts, sig } = body, reader = body.reader || userId;
  if (!validateUserId(reader) || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS || typeof sig !== 'string' || sig.length > 500) return json({ error: 'Authentication required' }, 403, request);
  const readerOwner = reader === userId ? owner : await readPrekeyOwner(env, reader);
  if (!readerOwner?.edIdentityKey || !await verifyEd25519(readerOwner.edIdentityKey, utf8ToB64(`breeze-activity-read:${reader}:${ts}`), sig)) return json({ error: 'Invalid signature' }, 403, request);
  if (reader !== userId) {
    const reg = safeJsonParse(await kvGet(env, `devices:${userId}`));
    if (reg?.root !== owner.identityKey || !reg.devices?.some(d => d.pub === readerOwner.identityKey)) return json({ error: 'Not a linked device' }, 403, request);
    const digest = await sha256Short(JSON.stringify(reg.devices.map(d => d.pub)));
    if (!await verifyEd25519(owner.edIdentityKey, utf8ToB64(`breeze-device-set:${userId}:${reg.ts}:${digest}`), reg.sig)) return json({ error: 'Invalid registry' }, 403, request);
  }
  const listed = await env.KV.list({ prefix: `activity:${userId}:`, limit: 64 });
  const events = await Promise.all(listed.keys.map(async k => safeJsonParse(await kvGet(env, k.name, true))));
  return json({ events: events.filter(Boolean), complete: listed.list_complete === true }, 200, request);
}

// Public read: returns the signed record verbatim so the CLIENT can verify the root's
// signature itself instead of trusting the relay's word for the device set.
async function handleDeviceList(body, env, request) {
  const { accountId } = body;
  if (!accountId) return json({ error: 'accountId required', code: 'MISSING_ID' }, 400, request);
  if (!validateUserId(accountId)) return json({ error: 'invalid accountId', code: 'INVALID_ID' }, 400, request);
  const raw = await kvGet(env, `devices:${accountId}`);
  if (!raw) return json({ devices: null }, 200, request);
  const rec = safeJsonParse(raw);
  if (!rec) return json({ devices: null }, 200, request);
  // Touch-on-read: the registry is only ever WRITTEN by /link and /unlink, so an account
  // that simply keeps messaging would hit the 3-month KV TTL and silently drop back to
  // single-device — the promise dies of old age (Socratic lifecycle lens). An ACTIVE
  // account's registry is read constantly (every sender, every 5 min), so refreshing the
  // TTL on read keeps it alive exactly as long as anyone still uses it. Throttled to one
  // rewrite per account per day per isolate.
  if (!globalThis._devTouch) globalThis._devTouch = new Map();
  const lastTouch = globalThis._devTouch.get(accountId) || 0;
  if (Date.now() - lastTouch > 86400000) {
    globalThis._devTouch.set(accountId, Date.now());
    if (globalThis._devTouch.size > 2000) {
      const entries = [...globalThis._devTouch.entries()];
      globalThis._devTouch = new Map(entries.slice(-1000));
    }
    // Write back only what we read: a /link or /unlink landing between the GET
    // above and this PUT would otherwise be clobbered by the stale copy — a
    // READ path resurrecting a device the owner just removed. If the record
    // changed, the concurrent writer already refreshed the TTL, so skipping
    // the rewrite costs nothing (same bounded-race doctrine as the other
    // lost-write verifiers: narrows the window, does not eliminate it).
    const current = await kvGet(env, `devices:${accountId}`);
    if (current === raw) {
      await kvPut(env, `devices:${accountId}`, raw, { expirationTtl: TTL.MONTH * 3 });
    }
  }
  // Include the root's registered Ed25519 key so a LINKING device can TOFU-pin it in the same
  // gesture that carries the root pub out-of-band. Established clients ignore this field and
  // verify against the signing key they already pinned from message signatures — never against
  // a relay-supplied key, which would make the check circular.
  const pk = safeJsonParse(await kvGet(env, `prekey:${accountId}`) || 'null');
  if (pk?.edIdentityKey) rec.rootEd = pk.edIdentityKey;
  return json(rec, 200, request);
}

async function handleAliasGet(body, env, request) {
  const { alias, aliases } = body;

  // Batch mode: { aliases: ['alice','bob',...] } → { results: { alice: {...}, bob: null } }.
  // Resolving a contact list of @handles one-by-one is N requests + N KV reads; the
  // batch path cuts it to one request (mirrors the presence batch-check pattern) and
  // eases free-tier KV read pressure. Unresolved/invalid entries map to null rather
  // than failing the whole call.
  if (Array.isArray(aliases)) {
    const results = {};
    // Dedup + sanitize + cap at 50 to bound KV reads per request.
    const seen = new Set();
    const cleaned = [];
    for (const a of aliases) {
      if (typeof a !== 'string') continue;
      const c = a.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (c.length < 3 || c.length > 20 || seen.has(c)) continue;
      seen.add(c);
      cleaned.push(c);
      if (cleaned.length >= 50) break;
    }
    // Independent reads — fire concurrently instead of one-at-a-time so up to 50
    // sequential round-trips become one parallel batch (same fix as the presence batch-check).
    await Promise.all(cleaned.map(async (c) => {
      const raw = await kvGet(env, `alias:${c}`);
      results[c] = raw ? (safeJsonParse(raw) || null) : null;
    }));
    return json({ results }, 200, request);
  }

  if (!alias) return json({ error: 'alias required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof alias !== 'string') return json({ error: 'alias must be a string', code: 'INVALID_FIELD' }, 400, request);

  const clean = alias.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const data = await kvGet(env, `alias:${clean}`);
  if (!data) return json({ error: 'Not found', code: 'NOT_FOUND' }, 404, request);

  const aliasData = safeJsonParse(data);
  if (!aliasData) return json({ error: 'Not found', code: 'NOT_FOUND' }, 404, request);
  return json(aliasData, 200, request);
}

// Lost-write recovery for grp:{token} mutations — the same KV last-write-wins race
// class as the message queues (see handleSealedSend for the full discussion). Every
// group mutation is one object mutated read-modify-write: two handlers touching the
// same group in the same instant each read the old object, and the loser's write is
// clobbered while BOTH callers get success. For kick/leave that silence is a PCS
// regression, not a roster nit: everyone who looked between write and clobber saw the
// member gone and rotated sender keys, but the final state still lists them — and
// since the epoch bump was lost too, they keep decrypting.
// After a successful store: re-read, and run `check` on the just-read object.
// Mutation present → done. Absent → `reapply` it onto the fresh object and write
// once more. Bounded to ONE repair write: this is recovery, not exactly-once — a
// third writer in the same tick can still clobber the repair; closing that window
// needs Durable Objects (roadmap C10), not retries.
// `check` tests the semantic postcondition (member gone / admin present / name
// equal), not "did my exact write land" — so a stale read-back (KV is eventually
// consistent) that triggers a repair just rewrites the same state, never a
// double-apply (e.g. kick re-bumps to the same target epoch, not +2).
// `reapply` may veto by leaving the object unchanged (a concurrent ban beating a
// join, a transfer target who just left). Returns the post-verify group object
// (after repair), or null when the group vanished between our write and the
// verify read — callers that must report honestly check the result.
async function grpVerifyRepair(env, token, check, reapply) {
  const verifyRaw = await kvGet(env, `grp:${token}`);
  const seen = verifyRaw ? safeJsonParse(verifyRaw) : null;
  if (!seen || !Array.isArray(seen.members)) return null;
  if (!check(seen)) {
    reapply(seen);
    await kvPut(env, `grp:${token}`, JSON.stringify(seen), { expirationTtl: TTL.MONTH });
  }
  return seen;
}

async function handleGroupCreate(body, env, request) {
  const { name: rawName, creatorId, creatorPub: rawCreatorPub, creatorName: rawCreatorName, members, ttl, caps } = body;
  const name = sanitizeString(rawName, 50);
  const creatorName = sanitizeString(rawCreatorName, 64);
  // Public keys must be strings: a non-string object passes the !x presence check
  // but cannot be used as a base64 key and would corrupt the group member record.
  if (typeof rawCreatorPub !== 'string') return json({ error: 'creatorPub must be a string', code: 'INVALID_TYPE' }, 400, request);
  // Cap public keys at 200 chars (X25519/P-256 base64 is ≤88 chars; large values are abuse).
  const creatorPub = rawCreatorPub.slice(0, 200);
  if (!name || !creatorId || !creatorPub) return json({ error: 'name, creatorId, creatorPub required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(creatorId)) return json({ error: 'invalid creatorId', code: 'INVALID_USER_ID' }, 400, request);
  // Ownership proof (same binding as handleGroupJoin): creatorId = creatorPub.slice(0,12),
  // so the pub must start with the claimed id. Without it an unsigned create can mint a
  // member record whose pub doesn't belong to its claimed id — and safeMemberList on every
  // client filters exactly that record out, leaving the group apparently creator-less.
  if (!creatorPub.startsWith(creatorId))
    return json({ error: 'creatorPub does not match creatorId', code: 'KEY_MISMATCH' }, 400, request);
  // v3.1: Validate name length
  if (name.length > 50) return json({ error: 'Group name max 50 chars', code: 'INVALID_NAME' }, 400, request);
  // v3.1: Validate initial member count
  if (Array.isArray(members) && members.length > 100) return json({ error: 'Max 100 members', code: 'GROUP_FULL' }, 400, request);

  // Generate short invite token — uniform 12-char base-36.
  // The old approach (8 bytes → b.toString(36) → join → slice(12)) produces variable-length
  // output: when all 8 bytes are < 36 (each yields 1 char) the joined string is only 8 chars
  // and slice(0,12) returns an 8-char token with ≈41 bits of entropy rather than 12 chars
  // (≈62 bits). The new approach requests exactly 12 random bytes and maps each to one of 36
  // chars via modulo. Modulo bias is (256 mod 36)/256 ≈ 1.5% — negligible for an invite token.
  const TOKEN_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
  const tokenBytes = new Uint8Array(12);
  crypto.getRandomValues(tokenBytes);
  const token = Array.from(tokenBytes, b => TOKEN_CHARS[b % 36]).join('');

  // N3 (group): persist the creator's advertised capabilities on the member record so
  // a peer can compute the group capability floor (negotiate.js negotiateGroup) from a
  // single group/info call instead of a presence check per member. Sanitized identically
  // to the presence/bundle path (≤20 strings, ≤32 chars). Omitted for legacy clients.
  const creatorRecord = { id: creatorId, pub: creatorPub, name: (creatorName || 'Creator').slice(0, 30) };
  const creatorCaps = sanitizeCaps(caps);
  if (creatorCaps) creatorRecord.caps = creatorCaps;

  // Optional Ed25519 auth (checkGroupAuth; mandatory under GROUP_REQUIRE_AUTH — same
  // verified-when-present rollout as the other group ops this flag already covers).
  // creatorId + creatorPub are both attacker-chosen and the victim's real pub is public
  // via prekey/fetch, so unsigned create can attribute a group — and its creator role —
  // to anyone's identity. No invite token exists yet, so the challenge's token slot is
  // empty; `bind` carries the stored creator fields so a captured signature can't be
  // replayed with a swapped pub or renamed attribution.
  const cAuth = await checkGroupAuth(env, request, 'create', '', creatorId, body.ts, body.sig,
    await sha256Short(JSON.stringify([creatorPub, name, creatorName || '', creatorCaps || []])));
  if (cAuth) return cAuth;

  const group = {
    name: name.slice(0, 50),
    creatorId,
    creatorPub,
    creatorName: (creatorName || 'Creator').slice(0, 30),
    members: [creatorRecord],
    epoch: 0, // I3: group sender-key epoch; bumped on kick so members rotate keys
    createdAt: Date.now(),
  };

  // Store with 30-day TTL (invite link expires)
  const created = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!created) return json({ error: 'Failed to create group', code: 'STORE_FAILED' }, 500, request);

  return json({ token, name: group.name, memberCount: 1 }, 201, request);
}

async function handleGroupJoin(body, env, request) {
  const { token, memberId, memberPub: rawMemberPub, memberName: rawMemberName, caps } = body;
  const memberName = sanitizeString(rawMemberName, 64);
  if (typeof rawMemberPub !== 'string') return json({ error: 'memberPub must be a string', code: 'INVALID_TYPE' }, 400, request);
  const memberPub = rawMemberPub.slice(0, 200);
  if (!token || !memberId || !memberPub) return json({ error: 'token, memberId, memberPub required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(memberId)) return json({ error: 'invalid memberId', code: 'INVALID_USER_ID' }, 400, request);
  // Ownership proof: memberId = memberPub.slice(0,12), so pub must start with the claimed id.
  // Without this, any invite holder could join/update under a different user's memberId, hijacking
  // that member's pub key slot and capturing messages encrypted to them.
  if (!memberPub.startsWith(memberId))
    return json({ error: 'memberPub does not match memberId', code: 'KEY_MISMATCH' }, 400, request);
  // Bind memberPub, memberName, and caps into the Ed25519 challenge so an
  // invite holder cannot impersonate another member to downgrade caps (e.g.
  // stripping group-v5) or overwrite their key/name when auth is supplied or
  // GROUP_REQUIRE_AUTH=true is enabled.
  const jBind = await sha256Short(JSON.stringify([memberPub, memberName || '', sanitizeCaps(caps) || []]));
  const jAuth = await checkGroupAuth(env, request, 'join', token, memberId, body.ts, body.sig, jBind);
  if (jAuth) return jAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Invite link expired or invalid', code: 'EXPIRED' }, 404, request);

  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Invite link expired or invalid', code: 'EXPIRED' }, 404, request);

  // Durable removal: a member the admins kicked cannot rejoin via the (still-valid) invite
  // token. The creator can re-allow them with group/admin action:'unban'.
  if (Array.isArray(group.banned) && group.banned.includes(memberId)) {
    return json({ error: 'You have been removed from this group', code: 'BANNED' }, 403, request);
  }

  // Already a member: refresh the mutable fields (pub/name/caps) rather than no-op.
  // Clients re-call join on reconnect; without this, the N3 capability snapshot would
  // stay frozen at first-join, so a client that upgrades (gains group-v5/franking)
  // could never raise the group floor without leaving and rejoining. pub/name can also
  // legitimately change (key rotation, rename). Persist only when something changed to
  // avoid a wasteful KV write on every reconnect.
  const existing = group.members.find(m => m.id === memberId);
  if (existing) {
    const newName = (memberName || existing.name || 'Member').slice(0, 30);
    const newCaps = sanitizeCaps(caps);
    let changed = false;
    if (existing.pub !== memberPub) { existing.pub = memberPub; changed = true; }
    if (existing.name !== newName) { existing.name = newName; changed = true; }
    // Only overwrite caps when the rejoin actually advertised them (a legacy reconnect
    // with no caps must not erase a previously-recorded capability set).
    if (newCaps && JSON.stringify(existing.caps) !== JSON.stringify(newCaps)) { existing.caps = newCaps; changed = true; }
    if (changed) {
      const saved = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
      if (!saved) return json({ error: 'Failed to update group', code: 'STORE_FAILED' }, 500, request);
      // Lost-write verify (grpVerifyRepair header): a concurrent mutation can clobber
      // the refreshed record. Repair merges our fields onto the winner's object; if
      // the member is gone from `seen` entirely (concurrent kick/leave) we do NOT
      // resurrect them — the leave is the newer, authorized intent.
      await grpVerifyRepair(env, token,
        g => { const m = g.members.find(mm => mm.id === memberId); return !!m && m.pub === memberPub && m.name === newName && JSON.stringify(m.caps || null) === JSON.stringify(newCaps || null); },
        g => { const m = g.members.find(mm => mm.id === memberId); if (!m) return; m.pub = memberPub; m.name = newName; if (newCaps) m.caps = newCaps; });
    }
    return json({ ok: true, name: group.name, members: group.members, epoch: group.epoch | 0, alreadyMember: true, refreshed: changed, creatorId: group.creatorId, admins: Array.isArray(group.admins) ? group.admins : [], announceOnly: group.announceOnly === true }, 200, request);
  }

  // Max 100 members per group (matches README and UI cap)
  if (group.members.length >= 100) return json({ error: 'Group is full', code: 'GROUP_FULL' }, 400, request);

  // Add new member (with N3 capability snapshot — see handleGroupCreate).
  const memberRecord = { id: memberId, pub: memberPub, name: (memberName || 'Member').slice(0, 30) };
  const memberCaps = sanitizeCaps(caps);
  if (memberCaps) memberRecord.caps = memberCaps;
  group.members.push(memberRecord);
  const joined = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!joined) return json({ error: 'Failed to join group', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify (grpVerifyRepair header): two joins in the same instant clobber
  // each other — the loser thinks they joined but isn't in the stored roster, so they
  // never receive sender keys. Reapply vetoes when a concurrent ban or the 100-member
  // cap won the race; report the true outcome instead of a silent non-join.
  const afterJoin = await grpVerifyRepair(env, token,
    g => g.members.some(m => m.id === memberId),
    g => {
      if (Array.isArray(g.banned) && g.banned.includes(memberId)) return;
      if (g.members.length >= 100) return;
      g.members.push(memberRecord);
    });
  if (afterJoin === null) return json({ error: 'Invite link expired or invalid', code: 'EXPIRED' }, 404, request);
  if (!afterJoin.members.some(m => m.id === memberId)) {
    const bannedWon = Array.isArray(afterJoin.banned) && afterJoin.banned.includes(memberId);
    return bannedWon
      ? json({ error: 'You have been removed from this group', code: 'BANNED' }, 403, request)
      : json({ error: 'Group is full', code: 'GROUP_FULL' }, 400, request);
  }

  return json({ ok: true, name: group.name, members: group.members, epoch: group.epoch | 0, creatorId: group.creatorId, admins: Array.isArray(group.admins) ? group.admins : [], announceOnly: group.announceOnly === true }, 200, request);
}

async function handleGroupInfo(body, env, request) {
  const { token } = body;
  if (!token) return json({ error: 'token required', code: 'MISSING_TOKEN' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Not found', code: 'NOT_FOUND' }, 404, request);

  const group = safeJsonParse(data);
  if (!group) return json({ error: 'Not found', code: 'NOT_FOUND' }, 404, request);
  // Touch-on-read (same pattern and reasoning as handleDeviceList): `grp:` is written ONLY by
  // membership mutations — create/join/kick/admin/rename/leave — each with a 1-month TTL. A
  // stable group that simply keeps chatting never mutates its roster, so after 30 quiet days
  // the record evaporated and every invite link, roster and moderation state went with it
  // (Socratic lifecycle lens). Reads keep an in-use group alive; throttled to 1/day/group.
  if (!globalThis._grpTouch) globalThis._grpTouch = new Map();
  if (Date.now() - (globalThis._grpTouch.get(token) || 0) > 86400000) {
    globalThis._grpTouch.set(token, Date.now());
    if (globalThis._grpTouch.size > 2000) {
      globalThis._grpTouch = new Map([...globalThis._grpTouch.entries()].slice(-1000));
    }
    await kvPut(env, `grp:${token}`, data, { expirationTtl: TTL.MONTH });
  }
  // Expose creatorId + admins so clients can render moderation badges and gate the
  // kick/admin UI to the right members (the server still re-authorizes every action).
  // announceOnly rides along: it is the relay record's posting mode (see
  // handleGroupPosting), and every member's client syncs it from here to gate
  // sending and receiving — a flag only the toggling admin's device knew about
  // would restrict nobody else.
  return json({
    name: group.name, members: group.members, creatorName: group.creatorName,
    creatorId: group.creatorId, admins: Array.isArray(group.admins) ? group.admins : [],
    announceOnly: group.announceOnly === true,
    epoch: group.epoch | 0, createdAt: group.createdAt,
  }, 200, request);
}

// Optional Ed25519 auth for group moderation. Group ops authorize by comparing a
// client-supplied id (adminId/memberId) against group.creatorId/admins — but creatorId is
// publicly readable via group/info, so without a caller signature ANY member (or anyone with
// the invite token) could claim an authorized id and kick members, self-promote, transfer
// ownership, rename, or delete the group. These are server-side state changes with no
// client-side crypto recourse, so the E2E model does not cover them.
//
// Verified whenever {ts,sig} are supplied (forgeries rejected); required outright when
// GROUP_REQUIRE_AUTH is set — flip that on once clients sign. Default (no sig + flag unset)
// preserves the legacy flow so current clients keep working until updated. sig is Ed25519
// over `breeze-group-${action}:${token}:${actorId}:${ts}:${bind}`, verified against the
// actor's registered edIdentityKey.
//
// `bind` carries the operation's security-relevant target(s) — kickId / newCreatorId /
// sub-action+targetId / new name — so the signature also authenticates WHAT is being done,
// not just who/which-group/when. Without it the signed payload omitted the target: the
// untrusted relay, which sees the request, could swap kickId, redirect a transfer to an
// attacker-chosen member, or turn a signed "demote X" into "promote Y" / "unban Z" while
// the signature still verified (within the 5-min window). Since no client signs yet, the
// canonical signed format is fixed here before signing goes live. Returns a Response on
// failure, or null to proceed.
async function checkGroupAuth(env, request, action, token, actorId, ts, sig, bind = '') {
  const hasSig = ts !== undefined || sig !== undefined;
  if (hasSig) {
    if (ts === undefined || sig === undefined) return json({ error: 'ts and sig must both be provided', code: 'PARTIAL_AUTH' }, 400, request);
    if (typeof sig !== 'string' || sig.length > 500) return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
    if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS) return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
    const pkRaw = await kvGet(env, `prekey:${actorId}`);
    const bundle = pkRaw ? safeJsonParse(pkRaw) : null;
    if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey) return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
    const ok = await verifyEd25519(bundle.edIdentityKey, utf8ToB64(`breeze-group-${action}:${token}:${actorId}:${ts}:${bind}`), sig);
    if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
    return null;
  }
  if (env.GROUP_REQUIRE_AUTH === 'true') return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
  return null;
}

// v3.3: Enterprise — Group member management
async function handleGroupKick(body, env, request) {
  const { token, kickId, adminId } = body;
  if (!token || !kickId || !adminId) return json({ error: 'token, kickId, adminId required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(kickId) || !validateUserId(adminId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const kAuth = await checkGroupAuth(env, request, 'kick', token, adminId, body.ts, body.sig, kickId);
  if (kAuth) return kAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  const group = safeJsonParse(data);
  if (!group) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  // Authorization: the creator OR any promoted admin (group.admins) may kick.
  // (group.admins is populated by handleGroupAdmin; legacy groups have only a creator.)
  const admins = Array.isArray(group.admins) ? group.admins : [];
  const requesterIsCreator = group.creatorId === adminId;
  const requesterIsAdmin = requesterIsCreator || admins.includes(adminId);
  if (!requesterIsAdmin) {
    return json({ error: 'Admin permission required', code: 'FORBIDDEN' }, 403, request);
  }
  // Cannot kick creator
  if (kickId === group.creatorId) return json({ error: 'Cannot kick group creator', code: 'FORBIDDEN' }, 400, request);
  // Only the creator can kick a fellow admin — a regular admin cannot remove its peers
  // (prevents an admin-vs-admin removal war; mirrors how most messengers scope moderation).
  if (!requesterIsCreator && admins.includes(kickId)) {
    return json({ error: 'Only the creator can remove an admin', code: 'FORBIDDEN' }, 403, request);
  }
  // Kick target must actually be a member; bumping the epoch on a no-op is wasteful
  // and would cause unnecessary sender-key churn in remaining members.
  if (!(group.members || []).some(m => m.id === kickId)) {
    return json({ error: 'Member not found', code: 'NOT_MEMBER' }, 404, request);
  }

  group.members = group.members.filter(m => m.id !== kickId);
  if (group.admins) group.admins = group.admins.filter(id => id !== kickId);
  // Durable removal: record the kick in a bounded ban list. Without it, the kicked member can
  // simply rejoin via the still-valid invite token (handleGroupJoin re-adds them and, after the
  // remaining members redistribute sender keys, restores their access) — so kick alone causes
  // only a momentary disruption. The creator can lift a ban via group/admin action:'unban'.
  // Bounded to the 200 most-recent banned ids to cap KV growth.
  const banned = Array.isArray(group.banned) ? group.banned.filter(id => typeof id === 'string') : [];
  if (!banned.includes(kickId)) banned.push(kickId);
  group.banned = banned.slice(-200);
  // I3: post-compromise removal. Bump the epoch so remaining members generate and
  // redistribute fresh sender keys (kicked member can't decrypt the new epoch).
  // Coerce to integer first: a corrupted KV entry with epoch stored as a string
  // would make '5' + 1 = '51' (concatenation), which the epoch gate '===' never
  // matches against a numeric p.ep, permanently breaking the group.
  group.epoch = (group.epoch | 0) + 1;
  const kicked = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!kicked) return json({ error: 'Failed to save group state', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify (grpVerifyRepair header): a clobbered kick is the worst outcome
  // this pattern can hide — the member is still in the roster AND the epoch bump that
  // would have rotated them out of new traffic is lost too.
  await grpVerifyRepair(env, token,
    g => !g.members.some(m => m.id === kickId) && Array.isArray(g.banned) && g.banned.includes(kickId),
    g => {
      g.members = g.members.filter(m => m.id !== kickId);
      if (g.admins) g.admins = g.admins.filter(id => id !== kickId);
      const rb = Array.isArray(g.banned) ? g.banned.filter(id => typeof id === 'string') : [];
      if (!rb.includes(kickId)) rb.push(kickId);
      g.banned = rb.slice(-200);
      g.epoch = (g.epoch | 0) + 1;
    });

  return json({ ok: true, remaining: group.members.length, epoch: group.epoch }, 200, request);
}

// Multi-admin management — the missing half of a feature that was already half-built:
// the `group.admins` array was maintained on removal (kick/leave filter it) but nothing
// ever populated it and kick ignored it, leaving the creator a single point of failure.
// Creator-only promote/demote of an existing member to/from admin. No epoch bump:
// admin status is an authorization label, not key material, so it doesn't affect crypto.
async function handleGroupAdmin(body, env, request) {
  const { token, adminId, targetId, action } = body;
  if (!token || !adminId || !targetId || !action) return json({ error: 'token, adminId, targetId, action required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(adminId) || !validateUserId(targetId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  if (action !== 'promote' && action !== 'demote' && action !== 'unban') return json({ error: "action must be 'promote', 'demote' or 'unban'", code: 'INVALID_ACTION' }, 400, request);
  // Bind BOTH the sub-action and the target: otherwise the relay could turn a signed
  // "demote X" into "promote Y" (escalation) or "unban Z" (ban bypass).
  const aAuth = await checkGroupAuth(env, request, 'admin', token, adminId, body.ts, body.sig, `${action}:${targetId}`);
  if (aAuth) return aAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  // Only the creator manages admins — an admin cannot mint or remove other admins
  // (keeps the privilege graph a flat creator→admins tree, no escalation chains).
  if (group.creatorId !== adminId) return json({ error: 'Only the creator can manage admins', code: 'FORBIDDEN' }, 403, request);

  // Unban: lift a previous kick so the target may rejoin via the invite token. The target is
  // NOT a member (they were removed), so this is handled before the member-existence checks
  // below. Idempotent: unbanning a non-banned id is a no-op success.
  if (action === 'unban') {
    const banned = Array.isArray(group.banned) ? group.banned.filter(id => typeof id === 'string') : [];
    const bi = banned.indexOf(targetId);
    if (bi < 0) return json({ ok: true, banned, notBanned: true }, 200, request);
    banned.splice(bi, 1);
    group.banned = banned;
    const unbanSaved = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
    if (!unbanSaved) return json({ error: 'Failed to save unban', code: 'STORE_FAILED' }, 500, request);
    // Lost-write verify: a clobbered unban leaves the target banned while the creator
    // sees success — they re-allow nobody.
    await grpVerifyRepair(env, token,
      g => !(Array.isArray(g.banned) && g.banned.includes(targetId)),
      g => { g.banned = (Array.isArray(g.banned) ? g.banned : []).filter(id => id !== targetId); });
    return json({ ok: true, banned }, 200, request);
  }

  // The creator's authority is implicit and immutable; it is never stored in `admins`.
  if (targetId === group.creatorId) return json({ error: 'Creator is always an admin', code: 'INVALID_TARGET' }, 400, request);
  if (!group.members.some(m => m.id === targetId)) return json({ error: 'Member not found', code: 'NOT_MEMBER' }, 404, request);

  const admins = Array.isArray(group.admins) ? group.admins.filter(id => typeof id === 'string') : [];
  const isAdmin = admins.includes(targetId);
  if (action === 'promote') {
    if (isAdmin) return json({ ok: true, admins, alreadyAdmin: true }, 200, request);
    admins.push(targetId);
  } else { // demote
    if (!isAdmin) return json({ ok: true, admins, notAdmin: true }, 200, request);
    const i = admins.indexOf(targetId);
    admins.splice(i, 1);
  }
  group.admins = admins;
  const adminSaved = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!adminSaved) return json({ error: 'Failed to save admin changes', code: 'STORE_FAILED' }, 500, request);
  // Lost-write verify (grpVerifyRepair header): a clobbered promote silently leaves
  // the target without moderation rights the creator believes they have; a clobbered
  // demote leaves them with rights they should have lost.
  await grpVerifyRepair(env, token,
    g => { const ga = Array.isArray(g.admins) ? g.admins : []; return action === 'promote' ? ga.includes(targetId) : !ga.includes(targetId); },
    g => {
      const ga = Array.isArray(g.admins) ? g.admins.filter(id => typeof id === 'string') : [];
      const i = ga.indexOf(targetId);
      // Veto promote when a concurrent kick/leave removed the target — granting
      // admin to a non-member would re-arm someone the group just expelled.
      if (action === 'promote') { if (i < 0 && g.members.some(m => m.id === targetId)) ga.push(targetId); } else if (i >= 0) ga.splice(i, 1);
      g.admins = ga;
    });
  return json({ ok: true, admins }, 200, request);
}

// Ownership transfer — the companion to multi-admin. `creatorId` was immutable, so if
// the creator deleted their account (or went dark) the creator-only operations
// (delete / admin management) became permanently impossible. The current creator hands
// ownership to an existing member; the outgoing creator is retained as an admin so they
// keep moderation rights. No epoch bump — ownership is an authorization label, not key
// material, and every member's sender key is unchanged.
async function handleGroupTransfer(body, env, request) {
  const { token, adminId, newCreatorId } = body;
  if (!token || !adminId || !newCreatorId) return json({ error: 'token, adminId, newCreatorId required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(adminId) || !validateUserId(newCreatorId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const tAuth = await checkGroupAuth(env, request, 'transfer', token, adminId, body.ts, body.sig, newCreatorId);
  if (tAuth) return tAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  // Only the current creator can transfer ownership.
  if (group.creatorId !== adminId) return json({ error: 'Only the creator can transfer ownership', code: 'FORBIDDEN' }, 403, request);
  if (newCreatorId === group.creatorId) return json({ error: 'Already the creator', code: 'NO_OP' }, 400, request);
  const newCreator = group.members.find(m => m.id === newCreatorId);
  if (!newCreator) return json({ error: 'Member not found', code: 'NOT_MEMBER' }, 404, request);

  const oldCreatorId = group.creatorId;
  // Reflect the new creator's identity in the creator* fields so handleGroupInfo and the
  // 1:1 sender-key distribution path resolve the right pub/name.
  group.creatorId = newCreatorId;
  group.creatorPub = typeof newCreator.pub === 'string' ? newCreator.pub : group.creatorPub;
  group.creatorName = (typeof newCreator.name === 'string' && newCreator.name) ? newCreator.name.slice(0, 30) : 'Creator';

  // Rebuild admins: the incoming creator's authority is now implicit (drop them from the
  // list), and the outgoing creator is retained as an admin so they keep moderation rights.
  const admins = Array.isArray(group.admins) ? group.admins.filter(id => typeof id === 'string' && id !== newCreatorId) : [];
  if (!admins.includes(oldCreatorId)) admins.push(oldCreatorId);
  group.admins = admins;

  const transferred = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!transferred) return json({ error: 'Failed to save ownership transfer', code: 'STORE_FAILED' }, 500, request);
  // Lost-write verify (grpVerifyRepair header): a clobbered transfer leaves the OLD
  // creator in charge while the relay told them they handed off — and the intended
  // owner can't manage admins. Repair vetoes if the target was concurrently removed:
  // crowning a departed member would orphan the group. Report that truthfully.
  const afterTransfer = await grpVerifyRepair(env, token,
    g => g.creatorId === newCreatorId,
    g => {
      if (!g.members.some(m => m.id === newCreatorId)) return;
      g.creatorId = newCreatorId;
      if (typeof newCreator.pub === 'string') g.creatorPub = newCreator.pub;
      g.creatorName = (typeof newCreator.name === 'string' && newCreator.name) ? newCreator.name.slice(0, 30) : 'Creator';
      const ga = Array.isArray(g.admins) ? g.admins.filter(id => typeof id === 'string' && id !== newCreatorId) : [];
      if (!ga.includes(oldCreatorId)) ga.push(oldCreatorId);
      g.admins = ga;
    });
  if (afterTransfer === null) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  if (afterTransfer.creatorId !== newCreatorId)
    return json({ error: 'Member not found', code: 'NOT_MEMBER' }, 404, request);
  return json({ ok: true, creatorId: newCreatorId, admins }, 200, request);
}

// Group rename — completes the lifecycle CRUD. The name was frozen at create() with
// no way to edit it; create/join/info/kick/admin/transfer/leave/delete all existed but
// "update metadata" was missing. Creator OR any admin may rename. No epoch bump — the
// name is plaintext relay metadata (already visible in info responses and push titles),
// not key material. Sanitized identically to create() so a relay-side push title can't
// be inflated past the RFC 8030 limit.
async function handleGroupRename(body, env, request) {
  const { token, adminId, name: rawName } = body;
  if (!token || !adminId) return json({ error: 'token, adminId required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(adminId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const name = sanitizeString(rawName, 50);
  if (!name) return json({ error: 'name required (1-50 chars)', code: 'INVALID_NAME' }, 400, request);
  // Bind the (sanitized) new name so the relay can't swap it for another value. The
  // signing client must sign the post-sanitization name to match.
  const rAuth = await checkGroupAuth(env, request, 'rename', token, adminId, body.ts, body.sig, name);
  if (rAuth) return rAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  // Authorization: the creator OR any promoted admin may rename (same set as kick).
  const admins = Array.isArray(group.admins) ? group.admins : [];
  if (group.creatorId !== adminId && !admins.includes(adminId)) {
    return json({ error: 'Admin permission required', code: 'FORBIDDEN' }, 403, request);
  }

  group.name = name.slice(0, 50);
  const renamed = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!renamed) return json({ error: 'Failed to save group name', code: 'STORE_FAILED' }, 500, request);
  // Lost-write verify (grpVerifyRepair header): a clobbered rename leaves the old
  // name on record while the admin saw success.
  await grpVerifyRepair(env, token,
    g => g.name === group.name,
    g => { g.name = group.name; });
  return json({ ok: true, name: group.name }, 200, request);
}

// Announce-only (host-only posting) — the server half of a flag that used to
// exist only on one device: the client's /admin announce command set
// `announceOnly` on the admin's own local record, so no other member's client
// ever learned of it, nothing synced it, and nothing enforced it — any member
// could keep posting from their own client and every receiver accepted it.
// The relay record is now the source of truth: the creator OR any promoted
// admin toggles the mode here (the same authorization set as kick/rename),
// group/info and group/join surface it so every client syncs the flag into
// its local record, and handleMsgSend refuses non-admin group posts on the
// path where the relay can see the group id. Sealed v2 envelopes are opaque
// to the relay by design, so on that path the synced client gates (send-side
// refusal + receive-side drop) are the enforcement — the same tiering the
// group author signatures use. No epoch bump: the posting mode is an
// authorization label, not key material.
async function handleGroupPosting(body, env, request) {
  const { token, adminId } = body;
  if (!token || !adminId || typeof body.announceOnly !== 'boolean') return json({ error: 'token, adminId, announceOnly (boolean) required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(adminId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const announceOnly = body.announceOnly;
  // Bind the target mode so a signed "off" cannot be flipped into an "on"
  // (locking every member out) or the reverse by the relay in transit.
  const pAuth = await checkGroupAuth(env, request, 'posting', token, adminId, body.ts, body.sig, announceOnly ? 'on' : 'off');
  if (pAuth) return pAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  // Authorization: the creator OR any promoted admin (same set as kick/rename).
  const admins = Array.isArray(group.admins) ? group.admins : [];
  if (group.creatorId !== adminId && !admins.includes(adminId)) {
    return json({ error: 'Admin permission required', code: 'FORBIDDEN' }, 403, request);
  }
  if ((group.announceOnly === true) === announceOnly) return json({ ok: true, announceOnly }, 200, request);

  group.announceOnly = announceOnly;
  const saved = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!saved) return json({ error: 'Failed to save posting mode', code: 'STORE_FAILED' }, 500, request);
  // Lost-write verify (grpVerifyRepair header): a clobbered toggle leaves the
  // old mode on record while the admin saw success — members keep posting
  // into a group everyone believes is announce-only, or stay locked out of
  // one that was just reopened.
  await grpVerifyRepair(env, token,
    g => (g.announceOnly === true) === announceOnly,
    g => { g.announceOnly = announceOnly; });
  return json({ ok: true, announceOnly }, 200, request);
}

// Member SELF-removal — the voluntary counterpart to kick. Without this a member
// who leaves a group client-side stays in the server registry (id + pub + name
// readable by anyone holding the invite token) for the full 30-day TTL. Bumps the
// epoch like kick so remaining members rotate sender keys: a departed member must
// not keep decrypting new traffic (I3 PCS applies to voluntary leave too).
async function handleGroupLeave(body, env, request) {
  const { token, memberId } = body;
  if (!token || !memberId) return json({ error: 'token, memberId required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(memberId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const lAuth = await checkGroupAuth(env, request, 'leave', token, memberId, body.ts, body.sig);
  if (lAuth) return lAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group || !Array.isArray(group.members)) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);

  // The creator cannot leave their own group — a creator-less group would have
  // nobody able to kick or delete. They delete the group instead (group/delete).
  if (memberId === group.creatorId) return json({ error: 'Creator cannot leave; delete the group instead', code: 'CREATOR_CANNOT_LEAVE' }, 400, request);
  if (!group.members.some(m => m.id === memberId)) return json({ error: 'Member not found', code: 'NOT_MEMBER' }, 404, request);

  group.members = group.members.filter(m => m.id !== memberId);
  if (group.admins) group.admins = group.admins.filter(id => id !== memberId);
  // Same PCS epoch bump + integer coercion as handleGroupKick (see comment there).
  group.epoch = (group.epoch | 0) + 1;
  const left = await kvPut(env, `grp:${token}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
  if (!left) return json({ error: 'Failed to save group state', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify (grpVerifyRepair header): same defect as kick — a clobbered
  // leave keeps the departed member in the roster AND loses the epoch bump, so
  // they retain their seat and keep decrypting current traffic while believing
  // they left.
  await grpVerifyRepair(env, token,
    g => !g.members.some(m => m.id === memberId),
    g => {
      g.members = g.members.filter(m => m.id !== memberId);
      if (g.admins) g.admins = g.admins.filter(id => id !== memberId);
      g.epoch = (g.epoch | 0) + 1;
    });

  return json({ ok: true, remaining: group.members.length, epoch: group.epoch }, 200, request);
}

// Creator-only group deletion — the lifecycle terminator. create/join/info/kick/
// leave all existed but delete was missing, so an abandoned group lingered in KV
// for the full 30-day TTL with every member's id/pub/name readable by anyone
// holding the invite token.
async function handleGroupDelete(body, env, request) {
  const { token, adminId } = body;
  if (!token || !adminId) return json({ error: 'token, adminId required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof token !== 'string' || token.length > 128 || !/^[a-z0-9]+$/.test(token)) return json({ error: 'invalid token', code: 'INVALID_TOKEN' }, 400, request);
  if (!validateUserId(adminId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const dAuth = await checkGroupAuth(env, request, 'delete', token, adminId, body.ts, body.sig);
  if (dAuth) return dAuth;

  const data = await kvGet(env, `grp:${token}`);
  if (!data) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  const group = safeJsonParse(data);
  if (!group) return json({ error: 'Group not found', code: 'NOT_FOUND' }, 404, request);
  if (group.creatorId !== adminId) return json({ error: 'Admin permission required', code: 'FORBIDDEN' }, 403, request);

  const groupDeleted = await kvDel(env, `grp:${token}`);
  if (!groupDeleted) return json({ error: 'Failed to delete group', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true }, 200, request);
}

// ============================================================
// ============================================================
// WEB PUSH — RFC 8291 encrypted push + VAPID JWT signing (C12)
//
// Requires VAPID keys (generate: npx web-push generate-vapid-keys):
//   VAPID_PUBLIC_KEY  — uncompressed P-256 base64url (65 bytes), shared with client
//   VAPID_PRIVATE_KEY — raw P-256 scalar base64url (32 bytes), server-only
//
// push service only sees aes128gcm ciphertext; payload never exposed.
// ============================================================

// base64url ↔ bytes (VAPID keys and RFC 8291 subscription keys are base64url)
function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(
    s.length + (4 - s.length % 4) % 4, '='
  );
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}
function bytesToB64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function concatBytes(...arrs) {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

// RFC 8291 + RFC 8188: encrypt `plaintext` for a browser push subscription.
// Returns a Uint8Array in aes128gcm content-encoding format, or null if the
// subscription is missing keys (silently skipped by the caller).
async function encryptPushPayload(subtle, subscription, plaintext) {
  const { p256dh, auth } = (subscription.keys || {});
  if (!p256dh || !auth) return null;

  const clientPubRaw = b64urlToBytes(p256dh); // 65-byte uncompressed P-256 point
  const authSecret   = b64urlToBytes(auth);   // 16-byte auth secret

  // Ephemeral server key pair
  const serverKP     = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const serverPubRaw = new Uint8Array(await subtle.exportKey('raw', serverKP.publicKey));

  // ECDH shared secret
  const clientPub  = await subtle.importKey('raw', clientPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: clientPub }, serverKP.privateKey, 256);

  // RFC 8291 §3.3: IKM = HKDF(salt=auth, IKM=ECDH, info="WebPush: info\0"+ua_pub+as_pub, 32)
  const keyinfo = concatBytes(
    new TextEncoder().encode('WebPush: info\x00'),
    clientPubRaw, serverPubRaw
  );
  const ikmKey  = await subtle.importKey('raw', new Uint8Array(sharedBits), 'HKDF', false, ['deriveBits']);
  const ikmBits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyinfo },
    ikmKey, 256
  );

  // RFC 8188 §2: random salt → CEK (128-bit) + nonce (96-bit)
  const salt2   = crypto.getRandomValues(new Uint8Array(16));
  const ikm2Key = await subtle.importKey('raw', new Uint8Array(ikmBits), 'HKDF', false, ['deriveBits']);
  // RFC 8188 §2.2 defines CEK = HMAC(PRK, "Content-Encoding: aes128gcm" || 0x00 || 0x01)[0..15].
  // That trailing 0x01 is HKDF-Expand's block counter (RFC 5869 §2.3), which WebCrypto appends
  // ITSELF — so `info` must stop at the 0x00. Passing the counter explicitly made WebCrypto add a
  // second one, yielding the wrong CEK/nonce and payloads no browser could decrypt (the round-trip
  // test hid it by hard-coding the same two strings). Matches the WebPush-info step above, which
  // already, correctly, omits the counter.
  const cekBits   = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt2,
      info: new TextEncoder().encode('Content-Encoding: aes128gcm\x00') },
    ikm2Key, 128
  );
  const nonceBits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt2,
      info: new TextEncoder().encode('Content-Encoding: nonce\x00') },
    ikm2Key, 96
  );

  // Encrypt: plaintext + 0x02 delimiter (last-record marker per RFC 8188)
  const ptBytes = new TextEncoder().encode(typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext));
  const padded  = concatBytes(ptBytes, new Uint8Array([0x02]));
  const aesKey  = await subtle.importKey('raw', new Uint8Array(cekBits), 'AES-GCM', false, ['encrypt']);
  const ct      = new Uint8Array(await subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(nonceBits) }, aesKey, padded
  ));

  // RFC 8188 header: salt(16) + rs(4,BE) + idlen(1) + server_pub(65) + ciphertext
  // rs = full encrypted record size = plaintext + delimiter(1) + GCM tag(16)
  const rs      = ptBytes.length + 17;
  const rsField = new Uint8Array(4);
  new DataView(rsField.buffer).setUint32(0, rs, false);
  return concatBytes(salt2, rsField, new Uint8Array([65]), serverPubRaw, ct);
}

// Build a VAPID JWT for the push Authorization header.
// Returns the JWT token string (without "vapid " prefix).
async function buildVapidJwt(subtle, vapidPrivB64url, vapidPubB64url, endpoint) {
  const privBytes = b64urlToBytes(vapidPrivB64url); // 32 bytes
  const pubBytes  = b64urlToBytes(vapidPubB64url);  // 65 bytes: 0x04 + x(32) + y(32)
  const jwk = {
    kty: 'EC', crv: 'P-256',
    d: bytesToB64url(privBytes),
    x: bytesToB64url(pubBytes.slice(1, 33)),
    y: bytesToB64url(pubBytes.slice(33, 65)),
  };
  const signingKey = await subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const origin  = new URL(endpoint).origin;
  const header  = bytesToB64url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 43200, // 12-hour token
    sub: 'mailto:vapid@breeze.chat',
  })));
  const sigInput = new TextEncoder().encode(`${header}.${payload}`);
  const sigBytes = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, sigInput));
  return `${header}.${payload}.${bytesToB64url(sigBytes)}`;
}

const pushId = endpoint => sha256Short(endpoint);
const pushManageText = b => 'BreezePushManage/v1:' + JSON.stringify([b.accountId, b.reader, b.action, b.target || '', b.id || '', b.ts, b.nonce]);
const pushAssociationText = (b, sub, userId, ts) => 'BreezePushAssociation/v1:' + JSON.stringify([userId, ts, sub.endpoint, sub.keys?.p256dh || '', sub.keys?.auth || '', b.sig, b.deviceSig]);
async function pushMeta(env, userId, endpoint) {
  return pushMetaById(env, userId, await pushId(endpoint));
}
async function pushMetaById(env, userId, id) {
  const [raw, association] = await Promise.all([kvGet(env, `push-meta:${userId}:${id}`, true), kvGet(env, `push-association:${userId}:${id}`, true)]);
  const meta = safeJsonParse(raw), binding = safeJsonParse(association);
  if (raw && (!meta || !Number.isSafeInteger(meta.createdAt) || !Number.isSafeInteger(meta.lastSeenAt))) throw new Error('Invalid push metadata');
  if (association && (!binding || typeof binding.root !== 'string' || typeof binding.pub !== 'string')) throw new Error('Invalid push association');
  return meta || binding ? { ...meta, ...(binding ? { binding } : {}) } : null;
}
async function validPushBinding(b, userId, env) {
  if (b?.v !== 1 || typeof b.root !== 'string' || b.root.length !== 44 || typeof b.pub !== 'string' || b.pub.length !== 44 || b.pub.slice(0, 12) !== userId || b.pub === b.root || !/^[a-f0-9]{32}$/.test(b.nonce || '') || !Number.isSafeInteger(b.issuedAt) || b.issuedAt <= 0 || b.issuedAt > Date.now() + TIMEOUT_MS.REQ_TS) return false;
  const root = await readPrekeyOwner(env, b.root.slice(0, 12)), device = await readPrekeyOwner(env, userId);
  if (root?.identityKey !== b.root || root.edIdentityKey !== b.rootEd || device?.identityKey !== b.pub || device.edIdentityKey !== b.ed) return false;
  const certificate = 'BreezeDeviceBinding/v1:' + JSON.stringify([b.root, b.rootEd, b.pub, b.ed, b.nonce, b.issuedAt]);
  const consent = 'BreezeDeviceConsent/v1:' + JSON.stringify([b.root, b.rootEd, b.pub, b.ed, b.nonce, b.issuedAt, b.sig]);
  return await verifyEd25519(root.edIdentityKey, utf8ToB64(certificate), b.sig) && await verifyEd25519(device.edIdentityKey, utf8ToB64(consent), b.deviceSig);
}
async function pushRegistry(env, accountId, owner) {
  const reg = safeJsonParse(await kvGet(env, `devices:${accountId}`, true));
  if (!reg) return null;
  if (reg.root !== owner.identityKey || !Array.isArray(reg.devices) || reg.devices.length > 10 || !await verifyEd25519(owner.edIdentityKey, utf8ToB64(`breeze-device-set:${accountId}:${reg.ts}:${await sha256Short(JSON.stringify(reg.devices.map(d => d.pub)))}`), reg.sig)) throw new Error('Invalid push registry');
  return reg;
}
async function pushBindingKey(b) {
  return `push-device-revoked:${b.root.slice(0, 12)}:${b.pub.slice(0, 12)}`;
}
async function pushBlocked(env, userId, sub, meta) {
  if (await kvGet(env, `push-revoked:${userId}:${await pushId(sub.endpoint)}`, true)) return true;
  const b = meta?.binding;
  if (!b) return false;
  if (await kvGet(env, await pushBindingKey(b), true)) return true;
  const owner = await readPrekeyOwner(env, b.root.slice(0, 12));
  const reg = owner && await pushRegistry(env, b.root.slice(0, 12), owner);
  return !reg?.devices.some(d => d.pub === b.pub && d.binding?.sig === b.sig);
}
async function tombstonePushDevice(env, accountId, target) {
  if (!validateUserId(target)) return;
  if (!await kvPut(env, `push-device-revoked:${accountId}:${target}`, '1')) throw new Error('Device push revocation not saved');
  const subs = safeJsonParse(await kvGet(env, `push:${target}`, true), []);
  for (const sub of Array.isArray(subs) ? subs.slice(0, 5) : []) {
    const meta = await pushMeta(env, target, sub.endpoint), b = meta?.binding;
    if (b?.root.slice(0, 12) !== accountId || !await validPushBinding(b, target, env)) continue;
    if (!await kvPut(env, await pushBindingKey(b), '1') || !await kvPut(env, `push-revoked:${target}:${await pushId(sub.endpoint)}`, '1')) throw new Error('Push revocation not saved');
  }
}
async function handlePushManage(body, env, request) {
  try {
    const { accountId, reader, action, target, id, ts, nonce, sig } = body;
    if (!validateUserId(accountId) || !validateUserId(reader) || !['list', 'revoke', 'revoke-device'].includes(action) || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS || !/^[a-f0-9]{32}$/.test(nonce || '') || typeof sig !== 'string' || sig.length > 500 || action !== 'list' && (!validateUserId(target) || action === 'revoke' && !/^[a-f0-9]{32}$/.test(id || ''))) return json({ error: 'Invalid push management request' }, 400, request);
    const owner = await readPrekeyOwner(env, accountId), signer = reader === accountId ? owner : await readPrekeyOwner(env, reader);
    if (!owner || !signer || !await verifyEd25519(signer.edIdentityKey, utf8ToB64(pushManageText(body)), sig)) return json({ error: 'Invalid signature' }, 403, request);
    const reg = await pushRegistry(env, accountId, owner);
    if (reader !== accountId && (action !== 'list' || !await validPushBinding(body.binding, reader, env) || body.binding.root !== owner.identityKey || await kvGet(env, await pushBindingKey(body.binding), true) || !reg?.devices.some(d => d.pub === signer.identityKey && d.binding?.sig === body.binding.sig))) return json({ error: 'Not an authorized account device' }, 403, request);
    if (action === 'list') {
      const subscriptions = [];
      for (const userId of new Set([accountId, ...(reg?.devices || []).map(d => d.pub.slice(0, 12))])) {
        const subs = safeJsonParse(await kvGet(env, `push:${userId}`, true), []);
        for (const sub of Array.isArray(subs) ? subs.slice(0, 5) : []) {
          const meta = await pushMeta(env, userId, sub.endpoint);
          if (userId !== accountId && (meta?.binding?.root !== owner.identityKey || !await validPushBinding(meta.binding, userId, env))) continue;
          const sid = await pushId(sub.endpoint);
          subscriptions.push({ id: sid, target: userId, label: sid.slice(0, 8), createdAt: meta?.createdAt || null, lastSeenAt: meta?.lastSeenAt || null, revoked: await pushBlocked(env, userId, sub, meta) });
        }
      }
      return json({ subscriptions }, 200, request);
    }
    const nonceKey = `push-nonce:${accountId}:${sanitizeString(nonce, 32)}`;
    if (await kvGet(env, nonceKey, true)) return json({ error: 'Request already used' }, 409, request);
    if (action === 'revoke-device') {
      if (target === accountId) return json({ error: 'Use subscription revocation for the root' }, 400, request);
      await tombstonePushDevice(env, accountId, target);
    } else {
      const meta = await pushMetaById(env, target, id);
      if (target !== accountId && (meta?.binding?.root !== owner.identityKey || !await validPushBinding(meta.binding, target, env))) return json({ error: 'No device consent' }, 403, request);
      if (!await kvPut(env, `push-revoked:${sanitizeString(target, 64)}:${sanitizeString(id, 32)}`, '1')) throw new Error('Push revocation not saved');
    }
    if (!await kvPut(env, nonceKey, '1', { expirationTtl: TTL.MIN * 10 })) throw new Error('Push nonce not saved');
    return json({ ok: true }, 200, request);
  } catch (e) { console.error('[push-manage]', e?.message ?? e); return json({ error: 'Push management unavailable' }, 503, request); }
}

async function handlePushSubscribe(body, env, request) {
  const { userId, subscription } = body;
  if (!userId || typeof subscription?.endpoint !== 'string' || !subscription.endpoint || subscription.endpoint.length > 512) return json({ error: 'userId and subscription required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  // Optional Ed25519 ownership auth. Without it, anyone who knows a userId can register THEIR
  // OWN device under push:${userId} and then receive the victim's notifications: the Web Push
  // payload is encrypted to the SUBSCRIBER-supplied p256dh/auth, so the attacker can decrypt the
  // metadata (sender display name, message type, contactId, timing). They could also evict the
  // victim's real devices via the 5-device cap (denial of notification). Verified-when-present;
  // required when PUSH_REQUIRE_AUTH=true. Same pattern as portal/group/backup/alias auth.
  {
    const { ts, sig } = body;
    const hasSig = ts !== undefined || sig !== undefined;
    if (hasSig) {
      if (ts === undefined || sig === undefined)
        return json({ error: 'ts and sig must both be provided', code: 'PARTIAL_AUTH' }, 400, request);
      if (typeof sig !== 'string' || sig.length > 500)
        return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
      if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
        return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
      const pkRaw = await kvGet(env, `prekey:${userId}`);
      const bundle = pkRaw ? safeJsonParse(pkRaw) : null;
      if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
        return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
      // Bind the SUBSCRIPTION (endpoint + keys), not just userId+ts: otherwise a captured
      // push-subscribe signature could be replayed with the attacker's own endpoint/p256dh
      // swapped in — exactly the "register their own device" attack this auth exists to stop.
      // The client signs the same raw fields it sends (pre-sanitization).
      const subBind = `${subscription.endpoint || ''}:${subscription.keys?.p256dh || ''}:${subscription.keys?.auth || ''}`;
      const ok = await verifyEd25519(bundle.edIdentityKey, utf8ToB64(`breeze-push-subscribe:${userId}:${ts}:${subBind}`), sig);
      if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
    } else if (env.PUSH_REQUIRE_AUTH === 'true') {
      return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
    }
  }
  // v3.6: Validate push endpoint URL (SSRF prevention)
  try {
    const epUrl = new URL(subscription.endpoint);
    if (epUrl.protocol !== 'https:') return json({ error: 'Push endpoint must be HTTPS', code: 'INVALID_ENDPOINT' }, 400, request);
    // Only allow known push service domains
    const trusted = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'wns.windows.com', 'push.apple.com',
      'web.push.apple.com', 'push.services.mozilla.com', 'android.googleapis.com'];
    if (!trusted.some(d => epUrl.hostname === d || epUrl.hostname.endsWith('.' + d))) {
      return json({ error: 'Untrusted push endpoint', code: 'UNTRUSTED_ENDPOINT' }, 400, request);
    }
  } catch { return json({ error: 'Invalid push endpoint URL', code: 'INVALID_ENDPOINT' }, 400, request); }
  // Sanitize: only store the three fields needed for push delivery.
  // Storing the full client object would allow oversized extra fields to inflate KV.
  const safeSub = {
    endpoint: subscription.endpoint.slice(0, 512),
    keys: {
      p256dh: typeof subscription.keys?.p256dh === 'string' ? subscription.keys.p256dh.slice(0, 100) : '',
      auth:   typeof subscription.keys?.auth   === 'string' ? subscription.keys.auth.slice(0, 50)   : '',
    },
  };
  if (typeof subscription.expirationTime === 'number' && Number.isFinite(subscription.expirationTime)) safeSub.expirationTime = subscription.expirationTime;
  try {
    const id = await pushId(safeSub.endpoint), meta = await pushMeta(env, userId, safeSub.endpoint);
    let binding = meta?.binding;
    if (body.binding) {
      const b = body.binding;
      if (!await validPushBinding(b, userId, env) || typeof body.associationSig !== 'string' || !await verifyEd25519(b.ed, utf8ToB64(pushAssociationText(b, subscription, userId, body.ts)), body.associationSig)) return json({ error: 'Invalid device association' }, 403, request);
      binding = Object.fromEntries(['v', 'root', 'rootEd', 'pub', 'ed', 'nonce', 'issuedAt', 'sig', 'deviceSig'].map(k => [k, typeof b[k] === 'string' ? sanitizeString(b[k], 200) : b[k]]));
    }
    if (await pushBlocked(env, userId, safeSub, { binding })) return json({ error: 'Subscription revoked', code: 'PUSH_REVOKED' }, 403, request);
    if (body.binding && !await kvPut(env, `push-association:${userId}:${id}`, JSON.stringify(binding))) throw new Error('Push association not saved');
    if (!await kvPut(env, `push-meta:${userId}:${id}`, JSON.stringify({ createdAt: meta?.createdAt || Date.now(), lastSeenAt: Date.now() }))) throw new Error('Push metadata not saved');
  } catch (e) { console.error('[push-subscribe]', e?.message ?? e); return json({ error: 'Push registration unavailable' }, 503, request); }
  // Store subscription (user can have multiple devices)
  const key = `push:${userId}`;
  const existing = await kvGet(env, key);
  let subs = existing ? (safeJsonParse(existing, []) || []) : [];
  if (!Array.isArray(subs)) subs = [];
  // Deduplicate by endpoint
  subs = subs.filter(s => s.endpoint !== safeSub.endpoint);
  subs.push(safeSub);
  // Keep last 5 devices
  if (subs.length > 5) subs = subs.slice(-5);
  const stored = await kvPut(env, key, JSON.stringify(subs), { expirationTtl: TTL.MONTH });
  if (!stored) return json({ error: 'Failed to store subscription', code: 'STORE_FAILED' }, 500, request);

  // Lost-write verify (same class): a user's two devices subscribing in the same
  // instant clobber each other — the loser got ok but their endpoint was erased,
  // so one device silently stops receiving pushes. Re-merge our sub if absent.
  const verifyRaw = await kvGet(env, key);
  const seen = verifyRaw ? safeJsonParse(verifyRaw, []) : [];
  if (Array.isArray(seen) && !seen.some(s => s && s.endpoint === safeSub.endpoint)) {
    seen.push(safeSub);
    await kvPut(env, key, JSON.stringify(seen.slice(-5)), { expirationTtl: TTL.MONTH });
  }
  return json({ ok: true, devices: subs.length }, 200, request);
}

async function handlePushUnsubscribe(body, env, request) {
  const { userId, endpoint } = body;
  if (!userId || !endpoint) return json({ error: 'userId and endpoint required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  if (typeof endpoint !== 'string' || endpoint.length > 512) return json({ error: 'invalid endpoint', code: 'INVALID_FIELD' }, 400, request);
  // Optional Ed25519 ownership auth — mirrors handlePushSubscribe. Without it any caller who
  // knows a userId + endpoint can silently delete that user's push subscription (denial of
  // notification). Verified-when-present; required when PUSH_REQUIRE_AUTH=true.
  {
    const { ts, sig } = body;
    const hasSig = ts !== undefined || sig !== undefined;
    if (hasSig) {
      if (ts === undefined || sig === undefined)
        return json({ error: 'ts and sig must both be provided', code: 'PARTIAL_AUTH' }, 400, request);
      if (typeof sig !== 'string' || sig.length > 500)
        return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
      if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
        return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
      const pkRaw = await kvGet(env, `prekey:${userId}`);
      const bundle = pkRaw ? safeJsonParse(pkRaw) : null;
      if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
        return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
      // Bind the specific endpoint being removed so a subscribe signature cannot be replayed here.
      const ok = await verifyEd25519(bundle.edIdentityKey, utf8ToB64(`breeze-push-unsubscribe:${userId}:${ts}:${endpoint}`), sig);
      if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
    } else if (env.PUSH_REQUIRE_AUTH === 'true') {
      return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
    }
  }
  const key = `push:${userId}`;
  const data = await kvGet(env, key);
  if (!data) return json({ ok: true, removed: 0 }, 200, request);
  const subs = safeJsonParse(data, []);
  if (!Array.isArray(subs)) return json({ ok: true, removed: 0 }, 200, request);
  const filtered = subs.filter(s => s.endpoint !== endpoint);
  const removed = subs.length - filtered.length;
  if (removed > 0) {
    if (filtered.length === 0) await kvDel(env, key);
    else await kvPut(env, key, JSON.stringify(filtered), { expirationTtl: TTL.MONTH });
    // Lost-write verify (same class): two concurrent unsubs clobber each other and
    // one removed endpoint silently resurrects — the user keeps getting pushes on a
    // device they believe is detached. If our endpoint is back, re-filter once.
    const verifyRaw = await kvGet(env, key);
    const seen = verifyRaw ? safeJsonParse(verifyRaw, []) : [];
    if (Array.isArray(seen) && seen.some(s => s && s.endpoint === endpoint)) {
      const refiltered = seen.filter(s => s && s.endpoint !== endpoint);
      if (refiltered.length === 0) await kvDel(env, key);
      else await kvPut(env, key, JSON.stringify(refiltered), { expirationTtl: TTL.MONTH });
    }
  }
  return json({ ok: true, removed }, 200, request);
}

async function sendPushToUser(userId, payload, env) {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) return;
  const key = `push:${userId}`;
  const data = await kvGet(env, key);
  if (!data) return;
  const subs = safeJsonParse(data, []);
  if (!Array.isArray(subs)) return;
  const plaintextStr = JSON.stringify(payload);
  // Collect stale endpoints and prune them in ONE write after the loop. Removing inside
  // the loop with `subs.filter(...)` recomputed each time from the ORIGINAL `subs` clobbers
  // earlier removals: with two stale subs [A,B], the A-removal writes [B], then the
  // B-removal writes subs−B = [A] (A resurrected). Net effect was "remove only the last
  // failed sub per cycle" despite the plural intent. A cumulative post-loop prune fixes
  // that and costs one KV write instead of N.
  const stale = new Set();
  for (const sub of subs) {
    try {
      const meta = await pushMeta(env, userId, sub.endpoint);
      if (await pushBlocked(env, userId, sub, meta)) continue;
      const [encrypted, jwt] = await Promise.all([
        encryptPushPayload(crypto.subtle, sub, meta?.binding ? JSON.stringify({ title: 'Breeze', body: 'New message', tag: 'breeze' }) : plaintextStr),
        buildVapidJwt(crypto.subtle, env.VAPID_PRIVATE_KEY, env.VAPID_PUBLIC_KEY, sub.endpoint),
      ]);
      if (!encrypted) continue; // subscription missing keys
      const resp = await fetchWithTimeout(sub.endpoint, {
        method: 'POST',
        redirect: 'manual', // never follow redirects — prevents SSRF relay via compromised push services
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          'Authorization': `vapid t=${jwt},k=${env.VAPID_PUBLIC_KEY}`,
          'TTL': String(TTL.DAY),
        },
        body: encrypted,
      }, TIMEOUT_MS.PUSH);
      // 410 Gone (and 404 Not Found) mean the subscription is dead — mark for removal.
      if (resp.status === 410 || resp.status === 404) stale.add(sub.endpoint);
    } catch(e) { console.error('[push]', e?.message ?? e); }
  }
  if (stale.size > 0) {
    const remaining = subs.filter(s => !stale.has(s.endpoint));
    if (remaining.length === 0) await kvDel(env, key);
    else await kvPut(env, key, JSON.stringify(remaining), { expirationTtl: TTL.MONTH });
  }
}

// ============================================================
// TURN — NAT traversal credentials (cost-optimized)
//
// Priority chain (cheapest first):
// A: Cloudflare Calls TURN (TURN_KEY_ID + TURN_KEY_API_TOKEN) — $0.05/GB
// B: Custom HMAC TURN (TURN_URL + TURN_SECRET) — self-hosted
// C: Static TURN (TURN_URL + TURN_USERNAME + TURN_CREDENTIAL) — any provider
// D: Free Open Relay (metered.ca) — 20GB/month, no config needed
//
// $0/month deployment: skip A/B/C → auto-falls to D (free)
// STUN: always free (Cloudflare + Google)
// ============================================================

// Effective TURN provider for this relay's configuration, in handleTurn's
// priority order. Configuration only (no Cloudflare API call), so the
// health endpoint can tell the operator which mode their env actually
// selects — before this, health reported only `!!env.TURN_URL`, which is
// false for the recommended Cloudflare Calls setup, so an operator could
// not verify their TURN configuration took effect at all. 'openrelay'
// means NO operator TURN is configured and callers fall back to the
// metered.ca public free tier; 'none' is that fallback disabled by the
// operator (TURN_OPENRELAY_FALLBACK=false) — STUN only.
function turnProviderMode(env) {
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) return 'cloudflare';
  if (env.TURN_SECRET && env.TURN_URL) return 'custom';
  if (env.TURN_URL && env.TURN_USERNAME && env.TURN_CREDENTIAL) return 'static';
  return env.TURN_OPENRELAY_FALLBACK === 'false' ? 'none' : 'openrelay';
}

// Stage 6 step 3: the issuance budget for METERED modes (Cloudflare
// Calls is billed per GB; the open-relay free tier is a shared
// 20GB/month). The worker cannot see media bytes, so the enforceable
// lever is credential ISSUANCE, counted per month in KV: one issued
// credential set serves a day (ttl), so the cap bounds distinct
// user-days of TURN. Operators set TURN_MONTHLY_ISSUE_CAP; unset or
// 0 means no cap. Self-hosted modes (custom/static) are the
// operator's own infrastructure and are never capped here.
function turnMonthKey() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); }
async function turnIssueCount(env) {
  const n = parseInt(await kvGet(env, 'turn-issue:' + turnMonthKey()));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
async function noteTurnIssue(env) {
  await kvPut(env, 'turn-issue:' + turnMonthKey(), String((await turnIssueCount(env)) + 1), { expirationTtl: TTL.MONTH * 2 });
}

async function handleTurn(body, env, request) {
  const { userId } = body;
  if (!userId) return json({ error: 'userId required', code: 'MISSING_USER_ID' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  // Only registered users (completed PoW + prekey upload) receive TURN
  // credentials. Prevents unauthenticated bots from draining paid TURN quota
  // (Cloudflare Calls TURN: $0.05/GB). Rate-limit alone (10 rpm) does not
  // eliminate the risk when TURN_KEY_ID is configured. Like presence, this gate
  // needs NO signature (bundle existence only), so it is ON BY DEFAULT
  // (stage-0 hardening, 2026-11-13): TURN is only ever requested with a live
  // identity, and a lapsed bundle self-heals via the client's replenish cycle
  // (worst case one call runs STUN-only until then). Set
  // TURN_REQUIRE_AUTH=false to restore unauthenticated credential issuance.
  if (env.TURN_REQUIRE_AUTH !== 'false') {
    if (!(await kvGet(env, `prekey:${userId}`))) return json({ error: 'User not registered', code: 'UNREGISTERED' }, 401, request);
  }

  // ═══════════════════════════════════════════════════════
  // v3.6: Cost-optimized TURN credential chain
  // Priority: Free → Cheapest → Paid
  //
  // 1. Cloudflare Calls TURN (free with CF account, $0.05/GB standalone)
  // 2. Open Relay / metered.ca (free 20GB/month)
  // 3. Custom TURN (HMAC-based temp credentials)
  // 4. Static TURN (fallback)
  //
  // STUN is always free (Google, Cloudflare)
  // ═══════════════════════════════════════════════════════

  const iceServers = [
    // Free STUN servers (always included — zero cost)
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ];

  // Stage 6 step 3: the monthly issuance budget for metered modes.
  // Exceeding it is a NOTIFICATION, not a silent degradation: the
  // response is STUN-only with provider 'none' PLUS a turnQuota flag
  // the client surfaces to the user (direct connections still work;
  // only relay-dependent peers lose their fallback).
  const issueCap = parseInt(env.TURN_MONTHLY_ISSUE_CAP) || 0;
  const turnMode = turnProviderMode(env);
  if (issueCap > 0 && (turnMode === 'cloudflare' || turnMode === 'openrelay') && (await turnIssueCount(env)) >= issueCap) {
    return json({ iceServers, ttl: TTL.DAY, provider: 'none', turnQuota: { exceeded: true, cap: issueCap, month: turnMonthKey() } }, 200, request);
  }

  // Option A: Cloudflare Calls TURN (recommended — $0.05/GB, global anycast)
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const ttl = TTL.DAY;
      const resp = await fetchWithTimeout('https://rtc.live.cloudflare.com/v1/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl }),
      }, TIMEOUT_MS.TURN);
      if (resp.ok) {
        const data = await resp.json();
        if (data.iceServers) {
          await noteTurnIssue(env);
          return json({ iceServers: [...iceServers, ...data.iceServers], ttl, provider: 'cloudflare' }, 200, request);
        }
      }
    } catch(e) { console.error('[turn] Cloudflare Calls request failed, falling through to next provider:', e?.message ?? e); }
  }

  // Option B: Custom TURN (HMAC-based — Coturn, etc.)
  if (env.TURN_SECRET && env.TURN_URL) {
    const ttl = TTL.DAY;
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = expiry + ':' + userId;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(env.TURN_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(username));
    const credential = btoa(String.fromCharCode(...new Uint8Array(sig)));
    iceServers.push({ urls: env.TURN_URL, username, credential });
    return json({ iceServers, ttl, provider: 'custom' }, 200, request);
  }

  // Option C: Static credentials (metered.ca, twilio, etc.)
  if (env.TURN_URL && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    iceServers.push({ urls: env.TURN_URL, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
    return json({ iceServers, ttl: TTL.DAY, provider: 'static' }, 200, request);
  }

  // Option D: Free Open Relay (metered.ca — 20GB/month free, no config needed).
  // Operator-managed relays can opt OUT of this third-party fallback
  // (TURN_OPENRELAY_FALLBACK=false, P2P_PLAN Step 5): callers then receive
  // STUN only and the response says so (provider 'none') instead of media
  // silently routing through a shared public quota the operator never
  // chose — and whose 20GB/month is shared with every unconfigured relay.
  if (env.TURN_OPENRELAY_FALLBACK === 'false') {
    return json({ iceServers, ttl: TTL.DAY, provider: 'none' }, 200, request);
  }
  iceServers.push(
    { urls: 'turn:a.relay.metered.ca:80', username: 'e8dd65b92f60fae75f5aefab', credential: 'uWdWNmkhvyqTEswO' },
    { urls: 'turn:a.relay.metered.ca:80?transport=tcp', username: 'e8dd65b92f60fae75f5aefab', credential: 'uWdWNmkhvyqTEswO' },
    { urls: 'turns:a.relay.metered.ca:443', username: 'e8dd65b92f60fae75f5aefab', credential: 'uWdWNmkhvyqTEswO' },
  );
  await noteTurnIssue(env);
  return json({ iceServers, ttl: TTL.DAY, provider: 'openrelay' }, 200, request);
}

// ============================================================
// OGP — Fetch link preview metadata (title, description, image)
// Server-side fetch to bypass CORS restrictions
// ============================================================

// ============================================================
// MULTI-ACCOUNT — Plan-based subscription
// Free=1, Lite($0.99)=2, Plus($5.99)=4, Pro($19.99)=unlimited
// ============================================================

async function handleAccountDelete(body, env, request) {
  const { userId, ts, sig, alias, groups, frankIds } = body;
  if (!userId || !sig || ts === undefined) return json({ error: 'userId, ts, sig required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  if (typeof sig !== 'string' || sig.length > 500) return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
  // ±5 min freshness window bounds replay of a captured request. Replay inside
  // the window is harmless: deletion is idempotent and the prekey bundle (the
  // verification key source) is gone after the first call anyway.
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS) {
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
  }

  let owner;
  try { owner = await readPrekeyOwner(env, userId); }
  catch { return json({ error: 'Ownership unavailable', code: 'OWNER_UNAVAILABLE' }, 503, request); }
  const data = await kvGet(env, `prekey:${userId}`);
  const bundle = data ? safeJsonParse(data) : null;
  const edKey = owner?.edIdentityKey || bundle?.edIdentityKey;
  const identityKey = owner?.identityKey || bundle?.identityKey;
  if (typeof edKey !== 'string' || !edKey) {
    return json({ error: 'No registered identity key to authenticate deletion', code: 'NO_IDENTITY_KEY' }, 403, request);
  }
  // userId is [A-Za-z0-9+/=_-] (validateUserId) and ts is a number, so the
  // challenge string is pure ASCII — btoa() is safe.
  const challenge = `breeze-account-delete:${userId}:${ts}`;
  const ok = await verifyEd25519(edKey, btoa(challenge), sig);
  if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);

  // One-time prekeys first — the count key is needed before the bundle goes away.
  const countStr = await kvGet(env, `prekey:otp:${userId}:count`);
  const otpCount = Math.min(Math.max(parseInt(countStr || '0') || 0, 0), 100);
  const otpDels = [];
  for (let i = 0; i < otpCount; i++) otpDels.push(kvDel(env, `prekey:otp:${userId}:${i}`));
  otpDels.push(kvDel(env, `prekey:otp:${userId}:count`));
  const otpDelResults = await Promise.all(otpDels);

  // Optional alias release: only when the stored alias record's pub matches this
  // account's registered identity key — otherwise anyone could free up (squat)
  // a third party's alias by including it in their own delete request.
  let aliasDeleted = false;
  let aliasDeleteFailed = false;
  if (typeof alias === 'string' && alias) {
    const clean = alias.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
    if (clean.length >= 3) {
      const aliasRec = safeJsonParse(await kvGet(env, `alias:${clean}`));
      if (identityKey && aliasRec && aliasRec.pub === identityKey) {
        const directAliasDeleted = await kvDel(env, `alias:${clean}`);
        if (directAliasDeleted) aliasDeleted = true;
        else aliasDeleteFailed = true;
      }
    }
  }
  // Step 5 reverse record: release the alias it names even when the client
  // did not pass `alias` (older clients, another device claimed it) — same
  // ownership rule (the record's pub must be this account's identity key) —
  // and erase the reverse record itself with the rest of the account.
  const aliasReverse = safeJsonParse(await kvGet(env, aliasOwnerKey(userId)));
  if (identityKey && aliasReverse && aliasReverse.pub === identityKey && typeof aliasReverse.alias === 'string') {
    const reverseRec = safeJsonParse(await kvGet(env, `alias:${aliasReverse.alias}`));
    if (reverseRec && reverseRec.pub === identityKey) {
      const reverseAliasDeleted = await kvDel(env, `alias:${aliasReverse.alias}`);
      if (reverseAliasDeleted) aliasDeleted = true;
      else aliasDeleteFailed = true;
    }
  }

  // Both mailboxes, all six keys: plain queue + its high-water mark
  // (else a re-registered id inherits a stale delivery cursor anchor)
  // + its dropped-msg counter, sealed queue + its high-water mark
  // (else it lingers ~5min, leaking the last-delivery ts) + its
  // dropped-msg counter (same residue class as hwm) — see eraseMailboxes.
  const mailboxDels = eraseMailboxes(env, userId);
  // device registry: handleDeviceList's touch-on-read refreshes its 90-day TTL
  // on every read, so a registry left behind can outlive the account indefinitely
  // — and peers keep fanning out to phantom devices of a deleted account. The
  // activity audit rows are account/device residue of the same class.
  const deviceDels = [
    kvDel(env, `devices:${userId}`),
    ...(await kvListNames(env, `activity:${userId}:`)).map(key => kvDel(env, key)),
  ];
  const pushDels = [
    kvDel(env, `push:${userId}`),
    ...(await kvListNames(env, `push-meta:${userId}:`)).map(key => kvDel(env, key)),
    ...(await kvListNames(env, `push-association:${userId}:`)).map(key => kvDel(env, key)),
  ];
  const prekeyDels = [
    kvDel(env, `prekey:${userId}`),
    kvDel(env, `prekey-owner:${userId}`),
  ];
  const aliasOwnerDel = kvDel(env, aliasOwnerKey(userId)); // step-5 alias reverse record
  const ktlogDel = kvDel(env, `ktlog:${userId}`);
  const backupDel = kvDel(env, `backup:${userId}`);
  // Presence via its store: under PRESENCE_BACKEND=do the record may
  // live in the user's DO, the KV copy, or both (never drained) —
  // erasePresence covers all three (see PRESENCE STORE).
  const presenceDels = erasePresence(env, userId);
  const [mailboxResults, deviceResults, pushResults, prekeyResults, aliasOwnerOk, ktlogOk, backupOk, presenceResults] = await Promise.all([
    Promise.all(mailboxDels),
    Promise.all(deviceDels),
    Promise.all(pushDels),
    Promise.all(prekeyDels),
    aliasOwnerDel,
    ktlogDel,
    backupDel,
    Promise.all(presenceDels),
  ]);
  const mailboxOnDo = mailboxBackend(env) === 'do';
  const inboxOk = [0, 1, 2].every(i => mailboxResults[i]) && (!mailboxOnDo || [6, 7, 8].every(i => mailboxResults[i]));
  const sealedOk = [3, 4, 5].every(i => mailboxResults[i]) && (!mailboxOnDo || [9, 10, 11].every(i => mailboxResults[i]));
  const presenceOnDo = presenceBackend(env) === 'do';
  const presenceOk = !!presenceResults[0] && (!presenceOnDo || !!presenceResults[1]);
  const prekeysOk = otpDelResults.every(Boolean) && prekeyResults.every(Boolean);
  const devicesOk = deviceResults.every(Boolean);
  const pushOk = pushResults.every(Boolean);
  const erased = [];
  if (inboxOk) erased.push('inbox');
  if (sealedOk) erased.push('sealed');
  if (prekeysOk) erased.push('prekeys');
  if (ktlogOk) erased.push('ktlog');
  if (pushOk) erased.push('push');
  if (backupOk) erased.push('backup');
  if (presenceOk) erased.push('presence');
  if (devicesOk) erased.push('devices');
  let erasureFailed = !(inboxOk && sealedOk && prekeysOk && ktlogOk && pushOk && backupOk && presenceOk && devicesOk && aliasOwnerOk) || aliasDeleteFailed;
  // Evict the in-memory presence cache too, or a same-isolate presence check
  // would keep answering "online" from stale cached data after erasure.
  globalThis._presenceCache?.delete(`presence:${userId}`);
  globalThis._presenceCache?.delete(`presence:${userId}:data`);
  globalThis._queueAuthKey?.delete(userId); // cached queue-auth identity key (else a re-registered account's new key could be rejected until isolate eviction)

  // Group membership cleanup. There is no reverse index (user → groups), so a
  // deleted account's id/pub/name would linger in every group it joined for
  // the 30-day group TTL — the same residual data the rest of this handler
  // erases. The request is already authenticated by the Ed25519 signature over
  // userId, so removing *this* user from a roster is legitimate self-removal.
  // Per group:
  //   - creator → delete the whole group (a creator-less group is unmoderatable;
  //     the proper survival path is /api/group/transfer BEFORE deletion).
  //   - member  → remove + epoch bump (PCS: the departed account can't decrypt new
  //     traffic), mirroring handleGroupLeave.
  // The client still names its groups (fast path), and the sweep below then
  // scans EVERY roster for this userId, so groups the deleting device never
  // knew about (joined on another device, local contact record gone) are
  // scrubbed too (stage-0 residue sweep, 2026-11-13).
  const groupsLeft = [];
  const groupsDeleted = [];
  const scrubbedTokens = new Set();
  const scrubGroup = async (tok) => {
    if (scrubbedTokens.has(tok)) return;
    scrubbedTokens.add(tok);
    const graw = await kvGet(env, `grp:${tok}`);
    if (!graw) return;
    const group = safeJsonParse(graw);
    if (!group || !Array.isArray(group.members)) return;
    if (!group.members.some(m => m.id === userId)) return; // not a member — ignore
    if (group.creatorId === userId) {
      const groupDeleted = await kvDel(env, `grp:${tok}`);
      if (groupDeleted) groupsDeleted.push(tok);
      else erasureFailed = true;
    } else {
      group.members = group.members.filter(m => m.id !== userId);
      if (Array.isArray(group.admins)) group.admins = group.admins.filter(id => id !== userId);
      group.epoch = (group.epoch | 0) + 1;
      const groupUpdated = await kvPut(env, `grp:${tok}`, JSON.stringify(group), { expirationTtl: TTL.MONTH });
      if (groupUpdated) groupsLeft.push(tok);
      else erasureFailed = true;
    }
  };
  if (Array.isArray(groups)) {
    // Cap at 50 to bound KV operations on a single request (KV write budget guard).
    const tokens = groups
      .map(g => (typeof g === 'string' ? g : (g && typeof g.token === 'string' ? g.token : null)))
      .filter(tok => typeof tok === 'string' && tok.length > 0 && tok.length <= 128)
      .slice(0, 50);
    for (const tok of tokens) await scrubGroup(tok);
  }
  for (const name of await kvListNames(env, 'grp:')) {
    await scrubGroup(name.slice('grp:'.length));
  }

  // Sent plain-path copies: messages this account sent that still sit in OTHER
  // users' inboxes. Plain entries carry `from` in the clear, so they can be
  // filtered out per inbox. Sealed-queue copies are deliberately NOT swept:
  // sealed sender exists so the relay cannot tell who sent an envelope, so
  // there is nothing to match on — undelivered sealed copies expire with the
  // 7-day queue TTL, and delivered copies are the recipient's own data.
  let sentCopiesRemoved = 0;
  for (const name of await listMailboxKeys(env, 'inbox')) {
    if (name === `inbox:${userId}` || name.endsWith(':hwm')) continue;
    const other = mailboxStoreForKey(env, name);
    const raw = await other.readQueue();
    if (!raw) continue;
    const queue = safeJsonParse(raw, []);
    if (!Array.isArray(queue)) continue;
    const kept = queue.filter(m => !(m && m.from === userId));
    if (kept.length === queue.length) continue;
    const removed = queue.length - kept.length;
    const swept = kept.length === 0
      ? await other.deleteQueue()
      : await other.writeQueue(JSON.stringify(kept), TTL.WEEK);
    if (swept) sentCopiesRemoved += removed;
    else erasureFailed = true;
  }

  // Franking residue: frank:{frankId} commitments and report:{frankId} records
  // are keyed by frankId with NO user link (by design — the relay must not know
  // whose messages they bind), so the only way deletion can reach them is the
  // client naming the ids of messages this account sent (persisted on the
  // sender's local copies for exactly this purpose). Field rules mirror
  // handleAbuseRecord. The moderation webhook for an already-filed report has
  // fired by now and lives outside KV; this erases the relay-side records.
  let frankRecordsRemoved = 0;
  if (Array.isArray(frankIds)) {
    const ids = [...new Set(frankIds.filter(f => typeof f === 'string'
      && f.length >= 8 && f.length <= 128 && /^[A-Za-z0-9+/=_-]+$/.test(f)))].slice(0, 200);
    for (const fid of ids) {
      const existed = !!(await kvGet(env, `frank:${fid}`));
      const frankDeleted = await kvDel(env, `frank:${fid}`);
      const reportDeleted = await kvDel(env, `report:${fid}`);
      if (existed && frankDeleted) frankRecordsRemoved++;
      if (!frankDeleted || !reportDeleted) erasureFailed = true;
      else globalThis._frankWebhookFired?.delete(fid);
    }
  }

  const result = {
    ok: !erasureFailed,
    erased,
    aliasDeleted,
    groupsLeft: groupsLeft.length,
    groupsDeleted: groupsDeleted.length,
    sentCopiesRemoved,
    frankRecordsRemoved,
  };
  if (erasureFailed) {
    return json({ error: 'Failed to erase all account data', code: 'STORE_FAILED', ...result }, 500, request);
  }
  return json(result, 200, request);
}

// ============================================================
// PREKEY DISTRIBUTION (v3 — X3DH support)
//
// Clients upload SignedPreKey + OneTimePreKeys
// Other clients fetch PreKeyBundle for session initiation
// ============================================================

// I1/G2: decode base64 to bytes + verify an Ed25519 signature. Used to
// authenticate uploaded signed pre-keys so a malicious relay can't inject its own.
// Base64 of a string's UTF-8 bytes — the encoding clients actually sign.
// signMessage() signs `new TextEncoder().encode(text)` (UTF-8), but btoa() encodes LATIN-1, so
// for any character above U+007F the two disagree. Two real failure modes, both reachable via a
// signed group rename (group names are free-form user text, and Breeze ships EN+JA):
//   - U+0100 and above (Japanese, emoji): btoa() THROWS InvalidCharacterError -> uncaught 500.
//   - U+0080..U+00FF ("cafe" with an accent): btoa() succeeds but yields the WRONG bytes, so a
//     legitimate signature is rejected with 403 SIG_INVALID.
// For pure-ASCII input this is byte-identical to btoa(), so already-working signed operations
// (kick/promote/demote/leave/delete) are unaffected.
function utf8ToB64(str) {
  let s = '';
  for (const b of new TextEncoder().encode(str)) s += String.fromCharCode(b);
  return btoa(s);
}

function b64ToBytes(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function verifyEd25519(edPubB64, msgB64, sigB64) {
  try {
    const pub = await crypto.subtle.importKey('raw', b64ToBytes(edPubB64), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, pub, b64ToBytes(sigB64), b64ToBytes(msgB64));
  } catch { return false; }
}

// ============================================================
// RELAY IDENTITY (stage-2 step 4, docs/RELAY_STAGE2_PLAN.md — design D3:
// the pin authenticates continuity, not virtue)
//
// The relay's persistent Ed25519 identity keypair. On the Node host it
// is the step-3 volume key (server/relay-identity.js), wired into env
// by the host; on Cloudflare the operator sets the same two names as
// secrets. Formats match every other Ed25519 key in the system:
//   RELAY_PUBLIC_KEY  — raw 32-byte public key, base64
//   RELAY_PRIVATE_KEY — PKCS#8 DER private key, base64
// BOTH halves are required: a relay must never advertise (health) a
// key it cannot prove it holds (attest), or pinning clients would
// strand themselves against a misconfigured deployment.
// ============================================================
function relayIdentity(env) {
  const pub = env.RELAY_PUBLIC_KEY, priv = env.RELAY_PRIVATE_KEY;
  if (typeof pub !== 'string' || !pub || typeof priv !== 'string' || !priv) return null;
  return { publicKey: pub, privateKey: priv };
}

// POST /api/relay/attest { nonce } → { ok, relayKey, sig }
// Liveness proof for the client pin: sig is the relay's Ed25519
// signature over `breeze-relay-attest:{relayKey}:{nonce}` — the
// client-chosen nonce makes it fresh, and embedding the key plus the
// domain prefix means a signature minted by another relay or for
// another protocol never verifies here. The nonce is validated to a
// base64url-ish alphabet so it can never smuggle a ':' into the
// signed string and blur the field boundaries.
async function handleRelayAttest(body, env, request) {
  const id = relayIdentity(env);
  if (!id) return json({ error: 'Relay identity not configured', code: 'RELAY_IDENTITY_NOT_CONFIGURED' }, 501, request);
  const { nonce } = body;
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
    return json({ error: 'nonce required (8-128 chars, base64url alphabet)', code: 'INVALID_NONCE' }, 400, request);
  }
  try {
    const key = await crypto.subtle.importKey('pkcs8', b64ToBytes(id.privateKey), { name: 'Ed25519' }, false, ['sign']);
    const msg = new TextEncoder().encode(`breeze-relay-attest:${id.publicKey}:${nonce}`);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, msg));
    return json({ ok: true, relayKey: id.publicKey, sig: btoa(String.fromCharCode(...sig)) }, 200, request);
  } catch (e) {
    console.error('[relay-attest]', e?.message ?? e);
    return json({ error: 'Attestation failed', code: 'ATTEST_FAILED' }, 500, request);
  }
}

async function handlePreKeyUpload(body, env, request) {
  const { userId, identityKey, edIdentityKey, signedPreKey, signedPreKeySig, oneTimePreKeys, caps, x3dh, home, pqPreKey, pqPreKeySig, ts, sig } = body;
  if (!userId || !identityKey || !signedPreKey) return json({ error: 'userId, identityKey, signedPreKey required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  // Type guard: public key fields must be strings. An object/array passes the !x
  // presence check but bypasses the size guards below and gets stored as an object,
  // which breaks every client that tries to use it as a string (e.g. base64 decode).
  if (typeof identityKey !== 'string' || typeof signedPreKey !== 'string')
    return json({ error: 'identityKey/signedPreKey must be strings', code: 'INVALID_TYPE' }, 400, request);
  // Ownership proof: userId = pubB64.slice(0,12), so identityKey must start with userId.
  // Prevents any invite/token holder from registering keys under another user's identifier.
  if (!identityKey.startsWith(userId))
    return json({ error: 'identityKey does not match userId', code: 'KEY_MISMATCH' }, 400, request);
  if (edIdentityKey !== undefined && typeof edIdentityKey !== 'string')
    return json({ error: 'edIdentityKey must be a string', code: 'INVALID_TYPE' }, 400, request);
  if (signedPreKeySig !== undefined && typeof signedPreKeySig !== 'string')
    return json({ error: 'signedPreKeySig must be a string', code: 'INVALID_TYPE' }, 400, request);
  if (pqPreKey !== undefined && typeof pqPreKey !== 'string')
    return json({ error: 'pqPreKey must be a string', code: 'INVALID_TYPE' }, 400, request);
  if (pqPreKeySig !== undefined && typeof pqPreKeySig !== 'string')
    return json({ error: 'pqPreKeySig must be a string', code: 'INVALID_TYPE' }, 400, request);
  // Size-guard public key fields. Valid keys are small (P-256 JWK ≤~300 chars,
  // X25519/Ed25519 raw base64 ≤88 chars). Cap here blocks KV inflation via a
  // single huge field bypassing the aggregate body limit.
  const _IK_MAX  = 5000; // generous: full P-256 JWK with all optional fields
  const _SIG_MAX = 500;  // Ed25519 key/sig base64 is ≤88 chars; 500 is very safe
  if (identityKey.length > _IK_MAX)
    return json({ error: 'identityKey too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  if (edIdentityKey && edIdentityKey.length > _SIG_MAX)
    return json({ error: 'edIdentityKey too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  if (signedPreKey.length > _IK_MAX)
    return json({ error: 'signedPreKey too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  if (signedPreKeySig && signedPreKeySig.length > _SIG_MAX)
    return json({ error: 'signedPreKeySig too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  // Stage-3 step 2 (plan D3): the ML-KEM-768 public key base64 is exactly
  // 1,580 chars — the only valid size class. The 2,000 cap follows the same
  // headroom pattern as the fields above without admitting a second class.
  const _PQ_MAX = 2000;
  if (pqPreKey && pqPreKey.length > _PQ_MAX)
    return json({ error: 'pqPreKey too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  if (pqPreKeySig && pqPreKeySig.length > _SIG_MAX)
    return json({ error: 'pqPreKeySig too large', code: 'FIELD_TOO_LARGE' }, 400, request);
  // I1/G2: authenticated X3DH. If a signature + Ed25519 identity key are supplied,
  // verify the signature over the signed pre-key and REJECT if invalid. Unsigned
  // bundles are still accepted during the v4->v5 transition, but an invalid
  // signature is never stored (that would defeat the whole point).
  if (signedPreKeySig && edIdentityKey) {
    const ok = await verifyEd25519(edIdentityKey, signedPreKey, signedPreKeySig);
    if (!ok) return json({ error: 'Invalid signed pre-key signature', code: 'PREKEY_SIG_INVALID' }, 400, request);
  }
  // Stage-3 step 2 (plan D3): the PQ prekey pair gets the SPK doctrine
  // byte-for-byte. pqPreKeySig is an Ed25519 signature over the RAW pqPreKey
  // bytes (verifyEd25519 base64-decodes the message, so passing the base64
  // key signs exactly the raw bytes — same as signedPreKey above). Verified
  // when the pair and the identity signing key are all present; an invalid
  // signature is never stored. A signature WITHOUT its key can never be
  // verified by anyone, so it is rejected outright instead of being stored
  // unverifiable. An UNSIGNED pqPreKey is accepted during the transition
  // exactly like an unsigned SPK — and is inert: negotiation (plan D5)
  // requires the signature, and initiators re-verify it themselves, so this
  // worker-side check is defense-in-depth, not the root of trust.
  if (pqPreKeySig && !pqPreKey) {
    return json({ error: 'PQ pre-key signature without pre-key', code: 'PQ_PREKEY_SIG_INVALID' }, 400, request);
  }
  if (pqPreKeySig && pqPreKey && edIdentityKey) {
    const okPq = await verifyEd25519(edIdentityKey, pqPreKey, pqPreKeySig);
    if (!okPq) return json({ error: 'Invalid PQ pre-key signature', code: 'PQ_PREKEY_SIG_INVALID' }, 400, request);
  }

  // Upload ownership proof (same doctrine as QUEUE/BACKUP/GROUP_REQUIRE_AUTH):
  // identityKey.startsWith(userId) binds a NEW account's key to its id, but does nothing
  // for an EXISTING userId — anyone could overwrite the bundle (keys, OTP list, caps) of a
  // registered account, the exact "unexpected key change" the ktlog exists to detect. Callers
  // may sign `breeze-prekey-upload:{userId}:{ts}:{digest}` where digest binds every
  // attacker-malleable field (keys, signedPreKeySig, oneTimePreKeys, caps, x3dh — and,
  // since stage-3 step 2, the PQ key pair under the appended v2 formula below); verified
  // when present, mandatory when PREKEY_REQUIRE_AUTH=true.
  // Continuity: the verifier is the non-expiring owner's edIdentityKey, migrated from the
  // stored bundle on upload. The owner survives bundle expiry and overrides legacy flags.
  // This is the root of identity
  // continuity — so rotation requires the previous key's signature. A first-time upload (or a legacy bundle that never
  // stored an edIdentityKey) verifies against the bundle's own edIdentityKey — self-binding,
  // same trust level as today for that corner.
  let owner;
  let existing;
  try {
    owner = await readPrekeyOwner(env, userId);
    existing = safeJsonParse(await kvGet(env, `prekey:${userId}`, true));
    if (!owner && typeof existing?.edIdentityKey === 'string' && existing.edIdentityKey) {
      owner = { edIdentityKey: existing.edIdentityKey, identityKey: existing.identityKey };
      if (!await kvPut(env, `prekey-owner:${userId}`, JSON.stringify(owner)))
        return json({ error: 'Failed to preserve ownership', code: 'STORE_FAILED' }, 503, request);
    }
  } catch { return json({ error: 'Ownership unavailable', code: 'OWNER_UNAVAILABLE' }, 503, request); }
  const hasPkAuth = ts !== undefined || sig !== undefined;
  if (hasPkAuth) {
    if (ts === undefined || sig === undefined)
      return json({ error: 'ts and sig must both be provided together', code: 'PARTIAL_AUTH' }, 400, request);
    if (typeof sig !== 'string' || sig.length > 500)
      return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
    if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
      return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
    const edRoot = owner?.edIdentityKey
      || (typeof edIdentityKey === 'string' && edIdentityKey) || null;
    if (!edRoot) return json({ error: 'No Ed25519 identity key to verify against', code: 'NO_IDENTITY_KEY' }, 403, request);
    // Stage-3 step 2 (plan D3): two digest formulas exist. v1 is the original
    // seven fields. v2 APPENDS the PQ pair — key material, unlike the home
    // hint, so it is bound by the ownership signature; appending (never
    // inserting) keeps the v1 fields a strict prefix. Acceptance rule:
    // an upload carrying NO PQ fields verifies under either formula (legacy
    // v1 clients keep working through the migration; a PQ-aware client that
    // signs v2 unconditionally also verifies). An upload carrying PQ fields
    // verifies under v2 ONLY — the v1 formula does not bind them, so
    // accepting it there would let a captured v1-signed request be replayed
    // inside its timestamp window with PQ fields attached. No real client
    // is squeezed by this: step 3 ships the fields and the v2 digest
    // together (plan step 3), and rollout order stays worker → client, as
    // with stage 2's additive fields. Dropping v1 acceptance once the fleet
    // has shipped is the cleanup recorded in plan step 6.
    const digestFields = [
      identityKey, edIdentityKey || '', signedPreKey, signedPreKeySig || '',
      Array.isArray(oneTimePreKeys) ? oneTimePreKeys : [], Array.isArray(caps) ? caps : [],
      typeof x3dh === 'string' ? x3dh : '',
    ];
    const pqPresent = typeof pqPreKey === 'string' || typeof pqPreKeySig === 'string';
    const digestV2 = await sha256Short(JSON.stringify([
      ...digestFields,
      typeof pqPreKey === 'string' ? pqPreKey : '',
      typeof pqPreKeySig === 'string' ? pqPreKeySig : '',
    ]));
    let okAuth = await verifyEd25519(edRoot, utf8ToB64(`breeze-prekey-upload:${userId}:${ts}:${digestV2}`), sig);
    if (!okAuth && !pqPresent) {
      const digestV1 = await sha256Short(JSON.stringify(digestFields));
      okAuth = await verifyEd25519(edRoot, utf8ToB64(`breeze-prekey-upload:${userId}:${ts}:${digestV1}`), sig);
    }
    if (!okAuth) return json({ error: 'Invalid upload signature', code: 'SIG_INVALID' }, 403, request);
  } else if (owner || env.PREKEY_REQUIRE_AUTH === 'true') {
    return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
  } else if (env.PREKEY_REQUIRE_AUTH === 'false') {
    console.warn('[auth] deprecated unsigned prekey-upload accepted under PREKEY_REQUIRE_AUTH=false');
  }
  if (owner && !edIdentityKey)
    return json({ error: 'Ownership key cannot be removed', code: 'OWNER_KEY_REQUIRED' }, 403, request);
  // Registration admission (stage-2 step 3): REGISTRATION_ALLOWLIST, when set,
  // closes ACCOUNT CREATION on this relay to the listed userIds. It gates only
  // a prekey upload for a userId with no stored bundle — an existing account's
  // re-upload (bundle refresh, OTP top-up) is never gated, and deposits,
  // rendezvous and polls do not pass through here at all, so closing
  // registration cannot strand anyone already homed on this relay. Unset (the
  // default everywhere, including the official deployment) registration stays
  // open exactly as before; set-but-empty closes it to everyone. The list is
  // operator configuration, not a secret: userIds are the public identifiers
  // contacts already exchange. Why an allowlist and not invite tokens is
  // recorded in docs/RELAY_STAGE2_PLAN.md (step-3 outcome).
  if (typeof env.REGISTRATION_ALLOWLIST === 'string') {
    const admitted = env.REGISTRATION_ALLOWLIST.split(/[,\s]+/).filter(Boolean);
    if (!admitted.includes(userId)) {
      if (!existing && !owner) {
        return json({ error: 'Registration is closed on this relay', code: 'REGISTRATION_CLOSED' }, 403, request);
      }
    }
  }
  const bundle = { identityKey, edIdentityKey, signedPreKey, signedPreKeySig, uploadedAt: Date.now() };
  // N3: persist capability set so the initiator can call parsePeerCaps(bundle) and
  // negotiate() to pick the right protocol path (same sanitization as the presence
  // heartbeat — ≤20 strings, ≤32 chars; non-string entries silently dropped).
  const caps_ = sanitizeCaps(caps);
  if (caps_) bundle.caps = caps_;
  // Legacy compat: preserve the x3dh field from advertise() so parsePeerCaps()'s
  // fallback path (bundle.x3dh === 'v5') works for transition-period clients that
  // don't yet understand the `caps` array. Only 'v4'/'v5' are meaningful; cap to 4.
  if (typeof x3dh === 'string') bundle.x3dh = x3dh.slice(0, 4);
  // Stage-3 step 2 (plan D3): persist the PQ prekey pair on the bundle record,
  // SPK-shaped. Fetch returns the whole stored bundle, so the fields are
  // served to initiators (and echoed by status below) with no further
  // plumbing; nothing reads them for negotiation until step 5. Only strings
  // reach this point — the type/size guards above have already run.
  if (typeof pqPreKey === 'string') bundle.pqPreKey = pqPreKey;
  if (typeof pqPreKeySig === 'string') bundle.pqPreKeySig = pqPreKeySig;
  // Stage-2 step 6: the home hint — the relays this account calls home, in
  // preference order. Stored on the bundle and served back by fetch (the
  // whole bundle is returned) and by status (which spends no OTP), so a
  // sender can resolve where a contact wants redundant copies WITHOUT
  // burning a one-time prekey. Deliberately NOT part of the signed upload
  // digest above: the hint is routing metadata the account may change at
  // any re-upload, not key material — senders never trust it beyond the
  // step-4 pin check they run per relay before depositing.
  const homeList = sanitizeHomeList(home);
  if (homeList) bundle.home = homeList;
  if (edIdentityKey && (owner?.edIdentityKey !== edIdentityKey || owner?.identityKey !== identityKey)) {
    if (!await kvPut(env, `prekey-owner:${userId}`, JSON.stringify({ edIdentityKey, identityKey })))
      return json({ error: 'Failed to store ownership', code: 'STORE_FAILED' }, 503, request);
    globalThis._queueAuthKey?.delete(userId);
  }
  const prekeySaved = await kvPut(env, `prekey:${userId}`, JSON.stringify(bundle), { expirationTtl: TTL.MONTH });
  if (!prekeySaved) return json({ error: 'Failed to store prekeys', code: 'STORE_FAILED' }, 500, request);

  // I11/N5: append a SHA-256 digest of the identity key to a hash-chained audit log.
  // Each entry binds to the previous via c = SHA-256(prevC ‖ h), making the
  // append-only property detectable by clients (tamper-evident chain).
  try {
    const ikHash = btoa(String.fromCharCode(...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identityKey))
    )));
    const logKey = `ktlog:${userId}`;
    const existing = await kvGet(env, logKey);
    const logParsed = existing ? safeJsonParse(existing, []) : [];
    const log = Array.isArray(logParsed) ? logParsed : [];
    const latest = log[log.length - 1];
    let appended = null;
    if (!latest || latest.h !== ikHash) {
      // New IK (or first upload): compute chain hash and append.
      const prevC = latest?.c ?? null;
      const prevB = prevC ? Uint8Array.from(atob(prevC), c => c.charCodeAt(0)) : new Uint8Array(32);
      const hB    = Uint8Array.from(atob(ikHash), c => c.charCodeAt(0));
      const buf   = new Uint8Array(prevB.length + hB.length);
      buf.set(prevB, 0); buf.set(hB, prevB.length);
      const c = btoa(String.fromCharCode(...new Uint8Array(
        await crypto.subtle.digest('SHA-256', buf)
      )));
      const entry = { ts: Date.now(), h: ikHash, c };
      log.push(entry);
      appended = entry;
    } else {
      // Same IK: just refresh the timestamp of the last entry.
      latest.ts = Date.now();
    }
    // Cap at 100 entries — 10 was too few; an attacker could deliberately rotate
    // 11 times to evict the oldest entry and hide the initial key compromise.
    const trimmed = log.slice(-100);
    await kvPut(env, logKey, JSON.stringify(trimmed), { expirationTtl: TTL.QUARTER });
    // Lost-write verify (grpVerifyRepair doctrine): a concurrent upload's
    // read-append-write between our GET and PUT erases this entry — and the
    // surviving chain still verifies, so the gap is invisible to verifyChain.
    // Re-read; the entry counts as recorded when our exact chain hash is
    // present OR the tail already logs the same IK transition (a winner that
    // appended the identical h — an old same-h entry mid-log does not count).
    // On a miss, rebuild the entry against the winning tail and re-append
    // once. The same-IK ts-refresh path is idempotent metadata — no repair.
    if (appended) {
      // kvGet conflates "key absent" with "KV error" (both null). An
      // unconfirmed read must never justify overwriting stored history with
      // a singleton — that erases the very log this verifies. Same doctrine
      // as grpVerifyRepair: no verified object → no repair.
      const verifyRaw = await kvGet(env, logKey);
      if (verifyRaw !== null) {
        const vParsed = safeJsonParse(verifyRaw, []);
        const vLog = Array.isArray(vParsed) ? vParsed : [];
        const tailH = vLog.length ? vLog[vLog.length - 1].h : null;
        if (!vLog.some(e => e && e.c === appended.c) && tailH !== appended.h) {
          const wC = vLog.length ? vLog[vLog.length - 1].c : null;
          const wB = wC ? Uint8Array.from(atob(wC), ch => ch.charCodeAt(0)) : new Uint8Array(32);
          const hB2 = Uint8Array.from(atob(ikHash), ch => ch.charCodeAt(0));
          const re = new Uint8Array(wB.length + hB2.length);
          re.set(wB, 0); re.set(hB2, wB.length);
          const c2 = btoa(String.fromCharCode(...new Uint8Array(
            await crypto.subtle.digest('SHA-256', re)
          )));
          vLog.push({ ts: Date.now(), h: ikHash, c: c2 });
          // Reconcile the tail with the actually-registered identity. The bundle
          // write lands BEFORE the log write, so `prekey:{userId}` is the
          // authority on which upload is current: if the registered IK is not
          // ours, appending our transition at the tail makes the audit name the
          // wrong current key (checkRollover reads the tail). The fix is an
          // append-only RESTATEMENT entry `{ts: now, h: curH}` — it records
          // "curH is the current key as of now", which is true, and keeps both
          // history order and ts monotonicity. The earlier splice-to-tail was
          // wrong twice over: verifyChain re-sorts by ts, so a moved old-ts
          // entry slides back mid-log and its recomputed c fails the chain
          // (the repair manufactured a 'tampered' verdict — only hidden in
          // tests by same-millisecond ts collisions and stable sort); and it
          // distorted the original rotation sequence. If the registered IK was
          // never logged (its append clobbered), the restatement is still
          // truthful and is the only record of it becoming current.
          const bundleRaw = await kvGet(env, `prekey:${userId}`);
          const curBundle = bundleRaw ? safeJsonParse(bundleRaw) : null;
          if (curBundle && typeof curBundle.identityKey === 'string') {
            const curH = btoa(String.fromCharCode(...new Uint8Array(
              await crypto.subtle.digest('SHA-256', new TextEncoder().encode(curBundle.identityKey))
            )));
            const tail = vLog[vLog.length - 1];
            if (curH !== tail.h) {
              const pb = Uint8Array.from(atob(tail.c), ch => ch.charCodeAt(0));
              const hb = Uint8Array.from(atob(curH), ch => ch.charCodeAt(0));
              const rb = new Uint8Array(pb.length + hb.length);
              rb.set(pb, 0); rb.set(hb, pb.length);
              vLog.push({ ts: Date.now(), h: curH, c: btoa(String.fromCharCode(...new Uint8Array(
                await crypto.subtle.digest('SHA-256', rb)
              ))) });
            }
          }
          await kvPut(env, logKey, JSON.stringify(vLog.slice(-100)), { expirationTtl: TTL.QUARTER });
        }
      }
    }
  } catch (e) { console.error('[ktlog] append failed (non-fatal, upload already saved):', e?.message ?? e); }

  // Store one-time prekeys individually; cap each entry to prevent KV inflation.
  // Type guard: only store string entries. JSON.stringify(null) = 'null' (4 chars)
  // passes the size check and is stored, but safeJsonParse('null') = null fails the
  // bundle.oneTimePreKey assignment guard in handlePreKeyFetch — the slot is consumed
  // (deleted) without delivering a key. A single null in the uploaded array permanently
  // wastes a prekey slot for the owner without any error signal. The count must also
  // track the highest valid index, not the raw array length.
  if (Array.isArray(oneTimePreKeys)) {
    let maxStoredIdx = -1;
    for (let i = 0; i < Math.min(oneTimePreKeys.length, 100); i++) {
      if (typeof oneTimePreKeys[i] !== 'string' ||
          JSON.stringify(oneTimePreKeys[i]).length > 5000) {
        // A skipped entry still sits inside the scan window (count = maxStoredIdx+1),
        // so a leftover slot from an earlier upload would be served to fetchers as a
        // fresh key — delivering rotated-out OTP material the responder may no longer
        // hold privately (message loss) or meant to retire (rotation violated).
        await kvDel(env, `prekey:otp:${userId}:${i}`);
        continue;
      }
      const stored = await kvPut(env, `prekey:otp:${userId}:${i}`, JSON.stringify(oneTimePreKeys[i]), { expirationTtl: TTL.MONTH });
      // On a failed write the OLD value (if any) stays in place and would be served
      // as current — same stale-key hazard as a skipped entry. Best-effort clear.
      if (!stored) { await kvDel(env, `prekey:otp:${userId}:${i}`); continue; }
      maxStoredIdx = i;
    }
    // Store count only when at least one key was stored (highest index + 1).
    // Avoids writing a zero count that would make replenishOTP fire unnecessarily.
    if (maxStoredIdx >= 0) {
      await kvPut(env, `prekey:otp:${userId}:count`, String(maxStoredIdx + 1), { expirationTtl: TTL.MONTH });
    }
  }
  // Step 5 activity-linked alias renewal: only a signature-VERIFIED upload
  // counts as the owner's activity (hasPkAuth means {ts,sig} were supplied
  // AND verified above — an invalid signature already returned 403).
  // Best-effort and internally throttled; never fails the upload.
  if (hasPkAuth) {
    try { await renewAliasForActivity(env, userId, identityKey); } catch { /* renewal is best-effort */ }
  }
  return json({ ok: true }, 200, request);
}

async function handlePreKeyFetch(body, env, request) {
  const { userId } = body;
  if (!userId) return json({ error: 'userId required', code: 'MISSING_USER_ID' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const data = await kvGet(env, `prekey:${userId}`);
  if (!data) return json({ error: 'No prekeys found', code: 'NOT_FOUND' }, 404, request);
  const bundle = safeJsonParse(data);
  if (!bundle) return json({ error: 'No prekeys found', code: 'NOT_FOUND' }, 404, request);
  // Consume one-time prekey (if available)
  const countStr = await kvGet(env, `prekey:otp:${userId}:count`);
  // Cap at the upload-side limit (100). A corrupted or adversarially-inflated
  // KV count would otherwise iterate hundreds of thousands of KV reads.
  const count = Math.min(Math.max(parseInt(countStr || '0') || 0, 0), 100);
  let remainingOTP = count;
  let foundAny = false;
  let consumed = false;
  // Prevent OTP drain: each source IP may consume at most one OTP per target user per 24h.
  // Draining all 100 OTPs requires 100 distinct source IPs, not 100 sequential requests.
  // The rate limit (10 rpm) bounds the rate; this bounds the total per-IP damage.
  const srcIp = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = srcIp ? await sha256Short(srcIp) : '';
  const otpLockKey = ipHash ? `otp_lock:${userId}:${ipHash}` : '';
  const ipAlreadyConsumed = otpLockKey ? !!(await kvGet(env, otpLockKey)) : false;
  if (count > 0 && !ipAlreadyConsumed) {
    for (let i = count - 1; i >= 0; i--) {
      const otp = await kvGet(env, `prekey:otp:${userId}:${i}`);
      if (otp) {
        foundAny = true;
        const parsed = safeJsonParse(otp);
        // Delete BEFORE attaching to the bundle. If the delete fails (transient KV error),
        // skip this slot rather than returning an OTP we can't guarantee was exclusively
        // consumed — reusing an OTP with a second initiator degrades X3DH forward secrecy
        // (the DH4 component would no longer be per-session). A failed delete leaves the
        // slot intact for the next fetch; set replenishOTP so the client knows to retry.
        const deleted = await kvDel(env, `prekey:otp:${userId}:${i}`);
        if (!deleted) continue;
        // Only attach the OTP if it parsed cleanly; a corrupted entry was still consumed
        // above so it doesn't permanently block the slot.
        // Return the consumed index as oneTimePreKeyId: the X3DH v5 initiator echoes it
        // in the prekey message (opkId) so the responder can select the matching OTP
        // PRIVATE key (opkResolver). Without it the responder can't complete DH4.
        if (parsed !== null) { bundle.oneTimePreKey = parsed; bundle.oneTimePreKeyId = i; }
        await kvPut(env, `prekey:otp:${userId}:count`, String(i), { expirationTtl: TTL.MONTH });
        remainingOTP = i;
        consumed = true;
        // Record the consumption lock so this IP cannot drain further OTPs for this user today.
        if (otpLockKey) await kvPut(env, otpLockKey, '1', { expirationTtl: TTL.DAY });
        break;
      }
    }
  }
  // Reconcile remainingOTP with what the scan actually found. It started at the stored count,
  // but that count key can outlive its OTP entries: every fetch refreshes the count key's
  // 30-day TTL while the unconsumed entries keep their original upload-time TTL, so they can
  // all expire while count lingers. If the scan consumed nothing despite count>0, the true
  // remaining is 0 — otherwise we'd report phantom OTPs and leave replenishOTP falsely false,
  // so the owner never refreshes and new X3DH sessions silently lose DH4.
  // Skip reconciliation when ipAlreadyConsumed: the loop was intentionally bypassed; OTPs
  // still exist and the stored count is still accurate.
  if (!consumed && count > 0 && !ipAlreadyConsumed) {
    remainingOTP = 0;
    // Heal the stale count only when the entries are genuinely gone (found none). Don't touch
    // it on transient delete failures (foundAny) — those OTPs still exist and stay fetchable.
    if (!foundAny) await kvPut(env, `prekey:otp:${userId}:count`, '0', { expirationTtl: TTL.MONTH });
  }
  // Signal the owner to replenish one-time prekeys before they are exhausted.
  if (remainingOTP <= 5) bundle.replenishOTP = true;
  // Signal the owner to re-upload their signed pre-key before it expires.
  // KV TTL is 30 days; warn at 25 days so there's a 5-day window to replenish.
  if (bundle.uploadedAt && (Date.now() - bundle.uploadedAt) > 25 * TTL.DAY * 1000) bundle.replenishSPK = true;
  // I11: include key-history log so the initiator can detect unexpected IK rollovers.
  const ktLog = await kvGet(env, `ktlog:${userId}`);
  if (ktLog) {
    const parsedLog = safeJsonParse(ktLog);
    if (parsedLog !== null) bundle.keyHistory = parsedLog;
  }
  return json(bundle, 200, request);
}

// Batch prekey fetch — resolves up to 10 bundles in one round-trip so an initiator
// can set up sessions with several users (e.g. a group) without N serial requests.
// Each fetch consumes one OTP for that user, same as the single-fetch path.
// Cap at 10 to bound OTP consumption and response size.
async function handlePreKeyFetchBatch(body, env, request) {
  const { userIds } = body;
  if (!Array.isArray(userIds) || userIds.length === 0)
    return json({ error: 'userIds array required', code: 'MISSING_FIELDS' }, 400, request);
  // Validate, deduplicate, cap at 10.
  const seen = new Set();
  const cleaned = [];
  for (const id of userIds) {
    if (typeof id !== 'string') continue;
    if (!validateUserId(id) || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
    if (cleaned.length >= 10) break;
  }
  if (cleaned.length === 0) return json({ error: 'no valid userIds', code: 'INVALID_FIELD' }, 400, request);
  const results = {};
  for (const userId of cleaned) {
    const res = await handlePreKeyFetch({ userId }, env, request);
    if (res.status === 200) {
      try { results[userId] = await res.json(); } catch { results[userId] = null; }
    } else {
      results[userId] = null;
    }
  }
  return json({ results }, 200, request);
}

// Non-destructive prekey status check for the bundle owner. Returns OTP count,
// uploadedAt, and the replenish signals — without consuming any OTP. Useful for
// a client to self-audit its prekey health after reinstall/IDB loss, or to check
// state before deciding to replenish.
async function handlePreKeyStatus(body, env, request) {
  const { userId } = body;
  if (!userId) return json({ error: 'userId required', code: 'MISSING_USER_ID' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const data = await kvGet(env, `prekey:${userId}`);
  if (!data) return json({ error: 'No prekeys found', code: 'NOT_FOUND' }, 404, request);
  const bundle = safeJsonParse(data);
  if (!bundle) return json({ error: 'No prekeys found', code: 'NOT_FOUND' }, 404, request);
  const countStr = await kvGet(env, `prekey:otp:${userId}:count`);
  let otpCount = Math.min(Math.max(parseInt(countStr || '0') || 0, 0), 100);
  // The count key can outlive its OTP entries (fetch refreshes count's 30-day TTL but the
  // unconsumed entries keep their original upload-time TTL). A stale count would make this
  // self-audit report phantom OTPs and suppress replenishOTP — the opposite of a health check's
  // job. The entry at index count-1 is always the next one to be consumed, and all entries from
  // one upload share a TTL, so if the top entry is gone they all are. One extra KV read detects
  // full expiry; heal the stale count when so.
  if (otpCount > 0) {
    const top = await kvGet(env, `prekey:otp:${userId}:${otpCount - 1}`);
    if (!top) {
      otpCount = 0;
      await kvPut(env, `prekey:otp:${userId}:count`, '0', { expirationTtl: TTL.MONTH });
    }
  }
  const result = {
    identityKey: bundle.identityKey || null,
    edIdentityKey: bundle.edIdentityKey || null,
    uploadedAt: bundle.uploadedAt,
    otpCount,
    replenishOTP: otpCount <= 5,
    replenishSPK: !!(bundle.uploadedAt && (Date.now() - bundle.uploadedAt) > 25 * TTL.DAY * 1000),
  };
  // Expose the advertised capability set (same field shape parsePeerCaps consumes) so a client
  // can read a peer's caps — e.g. the group-v5 negotiation floor — WITHOUT consuming an OTP the
  // way prekey/fetch does. This handler already reads the full bundle and touches no OTP entry.
  if (Array.isArray(bundle.caps)) result.caps = bundle.caps;
  if (typeof bundle.x3dh === 'string') result.x3dh = bundle.x3dh;
  // Stage-2 step 6: the stored home hint rides along (see handlePreKeyUpload)
  // so senders can resolve a contact's relays without consuming an OTP.
  if (Array.isArray(bundle.home)) result.home = bundle.home;
  // Stage-3 step 2: the stored PQ prekey pair rides along in the same no-OTP
  // shape, so an owner client can confirm its PQ material is on file. Both
  // fields are public key material (and its identity signature) — already
  // served to anyone via fetch; no new exposure.
  if (typeof bundle.pqPreKey === 'string') result.pqPreKey = bundle.pqPreKey;
  if (typeof bundle.pqPreKeySig === 'string') result.pqPreKeySig = bundle.pqPreKeySig;
  return json(result, 200, request);
}

// I11: Standalone key-transparency log fetch. The log is a public tamper-evident
// hash chain (SHA-256 of IK hashes) — no private data, no auth required. Allows
// clients to audit a peer's key history without consuming an irreversible OTP.
async function handleKtLogGet(body, env, request) {
  const { userId } = body;
  if (!userId) return json({ error: 'userId required', code: 'MISSING_USER_ID' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  const raw = await kvGet(env, `ktlog:${userId}`);
  if (!raw) return json({ log: [] }, 200, request);
  const log = safeJsonParse(raw, []);
  return json({ log: Array.isArray(log) ? log : [] }, 200, request);
}

// ============================================================
// MESSAGE FRANKING — verifiable abuse reporting (I17), no plaintext escrow.
//
// At send the sender computes Cf = HMAC(Kf, plaintext); the relay RECORDS Cf
// (keyed by a frankId) and the recipient receives Kf inside the E2E payload. To
// report, the recipient reveals (frankId, plaintext, Kf); the relay recomputes
// HMAC(Kf, plaintext) and checks it equals the recorded Cf. The relay never sees
// plaintext of un-reported messages.
//
// D08 (AMF): current clients also carry a sender-binding tag — the sender's
// Ed25519 signature over the commitment context, shipped inside the E2E
// payload. handleAbuseReport verifies it against the claimed sender's
// registered edIdentityKey, so a bound report attributes the message to its
// sender; the symmetric-only flow remains for pre-AMF clients.
// ============================================================
async function hmacVerifyFrank(commitmentB64, openingB64, message) {
  try {
    const key = await crypto.subtle.importKey('raw', b64ToBytes(openingB64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
    const expected = b64ToBytes(commitmentB64);
    if (mac.length !== expected.length) return false;
    let d = 0;
    for (let i = 0; i < mac.length; i++) d |= mac[i] ^ expected[i];
    return d === 0;
  } catch { return false; }
}

// Sender/relay records the franking commitment at send time.
async function handleAbuseRecord(body, env, request) {
  const { frankId, commitment } = body;
  if (!frankId || !commitment) return json({ error: 'frankId and commitment required', code: 'MISSING_FIELDS' }, 400, request);
  // Minimum 8 chars (6 bytes ≈ 2^48 combinations) prevents commitment-squatting via
  // exhaustive pre-registration of short frankId slots.
  if (typeof frankId !== 'string' || frankId.length < 8 || frankId.length > 128 || !/^[A-Za-z0-9+/=_-]+$/.test(frankId)) return json({ error: 'invalid frankId', code: 'INVALID_FIELD' }, 400, request);
  if (typeof commitment !== 'string' || commitment.length > 128 || !/^[A-Za-z0-9+/=]+$/.test(commitment)) return json({ error: 'invalid commitment', code: 'INVALID_FIELD' }, 400, request);
  // Do not overwrite an existing commitment (a frankId binds one message).
  if (await kvGet(env, `frank:${frankId}`)) return json({ ok: true, existing: true }, 200, request);
  // Propagate a write failure: a silently-dropped commitment makes the message
  // unreportable later (handleAbuseReport would 404 with no record), so the sender must
  // know franking wasn't recorded rather than believe it was.
  const stored = await kvPut(env, `frank:${frankId}`, commitment, { expirationTtl: TTL.MONTH });
  if (!stored) return json({ error: 'Failed to record franking commitment', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true }, 200, request);
}

// Recipient reports an abusive message by revealing (frankId, message, opening).
async function handleAbuseReport(body, env, request) {
  const { frankId, message, opening } = body;
  if (!frankId || typeof message !== 'string' || !opening) return json({ error: 'frankId, message, opening required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof frankId !== 'string' || frankId.length < 8 || frankId.length > 128 || !/^[A-Za-z0-9+/=_-]+$/.test(frankId)) return json({ error: 'invalid frankId', code: 'INVALID_FIELD' }, 400, request);
  if (message.length > 256 * 1024) return json({ error: 'message too large', code: 'MSG_TOO_LARGE' }, 400, request);
  // HMAC opening key is 32 bytes (base64 = 44 chars); 128 chars is generous.
  // Do NOT add a base64 regex here — malformed base64 must reach hmacVerifyFrank (try/catch → false → FRANK_MISMATCH).
  if (typeof opening !== 'string' || opening.length > 128) return json({ error: 'invalid opening', code: 'INVALID_OPENING' }, 400, request);
  const commitment = await kvGet(env, `frank:${frankId}`);
  if (!commitment) return json({ error: 'No such franking record', code: 'NOT_FOUND' }, 404, request);
  const verified = await hmacVerifyFrank(commitment, opening, message);
  if (!verified) return json({ verified: false, error: 'Report does not match the sent message', code: 'FRANK_MISMATCH' }, 400, request);
  // D08 (AMF): when the report carries the sender-binding tag, verify it against
  // the claimed sender's registered identity key. The tag signs exactly the
  // commitment string recorded at send time (fetched above), so a bound report
  // attributes the message to that sender cryptographically; an unbound one
  // keeps the legacy semantics (content verified, sender unattributed).
  // Absent fields = pre-AMF client, handled identically.
  let senderBound = false;
  const hasAmf = typeof body.amfSig === 'string' && typeof body.senderId === 'string';
  if (hasAmf && body.amfSig.length <= 128 && /^[A-Za-z0-9+/=]+$/.test(body.amfSig) && validateUserId(body.senderId)) {
    const bundleRaw = await kvGet(env, `prekey:${body.senderId}`);
    const bundle = bundleRaw ? safeJsonParse(bundleRaw) : null;
    if (bundle && typeof bundle.edIdentityKey === 'string' && bundle.edIdentityKey) {
      senderBound = await verifyEd25519(bundle.edIdentityKey, btoa(`breeze-amf-v1:${frankId}:${commitment}`), body.amfSig);
    }
  }
  // Fire the moderation webhook (and stamp the report) only the FIRST time a given
  // frankId is reported. The opening key Kf is delivered to the recipient inside the E2E
  // payload, so a recipient holding a valid (frankId, message, opening) tuple — or a
  // client that simply retries — could re-POST the same report. Without dedup every call
  // re-fired the operator webhook (up to the 10/min rate limit), flooding the moderation
  // queue with duplicates of one report.
  //
  // Two dedup layers, mirroring handleMsgSend/_msgDedup:
  //  1. Same-isolate (primary): a SYNCHRONOUS check-and-set on globalThis — no `await`
  //     between .has() and .set(), so concurrent retries hitting one warm isolate (the
  //     common duplicate source) are serialized by the single-threaded event loop and
  //     only the first fires.
  //  2. Cross-isolate / persistent (secondary): the KV `report:` record below.
  //
  // KV has no atomic compare-and-swap, so a cross-isolate concurrent race can still fire
  // the webhook more than once within the KV write-propagation window. The payload carries
  // `frankId` so the operator dedups receiver-side; exactly-once would require a Durable
  // Object (out of scope). This comment states what the code actually guarantees.
  const alreadyReported = await kvGet(env, `report:${frankId}`);
  // Record the verified report for moderation (idempotent on frankId — same key).
  const stored = await kvPut(env, `report:${frankId}`, JSON.stringify({ at: Date.now(), len: message.length, ...(senderBound ? { amf: true, sender: body.senderId } : {}) }), { expirationTtl: TTL.QUARTER });
  if (!stored) return json({ error: 'Failed to record report', code: 'STORE_FAILED' }, 500, request);
  // Decide whether THIS request fires the webhook: not already in KV, and not already
  // fired by this isolate. The has()/set() pair is synchronous — do not insert an await.
  let fireWebhook = !alreadyReported;
  if (fireWebhook) {
    const fired = (globalThis._frankWebhookFired ||= new Map());
    if (fired.has(frankId)) {
      fireWebhook = false;
    } else {
      fired.set(frankId, 1);
      // Bounded prune (mirrors _msgDedup): keep the 500 most-recent on overflow.
      if (fired.size > 1000) { globalThis._frankWebhookFired = new Map([...fired.entries()].slice(-500)); }
    }
  }
  // Notify the operator's moderation webhook if configured (fire-and-forget).
  // Payload deliberately contains NO message content — just metadata.
  if (fireWebhook && env.ABUSE_WEBHOOK_URL && typeof env.ABUSE_WEBHOOK_URL === 'string') {
    fetchWithTimeout(env.ABUSE_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'abuse_report', frankId, messageLen: message.length, at: Date.now(), ...(hasAmf ? { senderBound } : {}), ...(senderBound ? { sender: body.senderId } : {}) }),
    }, TIMEOUT_MS.WEBHOOK).catch(() => {});
  }
  return json({ verified: true, duplicate: !fireWebhook, ...(hasAmf ? { senderBound } : {}) }, 200, request);
}

// ============================================================
// SEALED SENDER (v3 — metadata protection)
//
// Worker only sees recipient ID. Sender is encrypted inside payload.
// ============================================================

// D31 (COST_MODEL §7 lever 2): the sealed queue's stored form. The poll
// high-water mark rides INSIDE the queue value ({ q, hwm }) instead of its
// own slot. The separation was never load-bearing for the sealed family —
// unlike the plain inbox, whose hwm must survive the queue draining to
// empty (it anchors later sends), the sealed hwm is written by a poll and
// consumed by the ack of that same batch, and the poll's grace rewrite
// keeps the queue alive for exactly the hwm's lifetime. Folding removes
// one write from every poll (grace rewrite + hwm → one write) and one
// from every ack (queue delete/rewrite + hwm delete → one write).
// Readers accept BOTH forms: queues written before the fold are bare
// arrays ([{ envelope, ts }, …]) and drain naturally within their 7-day
// TTL; a bare array parses with hwm = null, and handleSealedAck still
// consults the legacy :hwm slot in that case (it expires within 5
// minutes of the last pre-fold poll, so the fallback is short-lived).
//
// D16 stage 1: the recovery count `rc` rides the same value — how many
// times the send path's read-back found its own envelope missing and
// had to re-append (see handleSealedSend). It exists so the staged
// plan for this queue (measure the recovery's track record; split a
// mailbox into per-envelope keys only where loss is actually observed)
// has something to measure: before this fold the recovery fired — or
// failed — without leaving any trace. handleSealedPoll surfaces the
// count once as `recovered` (the `dropped` pattern) and resets it in
// the grace rewrite it already performs; writers that rewrite the
// value for other reasons (send append, ack) carry the count through.
function parseSealedQueue(raw) {
  const parsed = raw ? safeJsonParse(raw, null) : null;
  if (Array.isArray(parsed)) return { q: parsed, hwm: null, rc: 0 };
  const graceUntil = Number.isFinite(parsed?.graceUntil) ? parsed.graceUntil : undefined;
  if (Array.isArray(parsed?.q) && (graceUntil === undefined || Date.now() < graceUntil)) {
    return { q: parsed.q, hwm: Number.isFinite(parsed.hwm) ? parsed.hwm : null,
      rc: Number.isFinite(parsed.rc) && parsed.rc > 0 ? Math.floor(parsed.rc) : 0, graceUntil };
  }
  return { q: [], hwm: null, rc: 0 };
}
function sealedQueueValue(q, hwm, rc, graceUntil) {
  return JSON.stringify({ q, hwm: Number.isFinite(hwm) ? hwm : null, rc: Number.isFinite(rc) && rc > 0 ? Math.floor(rc) : null, graceUntil });
}

// A scoped confirmation can remove the latest row before a legacy ACK
// arrives. Its high-water mark still applies to the next deposit.
function nextSealedTimestamp(q, hwm, now = Date.now()) {
  const tail = q.at(-1)?.ts;
  return Math.max(now, (hwm ?? 0) + 1, Number.isFinite(tail) ? tail + 1 : 0);
}

// A changed tail may mean a new deposit (no deadline) or a concurrent
// confirmation (existing deadline). Preserve either until the next poll.
function sealedPollDeadline(q, polledTail, ttl, previous) {
  if (polledTail !== undefined && (q.at(-1)?.ackId ?? null) !== polledTail) return previous;
  return Number.isFinite(ttl) ? Date.now() + Math.max(ttl, 0) * 1000 : undefined;
}

// KV enforces a 60-second minimum. The value carries the exact deadline
// too, so even a late partial ACK cannot extend the grace.
function sealedTtl(graceUntil) {
  return graceUntil === undefined ? TTL.WEEK : Math.max(TTL.MIN, Math.ceil((graceUntil - Date.now()) / 1000));
}

function validAckIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 100 &&
    ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id));
}

// Pre-upgrade rows need a stable identifier even when two polls overlap.
// Include the ciphertext because legacy timestamps need not be unique.
function sealedAckId(key, row) {
  return row.ackId ?? sha256Short(JSON.stringify([key, row.ts, row.envelope]));
}

async function confirmSealed(raw, key, ackIds, readLegacyHwm) {
  const { q, hwm, rc, graceUntil } = parseSealedQueue(raw);
  // Only a validated legacy request reaches the null case. Old arrays
  // may have a separate :hwm slot. Retire it after the queue write succeeds.
  if (ackIds === null) {
    if (!q.length || hwm === 0) return { kept: q.length };
    const mark = hwm ?? parseInt(await readLegacyHwm(), 10);
    // Backward compatibility with pre-HWM clients.
    if (!Number.isFinite(mark)) return { kept: 0, value: null };
    const remaining = q.filter(row => Number.isFinite(row?.ts) && row.ts > mark);
    const kept = remaining.length;
    // Zero marks the legacy poll consumed, so its retry cannot full-delete.
    const value = kept || rc ? sealedQueueValue(remaining, 0, rc, graceUntil) : null;
    return { kept, value, graceUntil, clearHwm: hwm === null };
  }
  const ids = new Set(ackIds);
  const keys = await Promise.all(q.map(row => sealedAckId(key, row)));
  const remaining = q.filter((_, i) => !ids.has(keys[i]));
  const kept = remaining.length;
  if (kept === q.length) return { kept };
  return { kept, value: kept || rc ? sealedQueueValue(remaining, hwm, rc, graceUntil) : null, graceUntil };
}

// D16 stage 1: how many verified repair rounds handleSealedSend runs
// before it answers STORE_UNCONFIRMED instead of 200. Each round is one
// extra write + read on the send path and only runs when a race was
// actually detected, so the bound costs nothing in the common case;
// two rounds mean a loss must beat the initial write and both repairs.
const SEALED_MAX_REPAIRS = 2;

async function handleSealedSend(body, env, request) {
  const { to, envelope } = body;
  if (!to || !envelope) return json({ error: 'to and envelope required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(to)) return json({ error: 'invalid recipient id', code: 'INVALID_USER_ID' }, 400, request);
  if (typeof envelope !== 'string' || envelope.length > 256 * 1024) return json({ error: 'Envelope too large', code: 'PAYLOAD_TOO_LARGE' }, 400, request);
  // v3.6: In-memory dedup (saves 1 KV read + 1 KV write per sealed send)
  // The key is a hash of the WHOLE envelope (plus length, mirroring
  // handleMsgSend). It used to be the first 32 bytes — but an envelope's
  // head is routing metadata ({"to":…,"ts":…}), not ciphertext, so two
  // DISTINCT messages to the same recipient with equal envelope length
  // collided whenever their timestamps shared a 32-byte prefix (in
  // practice: anything sent within the same ~hour), and the second was
  // silently dropped as a false duplicate while the sender saw ok.
  // Found by the stage-2 step-6 fan-out drill, whose second message to
  // a relay that already held the first one's copy vanished this way.
  // Identical bytes — a retransmission, or the same message's copy on
  // its way to another mailbox — hash identically and still dedup.
  if (!globalThis._sealedDedup) globalThis._sealedDedup = new Map();
  const dedupKey = `${to}:${envelope.length}:${await sha256Short(envelope)}`;
  const prior = globalThis._sealedDedup.get(dedupKey);
  if (prior === true) return json({ ok: true, dedup: true }, 200, request);
  // A racing copy cannot inherit success from a still-pending write.
  // Bound the pending mark in case the originating request is cancelled.
  if (prior?.until > Date.now())
    return json({ error: 'Failed to confirm sealed delivery', code: 'STORE_UNCONFIRMED' }, 500, request);
  const pending = { until: Date.now() + TTL.MIN * 1000 };
  globalThis._sealedDedup.set(dedupKey, pending);
  if (globalThis._sealedDedup.size > 500) { const e = [...globalThis._sealedDedup.entries()]; globalThis._sealedDedup = new Map(e.slice(-200)); }

  const mb = mailboxStore(env, 'sealed', to);
  // Stage-1 step 3: per-mailbox deposit frequency gate. Deposits to a
  // sealed mailbox are unauthenticated by design (that is what sealed
  // sender means), so the per-IP router limit was the only frequency
  // control — and it does nothing against a flood aimed at ONE
  // recipient from many IPs, which churns the victim's 100-entry queue
  // (evicting undelivered mail, counted in `dropped` but lost) and
  // burns the mailbox's storage writes. checkDeposit enforces
  // DEPOSIT_LIMIT inside the recipient's DO; on the KV backend it is a
  // documented no-op (enforcement arrives with MAILBOX_BACKEND=do).
  // The fair-use usage quota (USAGE_QUOTA, docs/COST_MODEL.md §10)
  // rides the same check: same op, same fail-open, same no-op on KV.
  const gate = await mb.checkDeposit();
  if (!gate.ok) {
    // Un-mark the dedup key (set above) before answering 429: the
    // envelope was NOT stored, so a client retry must not be swallowed
    // as a duplicate — the same rule the STORE_FAILED path below
    // already follows.
    if (globalThis._sealedDedup.get(dedupKey) === pending) globalThis._sealedDedup.delete(dedupKey);
    if (gate.quotaExceeded) {
      // A quota denial is NOT a rate limit, and the body says so with
      // a distinct code: "slow down" (MAILBOX_RATE_LIMITED) is wrong
      // advice for "this mailbox has spent the relay's free frame
      // until the window resets". quotaScope/quotaLimit/retryAfter
      // give clients what they need to say that honestly — and the
      // recipient stays reachable over P2P and via their home relay,
      // which this relay's budget does not govern. Nothing was
      // stored, so nothing is lost: the sender's outbox keeps the
      // message and a later retry is judged afresh.
      return json({ error: 'Mailbox usage quota exceeded', code: 'USAGE_QUOTA_EXCEEDED', quotaScope: gate.quotaScope, quotaLimit: gate.quotaLimit, retryAfter: gate.retryAfterSec }, 429, request);
    }
    return json({ error: 'Mailbox deposit rate limited', code: 'MAILBOX_RATE_LIMITED', retryAfter: gate.retryAfterSec }, 429, request);
  }
  // D16 stage 2: the append is ONE store op now. The strictly-
  // increasing ts guarantee (handleSealedAck filters on `m.ts > hwm`,
  // so a same-millisecond entry would be acked away unpolled), the
  // caps and the dropped accounting all live inside it: on the DO
  // backend they run in the recipient's serialized mailbox core —
  // dedup included — and the append is exactly-once; on KV the store
  // method carries the stage-1 verified recovery (see its comment)
  // and reports `unconfirmed` when the envelope cannot be seen after
  // every repair round. SECURITY.md states the two tiers.
  const appended = await mb.appendQueue({ envelope }, TTL.WEEK);
  if (!appended.ok) {
    // Un-mark the dedup key on a failed store (set before this write):
    // otherwise the client's retry of the identical envelope is
    // swallowed as a duplicate and lost on the "reliable" sealed path.
    if (globalThis._sealedDedup.get(dedupKey) === pending) globalThis._sealedDedup.delete(dedupKey);
    if (appended.unconfirmed) {
      return json({ error: 'Failed to confirm sealed delivery', code: 'STORE_UNCONFIRMED' }, 500, request);
    }
    return json({ error: 'Failed to store sealed message', code: 'STORE_FAILED' }, 500, request);
  }
  if (globalThis._sealedDedup.get(dedupKey) === pending) globalThis._sealedDedup.set(dedupKey, true);
  sendPushToUser(to, { title: 'Breeze', body: 'New message', tag: 'breeze-sealed', contactId: to }, env).catch(() => {});
  return json({ ok: true, ack: Date.now() }, 200, request);
}

async function handleSealedPoll(body, env, request) {
  const { id } = body;
  if (!id) return json({ error: 'id required', code: 'MISSING_ID' }, 400, request);
  if (!validateUserId(id)) return json({ error: 'invalid id', code: 'INVALID_ID' }, 400, request);
  const authErr = await checkQueueAuth(body, env, request, 'sealed-poll');
  if (authErr) return authErr;
  const mb = mailboxStore(env, 'sealed', id);
  const signalInfo = {};
  const data = await mb.readQueue(mailboxWsEnabled(env) ? sigGen => { signalInfo.sigGen = sigGen; } : undefined);
  if (!data) return json({ messages: [], ...signalInfo }, 200, request);
  const { q: messages, hwm: prevHwm, rc: prevRc } = parseSealedQueue(data);
  const scoped = body.ackMode === 'ids';
  // v3.6: Grace period — set short TTL instead of immediate delete
  // If client crashes after poll but before processing, messages survive 5 min
  // Client-side _replayCache + IDB dedup prevents re-rendering on re-poll.
  // D31: for legacy polls the grace rewrite also records the high-water mark
  // INSIDE the queue value, so the later ACK clears ONLY what was actually
  // polled — one write instead of the previous grace + hwm pair. (The mark
  // exists because handleSealedAck once blind-deleted the whole queue, and
  // any envelope appended in the poll→ack window was destroyed undelivered.)
  // D16 stage 1: the same rewrite resets the recovery count, which this
  // poll surfaces once — the reset rides a write that already happens.
  // S08 / D16 stage 2: the rewrite is now ONE store op (claimPoll) that
  // also RETURNS the count it reset. The handler-side sequence it
  // replaces (read rc above → rewrite with rc=0 → surface the pre-read
  // count) was not atomic: two racing polls could both read rc > 0
  // before either reset landed and surface the same recoveries twice,
  // and it only ran when messages were present — an empty poll
  // re-surfaced the same count on every poll until a message arrived
  // (the ack carries rc forward, so q-empty + rc>0 is a real state).
  // The claim therefore also runs when only a count is pending. On
  // the DO backend the op is serialized (exactly one claim wins); on
  // KV it is the same read-modify-write shape as before, best-effort
  // like every KV mutation (SECURITY.md states the tiers). A failed
  // claim (null) surfaces nothing: the count stays stored and a
  // later poll claims it then. Idle polls (no messages, no count)
  // stay write-free, as before.
  let recoveredClaimed = 0;
  if (messages.length > 0 || prevRc > 0) {
    // A scoped poll must not advance an older client's pending ACK.
    let hwm = scoped ? 0 : prevHwm;
    if (!scoped) {
      for (const m of messages) if (Number.isFinite(m?.ts) && m.ts > hwm) hwm = m.ts;
    }
    const tail = messages.at(-1)?.ackId ?? null;
    const claimed = await mb.claimPoll(hwm, TTL.MIN * 5, tail, data);
    // Old clients cannot echo IDs. Without a saved boundary, their ACK
    // could clear a deposit that arrives after this poll.
    if (claimed === null && !scoped && messages.length)
      return json({ error: 'Failed to record delivery boundary', code: 'POLL_FAILED' }, 503, request);
    if (typeof claimed === 'number') recoveredClaimed = claimed;
  }
  // Surface queue-overflow losses once, then reset the counter (see handleSealedSend).
  const droppedStr = await mb.readDropped();
  const dropped = parseInt(droppedStr || '0') || 0;
  if (dropped > 0) await mb.deleteDropped();
  const rows = scoped
    ? await Promise.all(messages.map(async row => ({ ...row, ackId: await sealedAckId(mb.queueKey, row) })))
    : messages.map(({ envelope, ts }) => ({ envelope, ts }));
  return json({
    messages: rows, ...(scoped ? { ackMode: 'ids' } : {}),
    ...(dropped > 0 ? { dropped } : {}),
    ...(recoveredClaimed > 0 ? { recovered: recoveredClaimed } : {}), ...signalInfo,
  }, 200, request);
}

// v3.6: Sealed ACK — client confirms processing, worker deletes messages
async function handleSealedAck(body, env, request) {
  const { id } = body;
  if (!id || typeof id !== 'string') return json({ error: 'id required', code: 'MISSING_ID' }, 400, request);
  if (!validateUserId(id)) return json({ error: 'invalid id', code: 'INVALID_ID' }, 400, request);
  const scoped = body.ackMode !== undefined || body.ackIds !== undefined;
  if (scoped && (body.ackMode !== 'ids' || !validAckIds(body.ackIds)))
    return json({ error: 'Invalid receipt IDs', code: 'INVALID_FIELD' }, 400, request);
  const authErr = await checkQueueAuth(body, env, request, 'sealed-ack');
  if (authErr) return authErr;
  const mb = mailboxStore(env, 'sealed', id);
  const kept = await mb.acknowledge(scoped ? body.ackIds : null).catch(() => null);
  if (kept === null) return json({ error: 'Failed to confirm delivery', code: 'ACK_FAILED' }, 500, request);
  return json({ ok: true, kept }, 200, request);
}

// ============================================================
// ENCRYPTED CLOUD BACKUP (opt-in per deployment)
//
// Stores an E2E encrypted backup blob in KV. The relay cannot
// decrypt it — only the user's passphrase can.
//
// Data principle (owner decision, 2026-11-14): the creator
// holds no user data. A backup blob is user data at rest on the
// operator's storage (format v2 carries the identity's key
// material, encrypted), so this relay stores NONE by default:
// both endpoints refuse with BACKUP_DISABLED unless the
// operator explicitly opts in with BACKUP_STORAGE_ENABLED=true.
// The intended opt-in deployments are relays an operator runs
// for their OWN accounts (self-hosting); the shared default
// relay never enables it. Clients surface BACKUP_DISABLED
// honestly ("this relay does not store backups") and keep the
// file export and own-relay paths available. Already-stored
// blobs are untouched by the gate: they decay on their 90-day
// TTL or are erased by account deletion, and the opt-in
// re-enables serving them.
// ============================================================

async function handleBackupUpload(body, env, request) {
  if (env.BACKUP_STORAGE_ENABLED !== 'true') return json({ error: 'This relay does not store backups', code: 'BACKUP_DISABLED' }, 403, request);
  const { userId, backup, ts, sig } = body;
  if (!userId || !backup) return json({ error: 'userId and backup required', code: 'MISSING_FIELDS' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);
  if (typeof backup !== 'string') return json({ error: 'backup must be a string', code: 'INVALID_FIELD' }, 400, request);

  // Ed25519 auth: callers include { ts, sig } to prove ownership of the
  // account's identity key before overwriting the backup. Both fields must be
  // present or both absent. Unsigned requests are REJECTED BY DEFAULT (same
  // pattern as PREKEY_REQUIRE_AUTH / PRESENCE_REQUIRE_AUTH): without a
  // signature, knowing a userId is enough to overwrite that user's encrypted
  // backup blob. The current client always signs (src/app/backup.js), so the
  // only way back to unsigned acceptance is the operator's explicit opt-out
  // BACKUP_REQUIRE_AUTH=false (e.g. a client migration window), and every
  // acceptance under it is logged below.
  const hasSig = ts !== undefined || sig !== undefined;
  if (hasSig) {
    if (ts === undefined || sig === undefined)
      return json({ error: 'ts and sig must both be provided together', code: 'PARTIAL_AUTH' }, 400, request);
    if (typeof sig !== 'string' || sig.length > 500)
      return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
    if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
      return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
    const data = await kvGet(env, `prekey:${userId}`);
    const bundle = data ? safeJsonParse(data) : null;
    if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
      return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
    const challenge = `breeze-backup-upload:${userId}:${ts}`;
    const ok = await verifyEd25519(bundle.edIdentityKey, btoa(challenge), sig);
    if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
  } else if (env.BACKUP_REQUIRE_AUTH !== 'false') {
    return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
  } else {
    console.warn('[auth] deprecated unsigned backup upload accepted under BACKUP_REQUIRE_AUTH=false — unsigned requests are rejected by default; set the flag only during a client migration window');
  }

  // Store (max 5MB per backup)
  if (backup.length > 5 * 1024 * 1024) return json({ error: 'Backup too large', code: 'PAYLOAD_TOO_LARGE' }, 413, request);
  const backupSaved = await kvPut(env, `backup:${userId}`, backup, { expirationTtl: TTL.QUARTER }); // 90 day retention
  if (!backupSaved) return json({ error: 'Failed to store backup', code: 'STORE_FAILED' }, 500, request);
  // Tell the client WHEN this backup dies. The relay deletes it 90 days after the last
  // upload and nothing refreshes it, so a user who "made a backup" a year ago has no backup
  // — while SECURITY.md tells multi-device users a backup is their recovery path for root
  // loss. Silent expiry of a safety net is the failure users can least afford to discover
  // late (Socratic lifecycle lens); disclosure is the honest minimum.
  return json({ ok: true, size: backup.length, authenticated: hasSig, expiresAt: Date.now() + TTL.QUARTER * 1000 }, 200, request);
}

async function handleBackupDownload(body, env, request) {
  if (env.BACKUP_STORAGE_ENABLED !== 'true') return json({ error: 'This relay does not store backups', code: 'BACKUP_DISABLED' }, 403, request);
  const { userId, ts, sig } = body;
  if (!userId) return json({ error: 'userId required', code: 'MISSING_USER_ID' }, 400, request);
  if (!validateUserId(userId)) return json({ error: 'invalid userId', code: 'INVALID_USER_ID' }, 400, request);

  // Ed25519 auth: callers include { ts, sig } to prove ownership before
  // retrieving the backup. Both fields must be present or both absent.
  // Unsigned requests are REJECTED BY DEFAULT (same pattern as
  // PREKEY_REQUIRE_AUTH / PRESENCE_REQUIRE_AUTH, etc.): without a signature,
  // knowing a userId is enough to download the encrypted blob and brute-force
  // the passphrase offline. The current client always signs
  // (src/app/backup.js); the only way back to unsigned acceptance is the
  // operator's explicit opt-out BACKUP_REQUIRE_AUTH=false, logged below.
  const hasSig = ts !== undefined || sig !== undefined;
  if (hasSig) {
    if (ts === undefined || sig === undefined)
      return json({ error: 'ts and sig must both be provided together', code: 'PARTIAL_AUTH' }, 400, request);
    if (typeof sig !== 'string' || sig.length > 500)
      return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
    if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
      return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
    const data = await kvGet(env, `prekey:${userId}`);
    const bundle = data ? safeJsonParse(data) : null;
    if (!bundle || typeof bundle.edIdentityKey !== 'string' || !bundle.edIdentityKey)
      return json({ error: 'No registered identity key', code: 'NO_IDENTITY_KEY' }, 403, request);
    const challenge = `breeze-backup-download:${userId}:${ts}`;
    const ok = await verifyEd25519(bundle.edIdentityKey, btoa(challenge), sig);
    if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
  } else if (env.BACKUP_REQUIRE_AUTH !== 'false') {
    return json({ error: 'Authentication required', code: 'AUTH_REQUIRED' }, 403, request);
  } else {
    console.warn('[auth] deprecated unsigned backup download accepted under BACKUP_REQUIRE_AUTH=false — unsigned requests are rejected by default; set the flag only during a client migration window');
  }

  const backup = await kvGet(env, `backup:${userId}`);
  if (!backup) return json({ error: 'No backup found', code: 'NOT_FOUND' }, 404, request);
  // Touch-on-read (D15): a VERIFIED download renews the 90-day retention
  // window, so a backup that is actively used as a recovery path cannot
  // silently lapse the way a write-only one can — the same renewal the
  // alias path applies on heartbeat. Content-identical rewrite (only the
  // expiry moves), and unsigned downloads under the BACKUP_REQUIRE_AUTH=false
  // opt-out do NOT renew: renewal is an owner's privilege, never something
  // a stranger holding a userId can trigger. Best-effort — the download
  // itself has already succeeded.
  if (hasSig) await kvPut(env, `backup:${userId}`, backup, { expirationTtl: TTL.QUARTER });
  return json({ backup, authenticated: hasSig }, 200, request);
}

// ============================================================
// SIMPLE-MODE BACKUP (recovery plan step 4 — the third recovery mode)
//
// The account-linked simple mode: the encrypted backup (same format-v2
// payload, same envelope as the cloud backup above) lives ONLY on the
// user's own placement, addressed by a LOCATOR the client derives from
// the recovery account name + recovery passphrase (PBKDF2-HMAC-SHA256,
// 600k iterations, then HMAC — CRYPTO-SPEC §2c). That derivation is
// the cold-recovery fix for §1.6 defect 1 of the recovery plan:
//
//   - The OWNER can fetch cold: a fresh install recomputes the locator
//     from the two things the person remembers (account name +
//     passphrase) — no live identity, no lost key, nothing to sign with.
//   - A STRANGER cannot fetch at all: without the passphrase the slot
//     cannot even be NAMED. The legacy path serves the blob to anyone
//     presenting a userId (itself derivable from a public key) unless
//     the operator set BACKUP_REQUIRE_AUTH; here there is no
//     unauthenticated fetch to switch off — the endpoint takes only a
//     locator, and a wrong passphrase derives a different locator and
//     meets the same 404 as a nonexistent account (no oracle for
//     which of the two was wrong). The blob itself stays encrypted
//     under the passphrase, domain-separated from the locator key.
//
// Upload and delete are owner operations and ARE authenticated, with
// the account's Ed25519 signing key — mandatory from day one, not an
// operator flag: the first upload binds the slot to the signing pub
// it presents (TOFU, the same trust shape as contacts), and every
// later overwrite or erasure must sign with that key, so learning a
// locator (e.g. from a relay database) is not enough to destroy or
// replace someone's recovery net. Storage stays behind the same
// BACKUP_STORAGE_ENABLED opt-in as the legacy backup: the creator's
// default relay stores none of this either.
// ============================================================

const SIMPLE_LOCATOR_RE = /^[A-Za-z0-9+/]{43}=$/; // base64 of a 32-byte HMAC

function _validLocator(v) { return typeof v === 'string' && SIMPLE_LOCATOR_RE.test(v); }
function _validSigningPub(v) {
  if (typeof v !== 'string' || v.length !== 44) return false;
  try { return b64ToBytes(v).length === 32; } catch { return false; }
}

// Shared upload/delete authentication: a fresh timestamp plus an
// Ed25519 signature over the operation challenge, verified against
// the slot's bound owner pub. Returns an error Response, or null
// when the caller is authenticated as `ownerPub`. The challenge
// templates are written literally at the two call sites (not
// composed here) so the client↔worker template parity gate
// (tests/auth-parity.test.js) sees the exact shapes the client signs.
async function _simpleOwnerAuth(body, challenge, ownerPub, request) {
  const { ts, sig } = body;
  if (typeof sig !== 'string' || sig.length > 500)
    return json({ error: 'invalid sig', code: 'INVALID_FIELD' }, 400, request);
  if (typeof ts !== 'number' || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIMEOUT_MS.REQ_TS)
    return json({ error: 'timestamp out of range', code: 'INVALID_TIMESTAMP' }, 400, request);
  const ok = await verifyEd25519(ownerPub, btoa(challenge), sig);
  if (!ok) return json({ error: 'Invalid signature', code: 'SIG_INVALID' }, 403, request);
  return null;
}

async function handleBackupSimpleUpload(body, env, request) {
  if (env.BACKUP_STORAGE_ENABLED !== 'true') return json({ error: 'This relay does not store backups', code: 'BACKUP_DISABLED' }, 403, request);
  const { locator, backup, pub } = body;
  if (!locator || !backup || !pub) return json({ error: 'locator, backup and pub required', code: 'MISSING_FIELDS' }, 400, request);
  if (!_validLocator(locator)) return json({ error: 'invalid locator', code: 'INVALID_FIELD' }, 400, request);
  if (!_validSigningPub(pub)) return json({ error: 'invalid pub', code: 'INVALID_FIELD' }, 400, request);
  if (typeof backup !== 'string') return json({ error: 'backup must be a string', code: 'INVALID_FIELD' }, 400, request);
  if (backup.length > 5 * 1024 * 1024) return json({ error: 'Backup too large', code: 'PAYLOAD_TOO_LARGE' }, 413, request);

  const existing = safeJsonParse(await kvGet(env, `sbackup:${locator}`));
  // A bound slot answers only to its owner; a fresh slot binds to the
  // pub the (signature-proven) uploader presents.
  const ownerPub = existing?.pub || pub;
  const authErr = await _simpleOwnerAuth(body, `breeze-backup-simple-upload:${locator}:${body.ts}`, ownerPub, request);
  if (authErr) return authErr;

  const saved = await kvPut(env, `sbackup:${locator}`, JSON.stringify({ backup, pub: ownerPub, updatedAt: Date.now() }), { expirationTtl: TTL.QUARTER }); // 90 day retention, same class as backup:{userId}
  if (!saved) return json({ error: 'Failed to store backup', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true, size: backup.length, expiresAt: Date.now() + TTL.QUARTER * 1000 }, 200, request);
}

async function handleBackupSimpleDownload(body, env, request) {
  if (env.BACKUP_STORAGE_ENABLED !== 'true') return json({ error: 'This relay does not store backups', code: 'BACKUP_DISABLED' }, 403, request);
  const { locator } = body;
  if (!locator) return json({ error: 'locator required', code: 'MISSING_FIELDS' }, 400, request);
  if (!_validLocator(locator)) return json({ error: 'invalid locator', code: 'INVALID_FIELD' }, 400, request);
  // No signature, by design: the locator IS the capability (knowledge
  // of the passphrase, made unguessable by the 600k-iteration KDF).
  // The owner's pub rides along so the client can bind the restored
  // signing record to the key that owns the slot (defence in depth —
  // the GCM envelope already refuses a swapped blob).
  const raw = await kvGet(env, `sbackup:${locator}`);
  const rec = safeJsonParse(raw);
  if (!rec || typeof rec.backup !== 'string') return json({ error: 'No backup found', code: 'NOT_FOUND' }, 404, request);
  // Touch-on-read (D15): presenting the locator IS the authentication in
  // this mode, so a successful download renews the 90-day retention window
  // exactly like the signed legacy path. Content-identical rewrite (the
  // raw stored bytes go back untouched; only the expiry moves).
  // Best-effort — the download itself has already succeeded.
  await kvPut(env, `sbackup:${locator}`, raw, { expirationTtl: TTL.QUARTER });
  return json({ backup: rec.backup, pub: rec.pub || null }, 200, request);
}

async function handleBackupSimpleDelete(body, env, request) {
  if (env.BACKUP_STORAGE_ENABLED !== 'true') return json({ error: 'This relay does not store backups', code: 'BACKUP_DISABLED' }, 403, request);
  const { locator } = body;
  if (!locator) return json({ error: 'locator required', code: 'MISSING_FIELDS' }, 400, request);
  if (!_validLocator(locator)) return json({ error: 'invalid locator', code: 'INVALID_FIELD' }, 400, request);
  const existing = safeJsonParse(await kvGet(env, `sbackup:${locator}`));
  if (!existing) return json({ ok: true }, 200, request); // idempotent: nothing to erase
  const authErr = await _simpleOwnerAuth(body, `breeze-backup-simple-delete:${locator}:${body.ts}`, existing.pub, request);
  if (authErr) return authErr;
  const deleted = await kvDel(env, `sbackup:${locator}`);
  if (!deleted) return json({ error: 'Failed to delete backup', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true }, 200, request);
}

// ═══════════════════════════════════════════════════════════
// DEAD DROP — One-time encrypted secret sharing
// Strategy: Primary SEO/viral acquisition tool
// Client encrypts with random key → key goes in URL fragment (never sent to server)
// Server stores ciphertext → single read → auto-delete
// ═══════════════════════════════════════════════════════════
async function handleDropCreate(body, env, request) {
  const { ct, ttl } = body;
  let id = body.id;
  // Server-generated IDs eliminate the check-then-set collision race entirely.
  // Client-provided IDs are accepted for backward compatibility (e.g. existing clients).
  if (id !== undefined) {
    // Minimum 16 chars prevents predictable/enumerable custom IDs (e.g. "drop-1").
    // The client always sends 24-char random IDs; existing integrations are unaffected.
    if (typeof id !== 'string' || id.length < 16 || id.length > 64 || !/^[A-Za-z0-9_\-.]+$/.test(id))
      return json({ error: 'invalid id (16-64 alphanumeric/_/./- chars)', code: 'INVALID_ID' }, 400, request);
  } else {
    id = crypto.randomUUID().replace(/-/g, '');
  }
  if (!ct) return json({ error: 'ct required', code: 'MISSING_FIELDS' }, 400, request);
  if (typeof ct !== 'string' || ct.length > 100000) return json({ error: 'ct too large (max 100KB)', code: 'PAYLOAD_TOO_LARGE' }, 400, request);
  const ttlSec = Math.min(Math.max(parseInt(ttl) || TTL.DAY, TTL.MIN * 5), TTL.WEEK); // 5min - 7days, default 24h
  const key = `drop:${id}`;
  const existing = await kvGet(env, key);
  if (existing) return json({ error: 'id collision', code: 'COLLISION' }, 409, request);
  const stored = await kvPut(env, key, JSON.stringify({ ct, createdAt: Date.now() }), { expirationTtl: ttlSec });
  if (!stored) return json({ error: 'Failed to store drop', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true, id, ttl: ttlSec }, 200, request);
}

async function handleDropRead(body, env, request) {
  const { id } = body;
  if (!id || typeof id !== 'string' || id.length < 16 || id.length > 64 || !/^[A-Za-z0-9_\-.]+$/.test(id)) return json({ error: 'invalid id', code: 'INVALID_ID' }, 400, request);
  const key = `drop:${id}`;
  const raw = await kvGet(env, key);
  if (!raw) return json({ error: 'Not found or already read', code: 'NOT_FOUND' }, 404, request);
  const data = safeJsonParse(raw);
  if (!data) return json({ error: 'Not found or already read', code: 'NOT_FOUND' }, 404, request);
  // One-time read: delete BEFORE returning so a KV failure keeps the drop intact
  // for a retry rather than leaking the ciphertext without consuming the slot.
  const consumed = await kvDel(env, key);
  if (!consumed) return json({ error: 'Failed to consume drop', code: 'DEL_FAILED' }, 500, request);
  return json({ ct: data.ct, createdAt: data.createdAt }, 200, request);
}

// SSRF host/scheme blocklist (RFC 1918, loopback, link-local, cloud metadata).
// Returns true when the given parsed URL must NOT be fetched. Shared by the initial
// OGP request AND every redirect hop — validating only the initial URL is a bypass:
// a public URL can 302-redirect to http://169.254.169.254/ (metadata) or an internal
// host, and `redirect: 'follow'` would chase it past the guard.
const CF_PROXY_ALLOWLIST = Object.freeze([
  { method: 'GET',  re: /^\/user\/tokens\/verify$/ },
  { method: 'GET',  re: /^\/accounts$/ },
  { method: 'GET',  re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/storage\/kv\/namespaces$/ },
  { method: 'POST', re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/storage\/kv\/namespaces$/ },
  { method: 'PUT',  re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/workers\/scripts\/breeze$/ },
  { method: 'POST', re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/workers\/scripts\/breeze\/subdomain$/ },
  { method: 'GET',  re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/workers\/subdomain$/ },
  { method: 'PUT',  re: /^\/accounts\/[a-zA-Z0-9_-]{1,64}\/workers\/subdomain$/ },
]);

// cf-proxy body cap, applied to BOTH the forwarded request and the upstream
// response. Grounding: the only large legitimate payload on this route is
// the Worker script upload (PUT .../workers/scripts/breeze) — the client
// sends the bundled worker source as multipart form data, and that source
// is this file itself (~340KB today) plus a small metadata part. Every
// other allowlisted call (token verify, account/KV lists, subdomain) is
// small JSON in both directions. 1 MiB leaves ~3x headroom over today's
// upload while keeping per-request memory bounded on a route whose only
// local auth check is the Bearer <redacted>'s shape (the 30/min/IP limit
// above still applies).
const CF_PROXY_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

// Read a Request/Response body as an ArrayBuffer, returning null when it
// exceeds cap bytes. Streams chunk by chunk and cancels on overflow, so an
// oversized (or Content-Length-lying) body is never fully buffered.
async function readBodyCapped(res, cap) {
  const stream = res?.body;
  if (!stream || typeof stream.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    return buf.byteLength > cap ? null : buf;
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      try { await reader.cancel(); } catch { /* best effort */ }
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out.buffer;
}

async function handleCloudflareProxy(request, url) {
  const cfPath = url.pathname.slice('/api/cf-proxy'.length);
  const method = (request.method || 'GET').toUpperCase();
  if (!CF_PROXY_ALLOWLIST.some(r => r.method === method && r.re.test(cfPath))) {
    return json({ success: false, errors: [{ message: 'Path not allowed' }], messages: [], result: null }, 403, request);
  }
  const auth = request.headers.get('Authorization') || '';
  if (!/^Bearer\s+\S+/.test(auth)) {
    return json({ success: false, errors: [{ message: 'Authorization Bearer token required' }], messages: [], result: null }, 401, request);
  }
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const minute = Math.floor(Date.now() / 60000);
  const rlMap = (globalThis._rateLimitMap ||= new Map());
  const rlKey = `${ip}:/api/cf-proxy:${minute}`;
  const count = (rlMap.get(rlKey) || 0) + 1;
  rlMap.set(rlKey, count);
  if (count > 30) {
    return json({ success: false, errors: [{ message: 'Too many requests' }], messages: [], result: null }, 429, request);
  }
  let safeQuery = '';
  const page = url.searchParams.get('page');
  if (page && /^\d{1,5}$/.test(page) && method === 'GET' && cfPath.endsWith('/storage/kv/namespaces')) {
    safeQuery = '?page=' + page;
  }
  const headers = { Authorization: auth };
  const ct = request.headers.get('Content-Type');
  if (ct && (method === 'POST' || method === 'PUT')) headers['Content-Type'] = ct;
  const init = { method, headers };
  if (method === 'POST' || method === 'PUT') {
    // Cap BEFORE forwarding: reject on a truthful Content-Length without
    // reading, and stream-cap the actual read for omitted/lying headers.
    const reqLen = parseInt(request.headers.get('Content-Length') || '0', 10);
    if (Number.isFinite(reqLen) && reqLen > CF_PROXY_MAX_BODY_BYTES) {
      return json({ success: false, errors: [{ message: 'Request body too large' }], messages: [], result: null }, 413, request);
    }
    const reqBody = await readBodyCapped(request, CF_PROXY_MAX_BODY_BYTES);
    if (reqBody === null) {
      return json({ success: false, errors: [{ message: 'Request body too large' }], messages: [], result: null }, 413, request);
    }
    init.body = reqBody;
  }
  let upstream;
  try {
    upstream = await fetchWithTimeout('https://api.cloudflare.com/client/v4' + cfPath + safeQuery, init, 25000);
  } catch (e) {
    return json({ success: false, errors: [{ message: e?.message || 'Upstream Cloudflare API error' }], messages: [], result: null }, 502, request);
  }
  const upLen = parseInt(upstream.headers.get('Content-Length') || '0', 10);
  if (Number.isFinite(upLen) && upLen > CF_PROXY_MAX_BODY_BYTES) {
    return json({ success: false, errors: [{ message: 'Upstream response too large' }], messages: [], result: null }, 502, request);
  }
  const body = await readBodyCapped(upstream, CF_PROXY_MAX_BODY_BYTES);
  if (body === null) {
    return json({ success: false, errors: [{ message: 'Upstream response too large' }], messages: [], result: null }, 502, request);
  }
  const outHeaders = {
    ...corsHeaders(request),
    'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
    'Cache-Control': 'no-store',
  };
  return new Response(body, { status: upstream.status, headers: outHeaders });
}

function json(data, status, request, _rid) {
  // v3.3: Auto-inject reqId into error responses for enterprise traceability
  if (status >= 400 && _rid && !data.reqId) data.reqId = _rid;
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Vary': 'Origin',
      ...corsHeaders(request),
    },
  });
}

// Deprecation signal for the legacy plain relay path (see the PLAIN RELAY PATH
// note above handleMsgSend). The router wraps both plain-path routes with
// this so EVERY response — success, error, even the 410 from
// PLAIN_PATH_DISABLED — announces the path's status, per RFC 8594's
// Deprecation header. Rebuilt via `new Response(res.body, res)` because a
// constructed response's headers are the safe, portable mutation path.
function plainDeprecated(res) {
  const r = new Response(res.body, res);
  r.headers.set('Deprecation', 'true');
  return r;
}


// ==== Operator billing (monetization gateway, phase 1, 2026-11-27) ====
// An operator may charge for their own relay. The relay never touches
// money or card data: the operator's payment gateway (Stripe or any
// HMAC-webhook provider, on the OPERATOR's account) collects payment
// and notifies this worker; the worker issues a time-boxed PASS the
// client presents on cost-creating operations. The app author is never
// in the money flow. Design: Breeze-マネタイズゲートウェイ設計-2026-11-27,
// decisions/2026-11-27-breeze-billing-pass.md (JEV 002).
// Operator env:
//   BILLING_ENABLED=true     — turn the pass gate on
//   BILLING_WEBHOOK_SECRET   — the gateway's webhook signing secret
//   BILLING_CHECKOUT_URL     — the operator's payment page (https only;
//                              advertised in /api/health)
//   BILLING_PASS_DAYS        — pass lifetime in days (default 30, 1..366)
//   BILLING_OPERATOR_TOKEN   — operator credential for /api/billing/revoke
const BILLING_GATED_PATHS = new Set([
  '/api/prekey/upload', '/api/alias/set', '/api/sealed/send', '/api/msg/send',
  '/api/group/create', '/api/group/join', '/api/backup/upload',
  '/api/push/subscribe', '/api/drop/create',
]);
function billingEnabled(env) { return !!env && env.BILLING_ENABLED === 'true'; }
function billingCheckoutUrl(env) {
  const u = env && env.BILLING_CHECKOUT_URL;
  return (typeof u === 'string' && u.startsWith('https://')) ? u : null;
}
function billingPassDays(env) {
  const n = parseInt(env && env.BILLING_PASS_DAYS, 10);
  return Number.isFinite(n) ? Math.min(366, Math.max(1, n)) : 30;
}
function timingSafeEqStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function hmacSha256Hex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Webhook signature check over the RAW body. Stripe-Signature
// (t=...,v1=..., HMAC over "t.body", 5-minute tolerance) when present,
// otherwise the generic x-breeze-signature (hex HMAC over the body).
// Fails closed: billing on but no secret configured is a rejection.
async function verifyBillingWebhookSignature(env, request, bodyText) {
  const secret = env.BILLING_WEBHOOK_SECRET;
  if (!secret) return false;
  const stripe = request.headers.get('stripe-signature');
  if (stripe) {
    let t = null; const v1s = [];
    for (const part of stripe.split(',')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim(); const v = part.slice(i + 1).trim();
      if (k === 't') t = v; else if (k === 'v1') v1s.push(v);
    }
    if (!t || v1s.length === 0) return false;
    const ts = parseInt(t, 10);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
    const expected = await hmacSha256Hex(secret, `${t}.${bodyText}`);
    return v1s.some((v) => timingSafeEqStr(expected, v));
  }
  const generic = request.headers.get('x-breeze-signature');
  if (generic) {
    const expected = await hmacSha256Hex(secret, bodyText);
    return timingSafeEqStr(expected, generic.toLowerCase());
  }
  return false;
}
function newBillingPassToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return 'bzpass_' + Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function issueBillingPass(env, paymentRef, days) {
  const token = newBillingPassToken();
  const hash = await sha256Hex(token);
  const now = Date.now();
  const rec = { expiresAt: now + days * TTL.DAY * 1000, boundTo: null, paymentRef: paymentRef || null, createdAt: now };
  const passSaved = await kvPut(env, `billing:pass:${hash}`, JSON.stringify(rec));
  if (!passSaved) return null;
  if (paymentRef) {
    const byrefSaved = await kvPut(env, `billing:byref:${paymentRef}`, hash);
    // The claim record is the ONLY place the plain token rests: the
    // buyer picks it up once with their payment reference. TTL-bounded
    // and token-free after the claim.
    const claimSaved = await kvPut(env, `billing:claim:${paymentRef}`, JSON.stringify({ token, expiresAt: rec.expiresAt, claimed: false }), { expirationTtl: TTL.DAY * 7 });
    if (!byrefSaved || !claimSaved) return null;
  }
  return { token, expiresAt: rec.expiresAt };
}
async function lookupBillingPass(env, token) {
  if (typeof token !== 'string' || !token.startsWith('bzpass_') || token.length > 128) return null;
  const hash = await sha256Hex(token);
  const raw = await kvGet(env, `billing:pass:${hash}`);
  if (!raw) return null;
  let rec;
  try { rec = JSON.parse(raw); } catch { return null; }
  if (!rec || typeof rec.expiresAt !== 'number' || rec.expiresAt <= Date.now()) return null;
  return { hash, rec };
}
async function revokeBillingPassByRef(env, paymentRef) {
  const hash = await kvGet(env, `billing:byref:${paymentRef}`);
  if (!hash) return false;
  await kvDel(env, `billing:pass:${hash}`);
  await kvDel(env, `billing:byref:${paymentRef}`);
  await kvDel(env, `billing:claim:${paymentRef}`);
  return true;
}
async function handleBillingWebhook(body, env, request, bodyText) {
  if (!billingEnabled(env)) return json({ error: 'Billing is not enabled on this relay', code: 'BILLING_DISABLED' }, 404, request);
  if (!(await verifyBillingWebhookSignature(env, request, bodyText))) {
    return json({ error: 'Invalid webhook signature', code: 'BILLING_BAD_SIGNATURE' }, 401, request);
  }
  const eventId = typeof body.id === 'string' && body.id ? body.id : null;
  if (eventId) {
    if (await kvGet(env, `billing:event:${eventId}`)) return json({ ok: true, deduped: true }, 200, request);
    await kvPut(env, `billing:event:${eventId}`, '1', { expirationTtl: TTL.DAY * 30 });
  }
  const type = typeof body.type === 'string' ? body.type : '';
  const obj = (body.data && typeof body.data === 'object' && body.data.object && typeof body.data.object === 'object') ? body.data.object : {};
  let action = null; let paymentRef = null; let days = billingPassDays(env);
  if (type === 'checkout.session.completed' || type === 'invoice.paid' || type === 'payment_intent.succeeded') {
    action = 'issue'; paymentRef = typeof obj.id === 'string' ? obj.id : null;
  } else if (type === 'charge.refunded') {
    action = 'revoke'; paymentRef = (typeof obj.payment_intent === 'string' && obj.payment_intent) || (typeof obj.id === 'string' ? obj.id : null);
  } else if (type === 'customer.subscription.deleted' || type === 'invoice.payment_failed') {
    action = 'revoke'; paymentRef = typeof obj.id === 'string' ? obj.id : null;
  } else if (type === 'payment.succeeded') {
    action = 'issue'; paymentRef = typeof body.paymentRef === 'string' ? body.paymentRef : null;
    if (Number.isFinite(body.days)) days = Math.min(366, Math.max(1, Math.floor(body.days)));
  } else if (type === 'payment.refunded') {
    action = 'revoke'; paymentRef = typeof body.paymentRef === 'string' ? body.paymentRef : null;
  }
  if (!action || !validPaymentRef(paymentRef)) return json({ ok: true, ignored: true }, 200, request);
  if (action === 'issue') {
    const issued = await issueBillingPass(env, paymentRef, days);
    if (!issued) return json({ error: 'Failed to issue billing pass', code: 'STORE_FAILED' }, 500, request);
    // The caller proved knowledge of the webhook secret, so returning
    // the pass here is safe (for Stripe this response is ignored; the
    // buyer claims the pass with their payment reference instead).
    return json({ ok: true, issued: true, pass: issued.token, expiresAt: issued.expiresAt }, 200, request);
  }
  return json({ ok: true, revoked: await revokeBillingPassByRef(env, paymentRef) }, 200, request);
}
function validPaymentRef(ref) { return typeof ref === 'string' && /^[A-Za-z0-9_\-:.]{1,128}$/.test(ref); }
async function handleBillingClaim(body, env, request) {
  if (!billingEnabled(env)) return json({ error: 'Billing is not enabled on this relay', code: 'BILLING_DISABLED' }, 404, request);
  const ref = typeof body.paymentRef === 'string' ? body.paymentRef : '';
  if (!validPaymentRef(ref)) return json({ error: 'paymentRef required', code: 'INVALID_FIELD' }, 400, request);
  const raw = await kvGet(env, `billing:claim:${ref}`);
  if (!raw) return json({ error: 'No pass is waiting for this payment reference', code: 'PASS_NOT_FOUND' }, 404, request);
  let claim;
  try { claim = JSON.parse(raw); } catch { return json({ error: 'No pass is waiting for this payment reference', code: 'PASS_NOT_FOUND' }, 404, request); }
  if (claim.claimed || !claim.token) return json({ error: 'This pass was already claimed', code: 'PASS_ALREADY_CLAIMED' }, 410, request);
  const token = claim.token;
  const claimedSaved = await kvPut(env, `billing:claim:${ref}`, JSON.stringify({ claimed: true, expiresAt: claim.expiresAt }), { expirationTtl: TTL.DAY });
  if (!claimedSaved) return json({ error: 'Failed to claim billing pass', code: 'STORE_FAILED' }, 500, request);
  return json({ ok: true, pass: token, expiresAt: claim.expiresAt }, 200, request);
}
async function handleBillingCheck(body, env, request) {
  if (!billingEnabled(env)) return json({ ok: true, billing: false }, 200, request);
  const found = await lookupBillingPass(env, body.pass);
  if (!found) return json({ ok: false, code: 'BILLING_PASS_INVALID' }, 200, request);
  return json({ ok: true, expiresAt: found.rec.expiresAt, bound: !!found.rec.boundTo }, 200, request);
}
async function handleBillingRevoke(body, env, request) {
  const expected = env.BILLING_OPERATOR_TOKEN;
  if (!expected) return json({ error: 'Operator token is not configured on this relay', code: 'BILLING_NOT_CONFIGURED' }, 503, request);
  if (!timingSafeEqStr(request.headers.get('x-breeze-operator') || '', expected)) {
    return json({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401, request);
  }
  if (typeof body.pass === 'string' && body.pass) {
    const found = await lookupBillingPass(env, body.pass);
    if (!found) return json({ ok: true, revoked: false }, 200, request);
    await kvDel(env, `billing:pass:${found.hash}`);
    if (found.rec.paymentRef) {
      await kvDel(env, `billing:byref:${found.rec.paymentRef}`);
      await kvDel(env, `billing:claim:${found.rec.paymentRef}`);
    }
    return json({ ok: true, revoked: true }, 200, request);
  }
  if (typeof body.paymentRef === 'string' && body.paymentRef) {
    return json({ ok: true, revoked: await revokeBillingPassByRef(env, body.paymentRef) }, 200, request);
  }
  return json({ error: 'pass or paymentRef required', code: 'INVALID_FIELD' }, 400, request);
}
// The gate: when the operator turned billing on, cost-creating
// operations require a valid pass. Rides the router (one choke point)
// rather than each handler, and fails with an honest 402 + the
// operator's checkout URL so the client can guide the user.
async function billingGate(path, body, env, request) {
  if (!billingEnabled(env) || !BILLING_GATED_PATHS.has(path)) return null;
  const checkoutUrl = billingCheckoutUrl(env);
  const token = (typeof body.pass === 'string' && body.pass) || request.headers.get('x-breeze-pass') || '';
  if (!token) return json({ error: 'This relay requires a billing pass', code: 'BILLING_PASS_REQUIRED', checkoutUrl }, 402, request);
  const found = await lookupBillingPass(env, token);
  if (!found) return json({ error: 'Billing pass is invalid or expired', code: 'BILLING_PASS_INVALID', checkoutUrl }, 402, request);
  const userId = typeof body.userId === 'string' && body.userId ? body.userId : null;
  if (found.rec.boundTo && userId && found.rec.boundTo !== userId) {
    return json({ error: 'Billing pass is bound to another account', code: 'BILLING_PASS_BOUND' }, 403, request);
  }
  if (!found.rec.boundTo && userId) {
    found.rec.boundTo = userId;
    await kvPut(env, `billing:pass:${found.hash}`, JSON.stringify(found.rec));
  }
  return null;
}

async function sha256Short(text) {
  // 16 bytes (32 hex chars) → 2^64 birthday-collision resistance, up from 8 bytes (2^32).
  // KV cache keys are 'ogp:' prefixed; the extra 16 chars are negligible
  // vs. the 512-byte KV key limit and removes the theoretically-breakable 2^32 window.
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

function corsHeaders(request) {
  const origin = request?.headers?.get('Origin') || '';
  const hdrs = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': String(TTL.DAY),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), accelerometer=(), gyroscope=(), magnetometer=(), ambient-light-sensor=()',
    'X-Breeze-Version': '3.8.0',
  };
  // Only echo the Origin back if it is a real browser origin (not the string "null"
  // produced by sandboxed iframes / file:// which would allow those sources to read
  // API responses). Missing-Origin requests (curl, server-side) don't need CORS.
  if (origin && origin !== 'null') hdrs['Access-Control-Allow-Origin'] = origin;
  return hdrs;
}

// v3.5: KV safety helpers (FIXED: was calling itself recursively!)
async function kvGet(env, key, strict = false) {
  try { return await env.KV.get(key); } catch(e) { console.error('[kv] GET failed:', e?.message ?? e); if (strict) throw e; return null; }
}
async function kvPut(env, key, value, opts) {
  try { await env.KV.put(key, value, opts); return true; } catch(e) { console.error('[kv] PUT failed:', e?.message ?? e); return false; }
}
async function kvDel(env, key) {
  try { await env.KV.delete(key); return true; } catch(e) { console.error('[kv] DEL failed:', e?.message ?? e); return false; }
}
// List every key name under a prefix, following KV cursors. Bounded by
// maxNames so a pathological namespace can't turn one request into an
// unbounded scan (account deletion sweeps grp:/inbox: with this). Returns []
// when the binding has no list().
async function kvListNames(env, prefix, maxNames = 10000) {
  if (typeof env.KV?.list !== 'function') return [];
  const names = [];
  let cursor;
  try {
    while (names.length < maxNames) {
      const page = await env.KV.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const k of page.keys || []) { names.push(k.name); if (names.length >= maxNames) break; }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
  } catch (e) { console.error('[kv] LIST failed:', e?.message ?? e); }
  return names;
}

// ================================================================

// Named exports for unit testing. Cloudflare Pages uses the `export default`
// above; these additional named exports are inert at runtime and let the test
// harness import individual handlers/helpers directly. Do not remove.
export {
  handlePreKeyUpload,
  handlePreKeyFetch,
  handlePreKeyFetchBatch,
  handlePreKeyStatus,
  handleKtLogGet,
  verifyEd25519,
  handleAbuseRecord,
  handleAbuseReport,
  hmacVerifyFrank,
  handlePushSubscribe,
  handlePushManage,
  handlePushUnsubscribe,
  handleGroupCreate,
  handleGroupJoin,
  handleGroupInfo,
  handleGroupKick,
  handleGroupAdmin,
  handleGroupTransfer,
  handleGroupRename,
  handleGroupPosting,
  handleGroupLeave,
  handleGroupDelete,
  handleAccountDelete,
  handleSealedSend,
  handleSealedPoll,
  handleSealedAck,
  handleMsgSend,
  handleMsgPoll,
  handleAliasSet,
  handleAliasGet,
  renewAliasForActivity,
  handleDeviceSet,
  handleDeviceList,
  handleAccountActivity,
  handleAliasDelete,
  validateUserId,
  sanitizeString,
  capQueueBytes,
  mailboxStore,
  mailboxStoreForKey,
  listMailboxKeys,
  eraseMailboxes,
  presenceStore,
  erasePresence,
  kvGet,
  kvPut,
  kvDel,
  encryptPushPayload,
  buildVapidJwt,
  sendPushToUser,
  b64urlToBytes,
  bytesToB64url,
  concatBytes,
  handleDropCreate,
  handleDropRead,
  handleBackupUpload,
  handleBackupDownload,
  handleBackupSimpleUpload,
  handleBackupSimpleDownload,
  handleBackupSimpleDelete,
  handleSignal,
  handlePresence,
  checkPresenceAuth,
  handleTurn,
  turnProviderMode,
};
