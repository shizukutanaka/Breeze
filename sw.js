const VERSION = '3.8.0';
const CACHE = 'breeze-v' + VERSION + '-setup-friction';
const ASSETS = ['/src/app/scheduled-send.js?cancel=2', '/src/app/outbox.js', '/src/app/disappearing.js', '/src/app/file-transfer.js', '/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png',
  // The previous worker can still serve the old unversioned module on first navigation.
  '/src/app/disappearing.js?quotes=1', '/src/app/outbox.js?expiry=11', '/src/app/relay-retry.js?cancel=8',
  '/src/app/smart-replies.js?recipient=1', '/src/app/drafts.js?autosave=1',
  '/src/app/device-alerts.js', '/src/app/device-keys.js', '/src/app/device-revocation.js', '/src/app/idle-lock.js', '/src/app/push-review.js', '/src/app/notification-privacy.js',
  // Stage-3 step 3: the PQ prekey helper module closure index.html imports
  // at runtime (INTEGRATION.md §0(A)) — precached so a first offline boot
  // still mints PQ key material instead of degrading to classical bundles.
  // Stage-3 step 5 adds the PQXDH session facade and the combiner it wraps
  // (pqxdh.js → pq.js → mlkem.js/bytes.js, already listed).
  '/src/crypto/pqkey.js', '/src/crypto/mlkem.js', '/src/crypto/bytes.js',
  '/src/crypto/pqxdh.js', '/src/crypto/pq.js', '/src/crypto/fingerprint.js', '/src/app/safety-number.js',
  '/src/app/group-polls.js',
  '/src/app/poll-vote.js',
  '/src/app/group-author.js', '/src/app/group-protection.js', '/src/app/vault.js', '/src/app/vault-history.js', '/src/app/vault-browser.js', '/src/app/contact-verify.js',
  // Recovery plan step 3: the account-seed facade and its vendored BIP39
  // wordlist — precached so a first offline boot can still create a
  // seed-derived identity / offer phrase restore instead of degrading.
  '/src/crypto/seed.js', '/src/crypto/wordlist.js', '/src/app/message-requests.js', '/src/app/lookalike-names.js',
  // Modularization: the app-logic subsystems extracted from index.html
  // (calls, backup/restore, QR, import parsers, notification sound) —
  // precached so a first offline boot keeps those features instead of
  // degrading to their inert fallbacks.
  '/src/app/mock.js', '/src/app/account-tabs.js', '/src/app/icons.js', '/src/app/call.js', '/src/app/backup.js', '/src/app/history-tools.js', '/src/app/contact-list.js?cancel=3', '/src/app/qr.js',
  '/src/app/transcript-eml.js', '/src/app/transcript-exchange.js', '/src/app/transcript-ui.js',
  '/src/app/import-parsers.js', '/src/app/sound.js', '/src/app/share.js', '/src/app/contact-card.js', '/src/app/settings-panel.js', '/src/app/dialogs.js', '/src/app/landing-links.js', '/src/app/local-room.js', '/src/app/server-hints.js', '/src/app/slash-picker.js?composer=1', '/src/app/settings-view.js',
  '/src/app/direct-ack.js', '/src/app/p2p-stats.js', '/src/app/mesh-relay.js?cancel=2', '/src/app/rendezvous.js', '/src/app/offline-pairing.js', '/src/app/quota.js', '/src/app/history-sync.js', '/src/app/group-call.js', '/src/app/profile.js', '/src/app/group-create.js', '/src/app/device-link.js', '/src/app/stickers.js', '/src/app/info-panels.js', '/src/app/location.js?sharing=1', '/src/app/safety-checkin.js', '/src/app/setup-flow.js', '/src/app/address.js', '/src/app/turn.js', '/src/app/data-lifecycle.js', '/src/app/group-file.js', '/src/app/group-live.js?cancel=2', '/src/app/voice-input.js?composer=1', '/src/app/emoji-picker.js', '/src/app/install-banner.js', '/src/app/context-menu.js', '/src/app/lightbox.js', '/src/app/smart-replies.js', '/src/app/chat-search.js', '/src/app/call-history.js', '/src/app/settings-help.js', '/src/app/cloudflare.js', '/src/crypto/msgstore.js',
  // D17 modal-a11y bridge (wave-6 R01): index.html statically imports it
  // in the same single module block as every bridge above, so a first
  // offline boot without it in the precache fails the WHOLE block, not
  // just the modal feature. tests/sw-assets.test.js pins closure ⊆ ASSETS.
  '/src/app/modal-a11y.js'];
