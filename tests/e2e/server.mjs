// Local E2E server: serves index.html/sw.js/assets over plain HTTP and proxies
// /api/* to the actual _worker.js Worker code (its default export's
// fetch(request, env, ctx)) backed by an in-memory KV — the same mockKV.js
// helper the vitest worker tests already use. This lets Playwright drive the
// shipped artifact against real application logic, not a re-implementation.
//
// Two serving modes:
//   - source (default): serves directly from the repo root. The ONLY departure
//     from the shipped bytes is rewriting index.html's `const API = ...` line
//     so localhost/127.0.0.1 talks to `/api` on this server (still honoring
//     `__BREEZE_NO_DEFAULT_SERVER__`).
//   - release (`E2E_MODE=release` or `--release` or `startServer({ mode: 'release' })`):
//     runs `tools/package-release.sh`, unpacks the distribution ZIP into a temp
//     directory, and serves those exact release files unmodified — with
//     `no-default-server-flag.js` loaded so `window.__BREEZE_NO_DEFAULT_SERVER__ === true`
//     and the server gate is active.
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../../_worker.js';
import { makeEnv } from '../helpers/mockKV.js';

export const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

export const API_LINE_RE = /^const API = globalThis\.__BREEZE_NO_DEFAULT_SERVER__ === true \? '' : \(location\.hostname === 'localhost' \|\| location\.hostname === '127\.0\.0\.1' \? '' : location\.origin \+ '\/api'\);$/m;
const SOURCE_API_LINE_REPLACEMENT = "const API = globalThis.__BREEZE_NO_DEFAULT_SERVER__ === true ? '' : '/api';";

// Ephemeral Ed25519 relay identity in the exact format `_worker.js` and
// `server/relay-identity.js` use (raw 32-byte base64 public key + PKCS#8 DER
// base64 private key), so `/api/health` advertises `relayKey` and
// `/api/relay/attest` proves possession when a client adds this relay.
export function createRelayIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const privateKeyB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const digest = createHash('sha256').update(Buffer.from(publicKeyB64, 'base64')).digest();
  const fingerprint = digest.subarray(0, 8).toString('hex').toUpperCase().match(/.{4}/g).join(' ');
  return {
    publicKey: publicKeyB64,
    privateKey: privateKeyB64,
    fingerprint,
    env: { RELAY_PUBLIC_KEY: publicKeyB64, RELAY_PRIVATE_KEY: privateKeyB64 },
  };
}

// Rewrite script-src's sha256 entries to match the body actually being served. Mirrors what
// tools/csp-hash.mjs does for the real file; kept here so the harness stays self-consistent.
export function repinCsp(csp, html) {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  if (!hashes.length) return csp;
  return csp.replace(/script-src [^;]+/, `script-src 'self' ${hashes.join(' ')}`);
}