const MAX_CACHE_ITEMS = 50; // v3.6: Prevent unbounded cache growth

self.addEventListener('install', (e) => {
  // v3.6: Static Routing API — bypass SW for same-origin API & server calls (Chrome 123+)
  // Scoped to self.location.origin so cross-origin requests (e.g. newly deployed
  // workers.dev /api/health) are never matched by Chrome's static router.
  if (e.addRoutes && self.location?.hostname) {
    try {
      const originScope = {
        protocol: (self.location.protocol || '').replace(/:$/, ''),
        hostname: self.location.hostname,
        port: self.location.port || '',
      };
      e.addRoutes([
        { condition: { urlPattern: { ...originScope, pathname: '/api/*' } }, source: 'network' },
        { condition: { urlPattern: { ...originScope, pathname: '/server/*' } }, source: 'network' },
      ]);
    } catch (err) { /* Static Routing not supported */ }
  }
  // The cache is a web-only optimization: under the desktop
  // shell's file:// origin addAll rejects ('file' scheme
  // unsupported) — swallow it ONLY on file: origins instead of
  // an uncaught rejection on packaged launch (found 2026-11-20).
  // On https:/http: web origins, precache failure must fail the
  // install cleanly and NEVER call skipWaiting(), so a partial or
  // corrupted update cannot activate and wipe the previous good cache.
  // cache:'reload' bypasses the browser HTTP cache: the modules were once served
  // `immutable` for 7 days, so a plain addAll could precache the PREVIOUS release's
  // copy next to the new index.html (new shell + old modules = a failed import).
  const isFileOrigin = self.location?.protocol === 'file:';
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch((err) => {
        if (isFileOrigin) return self.skipWaiting();
        throw err;
      })
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    Promise.all([
      caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))),
      self.registration.navigationPreload?.enable().catch(() => {}),
      // v3.6: Trim cache to MAX_CACHE_ITEMS
      caches.open(CACHE).then(async (cache) => {
        const keys = await cache.keys();
        // Never evict the precached app shell — slice(0, …) removes oldest-inserted
        // entries, which are exactly the addAll(ASSETS) shell files, leaving offline
        // launch with no '/index.html' to fall back to. Trim only runtime entries.
        const shell = new Set(ASSETS.map(a => new URL(a, self.location.origin).href));
        const trimmable = keys.filter(k => !shell.has(k.url));
        if (trimmable.length > MAX_CACHE_ITEMS) {
          const toDelete = trimmable.slice(0, trimmable.length - MAX_CACHE_ITEMS);
          await Promise.all(toDelete.map(k => cache.delete(k)));
        }
      }),
    ])
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  // Only GET is cacheable. Let POST/PUT/DELETE/etc. go straight to the network:
  // Cache.put() throws a TypeError on a non-GET request, and a cached 200 must never
  // be allowed to satisfy a mutating request. Returning without respondWith() yields
  // the browser's default network handling.
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  // Skip cross-origin requests, API calls, and server provisioning bundles (never cache)
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/server/')) return;
  // Navigation: network-first with cache fallback
  if (e.request.mode === 'navigate') {
    e.respondWith(
      (async () => {
        try {
          const preload = await e.preloadResponse?.catch(() => null);
          const resp = preload || await fetch(e.request);
          cachePut(e.request, resp);
          return resp;
        } catch { return caches.match('/index.html'); }
      })()
    );
    return;
  }
  // v3.6: Assets — stale-while-revalidate (instant load + background update)
  e.respondWith(
    caches.match(e.request).then(cached => {
      // 'no-cache' = always revalidate with the server (a 304 is cheap) — never let a
      // stale HTTP-cache copy overwrite the entry the install step just refreshed.
      const fetchPromise = fetch(e.request, { cache: 'no-cache' }).then(resp => {
        cachePut(e.request, resp);
        return resp;
      }).catch(() => cached);
      return cached || fetchPromise;
    })
  );
});