// Package a fresh distribution build via tools/package-release.sh and unpack
// the ZIP into a temporary directory. Returns { dir, version, cleanup }.
export function buildReleaseTree(rootDir = ROOT) {
  const indexHtml = readFileSync(join(rootDir, 'index.html'), 'utf8');
  const verMatch = indexHtml.match(/VERSION:\s*'([^']+)'/);
  if (!verMatch) {
    throw new Error('E2E server (release mode): could not read CONFIG.VERSION from index.html');
  }
  const version = verMatch[1];
  const label = `v${version}`;
  const stage = mkdtempSync(join(tmpdir(), 'breeze-e2e-release-'));
  const cleanup = () => { try { rmSync(stage, { recursive: true, force: true }); } catch {} };
  try {
    const outDir = join(stage, 'out');
    const appDir = join(stage, 'app');
    mkdirSync(appDir, { recursive: true });
    execFileSync('bash', [join(rootDir, 'tools', 'package-release.sh'), label, outDir], {
      cwd: rootDir,
      stdio: 'pipe',
    });
    const zipPath = join(outDir, `breeze-${label}.zip`);
    execFileSync('unzip', ['-q', zipPath, '-d', appDir], { stdio: 'pipe' });
    const releaseIndex = readFileSync(join(appDir, 'index.html'), 'utf8');
    if (!releaseIndex.includes('src="./no-default-server-flag.js"') || !existsSync(join(appDir, 'no-default-server-flag.js'))) {
      throw new Error('E2E server (release mode): packaged artifact is missing no-default-server-flag.js');
    }
    return { dir: appDir, version, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

async function readRealCsp(serveRoot) {
  const headersFile = await readFile(join(serveRoot, '_headers'), 'utf8').catch(() => '');
  const match = headersFile.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

async function nodeReqToFetchRequest(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  return new Request('http://e2e.local' + req.url, {
    method: req.method,
    headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
  });
}

export async function createE2EServer({
  mode = 'source',
  serveRoot,
  env,
  withRelayIdentity = true,
} = {}) {
  if (mode !== 'source' && mode !== 'release') {
    throw new Error(`E2E server: unknown mode "${mode}" (expected "source" or "release")`);
  }
  let releaseCleanup = null;
  let actualRoot = serveRoot ? resolve(serveRoot) : ROOT;
  if (mode === 'release' && !serveRoot) {
    const built = buildReleaseTree(ROOT);
    actualRoot = built.dir;
    releaseCleanup = built.cleanup;
  }
  const relayId = withRelayIdentity ? createRelayIdentity() : null;
  // One shared env for the whole server lifetime: every request (from every browser
  // context in the test run) hits the SAME in-memory KV, exactly like a real deployment
  // where all clients talk to the same Worker/KV — required for sealed-sender relay,
  // prekey exchange, and group state to actually work between two "different" browsers.
  const workerEnv = env || makeEnv(relayId ? relayId.env : {});
  const realCsp = await readRealCsp(actualRoot);

  async function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const filePath = resolve(actualRoot, rel.replace(/^\/+/, ''));
    if (filePath !== actualRoot && !filePath.startsWith(actualRoot + sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('forbidden');
      return;
    }

    const isText = rel.endsWith('.html') || rel.endsWith('.js');
    let body;
    try {
      body = await readFile(filePath, isText ? 'utf8' : undefined);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR' || e?.code === 'EISDIR') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found: ' + rel);
        return;
      }
      console.error('[e2e-server] static read failed:', e);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`e2e-server error reading ${rel}: ${e?.message || e}`);
      return;
    }

    try {
      const headers = { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' };
      if (rel === '/index.html') {
        if (!API_LINE_RE.test(body)) {
          throw new Error(
            "E2E server: index.html's API-detection line moved/changed — update server.mjs's API_LINE_RE to match, or this test harness will silently run with no backend."
          );
        }
        if (mode === 'source') {
          body = body.replace(API_LINE_RE, SOURCE_API_LINE_REPLACEMENT);
        }
        // Apply the REAL production CSP (from _headers' `/*` block) as an actual HTTP header,
        // recomputing script-src sha256 hashes for the served bytes. Preserves hash-pinned
        // script-src with no 'unsafe-inline'.
        if (realCsp) headers['Content-Security-Policy'] = repinCsp(realCsp, body);
      }
      res.writeHead(200, headers);
      res.end(body);
    } catch (e) {
      console.error('[e2e-server] transform error:', e);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(e?.message || e));
    }
  }

  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://e2e.local').pathname;
    if (pathname.startsWith('/api/')) {
      try {
        const request = await nodeReqToFetchRequest(req);
        const response = await worker.fetch(request, workerEnv, { waitUntil() {}, passThroughOnException() {} });
        const buf = Buffer.from(await response.arrayBuffer());
        const headers = {};
        response.headers.forEach((v, k) => { headers[k] = v; });
        res.writeHead(response.status, headers);
        res.end(buf);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'e2e-server worker.fetch threw', detail: String(e) }));
      }
      return;
    }
    await serveStatic(req, res, pathname);
  });

  const close = () => new Promise((resolveClose) => {
    server.close(() => {
      if (releaseCleanup) { releaseCleanup(); releaseCleanup = null; }
      resolveClose();
    });
    server.closeAllConnections?.();
  });

  return { server, env: workerEnv, relayId, mode, serveRoot: actualRoot, close };
}

export async function startServer({
  mode = 'source',
  port = 0,
  host = '127.0.0.1',
  serveRoot,
  env,
  withRelayIdentity = true,
} = {}) {
  const ctx = await createE2EServer({ mode, serveRoot, env, withRelayIdentity });
  await new Promise((resolveListen, rejectListen) => {
    ctx.server.once('error', rejectListen);
    ctx.server.listen(port, host, () => {
      ctx.server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = ctx.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    ...ctx,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
  };
}

function parseCliMode(argv) {
  if (argv.includes('--release')) return 'release';
  const flag = argv.find((a) => a.startsWith('--mode='));
  if (flag) return flag.slice('--mode='.length);
  return process.env.E2E_MODE || 'source';
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = parseCliMode(process.argv.slice(2));
  const port = Number(process.env.E2E_PORT || 8787);
  const started = await startServer({ mode, port });
  console.log(`[e2e-server] listening on ${started.url} (mode=${started.mode})`);
  const shutdown = async () => {
    await started.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