// Cache a response only when it is a full, same-origin, OK response. Guards the pitfalls
// that would otherwise surface as unhandled rejections or mis-cached private content:
//   - 206 Partial Content (range requests) — note response.ok is TRUE for 206, so the
//     old `if (resp.ok)` check let it through and Cache.put() throws on a partial response.
//   - Cache-Control: no-store — server explicitly forbids caching (e.g. auth'd API response
//     that briefly passes through; caching it would serve stale private data to later visitors).
//   - QuotaExceededError when storage is full — the .catch() swallows it (the SWR/network
//     response is still returned to the page; only the cache write is skipped).
// Opaque (cross-origin no-cors, status 0) and CORS responses are skipped: we only persist
// our own app shell, never third-party bytes.
function cachePut(request, response) {
  if (!response || response.status !== 200 || response.type !== 'basic') return;
  const cc = response.headers?.get('cache-control') || '';
  if (cc.includes('no-store')) return;
  const copy = response.clone();
  caches.open(CACHE).then(c => c.put(request, copy)).catch(() => {});
}

// Web Push
self.addEventListener('push', (e) => {
  // Sealed pushes cannot classify a trusted sender before the app opens.
  const title = 'Breeze';
  const body = (navigator.language || '').startsWith('ja') ? '新しいメッセージまたはリクエスト' : 'New message or request';
  const tag = 'breeze-msg';
  const url = '/';
  const contactId = undefined;
  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [100, 50, 100],
      data: { url: url || '/', contactId },
      renotify: true,
      actions: [],
    })
  );
});

// Resolve a notification's target URL against our OWN origin and refuse anything that
// escapes it. `data.url` arrives in the server-supplied push payload; the normal worker
// path (sendPushToUser) never sets it, so a cross-origin value can only come from a
// malicious/compromised relay trying to turn a notification tap into a phishing redirect
// via clients.openWindow(). Cross-origin, protocol-relative (//evil), and javascript:
// inputs all collapse to the app root.
function safeAppUrl(raw) {
  try {
    const u = new URL(raw || '/', self.location.origin);
    return u.origin === self.location.origin ? u.href : '/';
  } catch { return '/'; }
}
// Proper same-origin test (not a substring match: includes() would also match a client
// whose URL merely *contains* our origin in a query param).
function sameOrigin(u) {
  try { return new URL(u).origin === self.location.origin; } catch { return false; }
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const action = e.action;
  const data = e.notification.data || {};

  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      // v3.6: Handle notification actions
      if (action === 'reply' && e.reply) {
        // Direct reply from notification (Chrome inline reply)
        for (const client of list) {
          if (sameOrigin(client.url)) {
            client.postMessage({ type: 'quick-reply', contactId: data.contactId, text: e.reply });
            return client.focus();
          }
        }
      }
      if (action === 'mark-read') {
        // Send mark-read to client
        for (const client of list) {
          if (sameOrigin(client.url)) {
            client.postMessage({ type: 'mark-read', contactId: data.contactId });
            return; // Don't focus — user wants to stay where they are
          }
        }
        return;
      }
      // Default: focus existing window or open new
      for (const client of list) {
        if (sameOrigin(client.url) && 'focus' in client) return client.focus();
      }
      return clients.openWindow(safeAppUrl(data.url));
    })
  );
});

// Background Sync
self.addEventListener('sync', (e) => {
  if (e.tag === 'breeze-outbox') {
    e.waitUntil(
      clients.matchAll({ type: 'window' }).then(all => {
        for (const client of all) client.postMessage({ type: 'sync-outbox' });
      })
    );
  }
});

// v3.6: SKIP_WAITING message from client → activate new SW immediately
self.addEventListener('message', (e) => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
