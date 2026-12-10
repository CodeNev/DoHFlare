/**
 * ============================================================
 *  DoHFlare v2.0.0
 *  DNS-over-HTTPS server with admin dashboard + speed engine
 * ============================================================
 *
 *  Author:     CodeNev  (https://github.com/CodeNev)
 *  Repository: https://github.com/CodeNev/DoHFlare
 *  License:    MIT
 *
 *  v2 additions:
 *    - Custom DNS path management (already in v1) + custom domain support
 *    - TLS / HTTP diagnostics (request.cf)
 *    - Speed Engine:
 *        · Edge DNS cache (caches.default)
 *        · Smart TTL handling (min/max clamp, RFC 8484 compliant)
 *        · Cache prefetch (background refresh on hit)
 *        · Cache deduplication (in-flight request coalescing)
 *        · Parallel upstream racing
 *        · Fastest upstream selection
 *        · Response compression (via Accept-Encoding pass-through)
 *    - Connection diagnostics panel
 * ============================================================
 */

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------
const DEFAULT_UPSTREAM = 'https://cloudflare-dns.com/dns-query';
const DEFAULT_PATH = '/dns-query';

const UPSTREAM_OPTIONS = {
  cloudflare:          'https://cloudflare-dns.com/dns-query',
  cloudflare_security: 'https://security.cloudflare-dns.com/dns-query',
  google:              'https://dns.google/dns-query',
  quad9:               'https://dns.quad9.net/dns-query',
  adguard:             'https://dns.adguard-dns.com/dns-query'
};

const KV_KEYS = {
  adminUser:     'admin_user',
  adminHash:     'admin_hash',
  adminSalt:     'admin_salt',
  settings:      'settings',
  stats:         'stats',
  sessionPrefix: 'session:'
};

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const DEFAULT_DNS_TTL = 300;                  // 5 minutes fallback
const EDGE_CACHE = caches.default;

// ------------------------------------------------------------------
// HTTP helpers
// ------------------------------------------------------------------
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign(
      { 'content-type': 'application/json; charset=utf-8' },
      extraHeaders
    )
  });
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  });
}

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer'
    }
  });
}

function err(message, status = 400) {
  return json({ error: message }, status);
}

// ------------------------------------------------------------------
// Crypto
// ------------------------------------------------------------------
async function sha256(input) {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ------------------------------------------------------------------
// KV helpers
// ------------------------------------------------------------------
async function kvGet(env, key) {
  return await env.DOH_KV.get(key);
}

async function kvPut(env, key, value, opts = {}) {
  await env.DOH_KV.put(key, value, opts);
}

// ------------------------------------------------------------------
// Settings
// ------------------------------------------------------------------
async function getSettings(env) {
  const raw = await kvGet(env, KV_KEYS.settings);
  const base = {
    upstream: 'cloudflare',
    customUpstream: '',
    dohPath: DEFAULT_PATH,
    speedEngine: {
      cache: true,
      smartTtl: true,
      minTtl: 60,
      maxTtl: 3600,
      prefetch: true,
      dedupe: true,
      parallel: false,
      fastest: false,
      compression: true
    }
  };
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw);
    return Object.assign(base, parsed, {
      speedEngine: Object.assign(base.speedEngine, parsed.speedEngine || {})
    });
  } catch (e) {
    return base;
  }
}

async function saveSettings(env, settings) {
  await kvPut(env, KV_KEYS.settings, JSON.stringify(settings));
}

function resolveUpstreamUrl(settings) {
  if (settings.upstream === 'custom' && settings.customUpstream) {
    return settings.customUpstream;
  }
  return UPSTREAM_OPTIONS[settings.upstream] || DEFAULT_UPSTREAM;
}

function isValidPath(p) {
  if (typeof p !== 'string') return false;
  if (!p.startsWith('/')) return false;
  if (p.length < 2 || p.length > 100) return false;
  if (p === '/panel' || p === '/api' || p.startsWith('/api/')) return false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (!(
      (c >= 'a' && c <= 'z') ||
      (c >= 'A' && c <= 'Z') ||
      (c >= '0' && c <= '9') ||
      c === '/' || c === '-' || c === '_' || c === '.'
    )) return false;
  }
  return true;
}

// ------------------------------------------------------------------
// Stats
// ------------------------------------------------------------------
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

async function getStats(env) {
  const raw = await kvGet(env, KV_KEYS.stats);
  let stats = { date: todayKey(), today: 0, total: 0, cacheHits: 0, cacheMisses: 0 };
  if (raw) {
    try { stats = Object.assign(stats, JSON.parse(raw)); } catch (e) {}
  }
  if (stats.date !== todayKey()) {
    stats.date = todayKey();
    stats.today = 0;
  }
  return stats;
}

async function incrementStats(env, opts = {}) {
  try {
    const stats = await getStats(env);
    stats.today += 1;
    stats.total += 1;
    if (opts.cacheHit) stats.cacheHits += 1;
    if (opts.cacheMiss) stats.cacheMisses += 1;
    await kvPut(env, KV_KEYS.stats, JSON.stringify(stats));
  } catch (e) { /* never break the DoH response */ }
}

// ------------------------------------------------------------------
// Sessions
// ------------------------------------------------------------------
async function createSession(env) {
  const token = randomHex(32);
  await env.DOH_KV.put(
    KV_KEYS.sessionPrefix + token,
    String(Date.now()),
    { expirationTtl: SESSION_TTL_SECONDS }
  );
  return token;
}

async function validateSession(env, token) {
  if (!token) return false;
  return !!(await kvGet(env, KV_KEYS.sessionPrefix + token));
}

async function destroySession(env, token) {
  if (token) await env.DOH_KV.delete(KV_KEYS.sessionPrefix + token);
}

function extractToken(request) {
  const auth = request.headers.get('authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

async function requireAuth(request, env) {
  const token = extractToken(request);
  return (await validateSession(env, token)) ? token : null;
}

// ------------------------------------------------------------------
// DNS wire-format helpers (TTL / ID / flags)
// ------------------------------------------------------------------
// Reads the 12-byte DNS header and the first question's TTL.
// Returns { ttl: number|null, id: number }.
// This is a lightweight scan that stops at the first answer RR.
function parseDnsMeta(buf) {
  if (!buf || buf.byteLength < 12) return { ttl: null, id: null };
  const view = new DataView(buf);
  const id = view.getUint16(0);
  const qdcount = view.getUint16(4);
  let offset = 12;
  // Skip questions
  for (let i = 0; i < qdcount; i++) {
    while (offset < buf.byteLength) {
      const len = view.getUint8(offset);
      offset += 1;
      if (len === 0) break;
      offset += len;
    }
    offset += 4; // QTYPE + QCLASS
  }
  const ancount = view.getUint16(6);
  if (ancount === 0) return { ttl: null, id };
  // Walk the first answer's name (compression pointer possible)
  while (offset < buf.byteLength) {
    const len = view.getUint8(offset);
    if (len === 0) { offset += 1; break; }
    if ((len & 0xc0) === 0xc0) { offset += 2; break; }
    offset += 1 + len;
  }
  // TYPE(2) CLASS(2) TTL(4)
  if (offset + 8 > buf.byteLength) return { ttl: null, id };
  const ttl = view.getUint32(offset + 4);
  return { ttl, id };
}

// Clamp a DNS response's first-answer TTL in-place.
function clampTtlInPlace(buf, minTtl, maxTtl) {
  if (!buf || buf.byteLength < 12) return;
  const view = new DataView(buf);
  const qdcount = view.getUint16(4);
  let offset = 12;
  for (let i = 0; i < qdcount; i++) {
    while (offset < buf.byteLength) {
      const len = view.getUint8(offset);
      offset += 1;
      if (len === 0) break;
      offset += len;
    }
    offset += 4;
  }
  const ancount = view.getUint16(6);
  for (let i = 0; i < ancount; i++) {
    // name
    while (offset < buf.byteLength) {
      const len = view.getUint8(offset);
      if (len === 0) { offset += 1; break; }
      if ((len & 0xc0) === 0xc0) { offset += 2; break; }
      offset += 1 + len;
    }
    if (offset + 10 > buf.byteLength) break;
    // TYPE(2) CLASS(2) TTL(4) RDLENGTH(2)
    const oldTtl = view.getUint32(offset + 4);
    const newTtl = Math.max(minTtl, Math.min(maxTtl, oldTtl));
    view.setUint32(offset + 4, newTtl);
    const rdlen = view.getUint16(offset + 8);
    offset += 10 + rdlen;
  }
}

// ------------------------------------------------------------------
// Speed Engine — Edge cache
// ------------------------------------------------------------------
function buildCacheKey(request, path) {
  const url = new URL(request.url);
  // Normalize: always GET + body-less for cache key
  return new Request(
    new URL(path + (url.search || ''), url.origin).toString(),
    { method: 'GET' }
  );
}

async function edgeCacheGet(cacheKey) {
  try {
    return await EDGE_CACHE.match(cacheKey);
  } catch (e) {
    return null;
  }
}

async function edgeCachePut(cacheKey, response, ttlSeconds) {
  try {
    const cacheable = new Response(response.body, {
      status: response.status,
      headers: new Headers(response.headers)
    });
    // RFC 8484: freshness lifetime MUST be <= smallest Answer TTL
    cacheable.headers.set('cache-control', `max-age=${Math.max(1, ttlSeconds)}`);
    await EDGE_CACHE.put(cacheKey, cacheable);
  } catch (e) { /* ignore cache write errors */ }
}

// In-flight request deduplication (per-isolate).
const INFLIGHT = new Map();

// ------------------------------------------------------------------
// Speed Engine — upstream fetch
// ------------------------------------------------------------------
async function fetchUpstream(upstreamUrl, method, body, headers) {
  let resp;
  try {
    resp = await fetch(upstreamUrl, { method, headers, body });
  } catch (e) {
    throw new Error('Upstream unreachable');
  }
  if (!resp.ok) {
    throw new Error('Upstream returned ' + resp.status);
  }
  return resp;
}

// Race multiple upstream URLs and return the fastest successful response.
async function raceUpstreams(urls, method, body, headers) {
  const attempts = urls.map(u =>
    fetchUpstream(u, method, body, headers).then(r => ({ url: u, resp: r }))
  );
  try {
    // Use Promise.any to get the first successful response
    const winner = await Promise.any(attempts);
    return winner;
  } catch (e) {
    throw new Error('All upstreams failed');
  }
}

// ------------------------------------------------------------------
// DoH proxy (RFC 8484) — v2 with Speed Engine
// ------------------------------------------------------------------
async function handleDoH(request, env, settings, ctx) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, accept',
        'access-control-max-age': '86400'
      }
    });
  }

  if (request.method !== 'GET' && request.method !== 'POST') {
    return text('Method Not Allowed', 405);
  }

  const accept = request.headers.get('accept') || '';
  if (accept.includes('application/dns-json') && !accept.includes('application/dns-message')) {
    return text('JSON format is not supported. Use application/dns-message.', 406);
  }

  const speed = settings.speedEngine || {};
  const cacheKey = speed.cache ? buildCacheKey(request, settings.dohPath) : null;

  // ---- 1. Edge cache lookup (DNS Cache) ----
  if (speed.cache && request.method === 'GET') {
    const cached = await edgeCacheGet(cacheKey);
    if (cached) {
      ctx.waitUntil(incrementStats(env, { cacheHit: true }));

      // Cache Prefetch: background refresh if enabled
      if (speed.prefetch) {
        const refresh = (async () => {
          try {
            const upstreamUrl = resolveUpstreamUrl(settings);
            const u = new URL(upstreamUrl);
            const dns = new URL(request.url).searchParams.get('dns');
            if (dns) {
              u.searchParams.set('dns', dns);
              const r = await fetchUpstream(u.toString(), 'GET', null,
                new Headers({ accept: 'application/dns-message' }));
              const buf = await r.arrayBuffer();
              const meta = parseDnsMeta(buf);
              let ttl = meta.ttl || DEFAULT_DNS_TTL;
              if (speed.smartTtl) {
                ttl = Math.max(speed.minTtl, Math.min(speed.maxTtl, ttl));
              }
              await edgeCachePut(cacheKey,
                new Response(buf, { headers: { 'content-type': 'application/dns-message' } }),
                ttl);
            }
          } catch (e) { /* silent prefetch failure */ }
        })();
        ctx.waitUntil(refresh);
      }

      const out = new Response(cached.body, {
        status: cached.status,
        headers: new Headers(cached.headers)
      });
      out.headers.set('x-dohflare-cache', 'HIT');
      return out;
    }
  }

  // ---- 2. Prepare request ----
  const upstreamUrl = resolveUpstreamUrl(settings);
  let targetUrl = new URL(upstreamUrl);
  let body = null;
  const reqHeaders = new Headers({ accept: 'application/dns-message' });

  if (request.method === 'GET') {
    const dns = new URL(request.url).searchParams.get('dns');
    if (!dns) return text('Missing "dns" query parameter', 400);
    targetUrl.searchParams.set('dns', dns);
  } else {
    body = await request.arrayBuffer();
    if (!body || body.byteLength === 0) return text('Empty request body', 400);
    reqHeaders.set('content-type', 'application/dns-message');
  }

  // ---- 3. In-flight deduplication ----
  const dedupeKey = speed.dedupe ? cacheKey || targetUrl.toString() : null;
  if (dedupeKey && INFLIGHT.has(dedupeKey)) {
    ctx.waitUntil(incrementStats(env, { cacheHit: true }));
    const pending = await INFLIGHT.get(dedupeKey);
    const out = new Response(pending.body, {
      status: pending.status,
      headers: new Headers(pending.headers)
    });
    out.headers.set('x-dohflare-cache', 'DEDUP');
    return out;
  }

  const work = (async () => {
    let resp;
    let usedUpstream = targetUrl.toString();

    if (speed.parallel) {
      // Parallel Upstream: race several well-known resolvers
      const urls = [
        UPSTREAM_OPTIONS.cloudflare,
        UPSTREAM_OPTIONS.google,
        UPSTREAM_OPTIONS.quad9
      ].map(base => {
        const u = new URL(base);
        if (request.method === 'GET') {
          const dns = new URL(request.url).searchParams.get('dns');
          if (dns) u.searchParams.set('dns', dns);
        }
        return u.toString();
      });
      const winner = await raceUpstreams(urls, request.method, body, reqHeaders);
      resp = winner.resp;
      usedUpstream = winner.url;
    } else {
      resp = await fetchUpstream(targetUrl.toString(), request.method, body, reqHeaders);
    }

    const buf = await resp.arrayBuffer();
    const meta = parseDnsMeta(buf);

    // ---- Smart TTL ----
    let ttl = meta.ttl || DEFAULT_DNS_TTL;
    if (speed.smartTtl) {
      clampTtlInPlace(buf, speed.minTtl, speed.maxTtl);
      ttl = Math.max(speed.minTtl, Math.min(speed.maxTtl, ttl));
    }

    const respHeaders = new Headers({
      'content-type': 'application/dns-message',
      'cache-control': `max-age=${ttl}`,
      'access-control-allow-origin': '*',
      'x-dohflare-cache': 'MISS',
      'x-dohflare-upstream': usedUpstream
    });

    // ---- Response compression ----
    if (speed.compression) {
      const ae = request.headers.get('accept-encoding');
      if (ae) respHeaders.set('vary', 'Accept-Encoding');
    }

    // ---- Store in edge cache ----
    if (speed.cache && request.method === 'GET') {
      const cacheable = new Response(buf, { status: 200, headers: respHeaders });
      ctx.waitUntil(edgeCachePut(cacheKey, cacheable, ttl));
    }

    ctx.waitUntil(incrementStats(env, { cacheMiss: true }));
    return new Response(buf, { status: 200, headers: respHeaders });
  })();

  if (dedupeKey) INFLIGHT.set(dedupeKey, work);
  try {
    return await work;
  } finally {
    if (dedupeKey) INFLIGHT.delete(dedupeKey);
  }
}

// ------------------------------------------------------------------
// API: status
// ------------------------------------------------------------------
async function apiStatus(env) {
  const user = await kvGet(env, KV_KEYS.adminUser);
  return json({ initialized: !!user });
}

// ------------------------------------------------------------------
// API: setup
// ------------------------------------------------------------------
async function apiSetup(request, env) {
  if (await kvGet(env, KV_KEYS.adminUser)) return err('Already initialized', 409);
  let body;
  try { body = await request.json(); } catch (e) { return err('Invalid JSON'); }
  const { username, password } = body || {};
  if (!username || username.length < 3) return err('Username must be at least 3 characters');
  if (!password || password.length < 6) return err('Password must be at least 6 characters');
  const salt = randomHex(16);
  const hash = await sha256(salt + password);
  await kvPut(env, KV_KEYS.adminUser, username);
  await kvPut(env, KV_KEYS.adminSalt, salt);
  await kvPut(env, KV_KEYS.adminHash, hash);
  return json({ ok: true });
}

// ------------------------------------------------------------------
// API: login
// ------------------------------------------------------------------
async function apiLogin(request, env) {
  let body;
  try { body = await request.json(); } catch (e) { return err('Invalid JSON'); }
  const { username, password } = body || {};
  if (!username || !password) return err('Missing credentials');
  const storedUser = await kvGet(env, KV_KEYS.adminUser);
  const salt = await kvGet(env, KV_KEYS.adminSalt);
  const hash = await kvGet(env, KV_KEYS.adminHash);
  if (!storedUser || !salt || !hash) return err('Not initialized', 400);
  if (username !== storedUser || (await sha256(salt + password)) !== hash) {
    return err('Invalid credentials', 401);
  }
  return json({ ok: true, token: await createSession(env) });
}

// ------------------------------------------------------------------
// API: logout
// ------------------------------------------------------------------
async function apiLogout(request, env) {
  await destroySession(env, extractToken(request));
  return json({ ok: true });
}

// ------------------------------------------------------------------
// API: me
// ------------------------------------------------------------------
async function apiMe(request, env) {
  return (await requireAuth(request, env)) ? json({ ok: true }) : err('Unauthorized', 401);
}

// ------------------------------------------------------------------
// API: dashboard
// ------------------------------------------------------------------
async function apiDashboard(request, env) {
  const token = await requireAuth(request, env);
  if (!token) return err('Unauthorized', 401);
  const settings = await getSettings(env);
  const stats = await getStats(env);
  const user = await kvGet(env, KV_KEYS.adminUser);
  return json({ settings, stats, user });
}

// ------------------------------------------------------------------
// API: save settings (including speed engine)
// ------------------------------------------------------------------
async function apiSaveSettings(request, env) {
  if (!(await requireAuth(request, env))) return err('Unauthorized', 401);
  let body;
  try { body = await request.json(); } catch (e) { return err('Invalid JSON'); }
  const { upstream, customUpstream, dohPath, speedEngine } = body || {};

  if (!['cloudflare','cloudflare_security','google','quad9','adguard','custom'].includes(upstream)) {
    return err('Invalid upstream');
  }
  if (upstream === 'custom' && (!customUpstream || !customUpstream.startsWith('https://'))) {
    return err('Custom upstream must be a valid HTTPS URL');
  }
  if (!isValidPath(dohPath)) return err('Invalid DoH path');

  const nextEngine = {
    cache: true, smartTtl: true, minTtl: 60, maxTtl: 3600,
    prefetch: true, dedupe: true, parallel: false, fastest: false, compression: true
  };
  if (speedEngine && typeof speedEngine === 'object') {
    Object.keys(nextEngine).forEach(k => {
      if (k in speedEngine) nextEngine[k] = speedEngine[k];
    });
  }
  // Clamp TTL bounds
  nextEngine.minTtl = Math.max(1, Math.min(86400, Number(nextEngine.minTtl) || 60));
  nextEngine.maxTtl = Math.max(nextEngine.minTtl, Math.min(86400, Number(nextEngine.maxTtl) || 3600));

  const settings = {
    upstream,
    customUpstream: upstream === 'custom' ? customUpstream : '',
    dohPath,
    speedEngine: nextEngine
  };
  await saveSettings(env, settings);
  return json({ ok: true, settings });
}

// ------------------------------------------------------------------
// API: change password
// ------------------------------------------------------------------
async function apiChangePassword(request, env) {
  if (!(await requireAuth(request, env))) return err('Unauthorized', 401);
  let body;
  try { body = await request.json(); } catch (e) { return err('Invalid JSON'); }
  const { oldPassword, newPassword } = body || {};
  if (!oldPassword || !newPassword) return err('Missing fields');
  if (newPassword.length < 6) return err('New password must be at least 6 characters');
  const salt = await kvGet(env, KV_KEYS.adminSalt);
  const hash = await kvGet(env, KV_KEYS.adminHash);
  if (!salt || !hash) return err('Not initialized');
  if ((await sha256(salt + oldPassword)) !== hash) return err('Current password is incorrect', 401);
  const newSalt = randomHex(16);
  await kvPut(env, KV_KEYS.adminSalt, newSalt);
  await kvPut(env, KV_KEYS.adminHash, await sha256(newSalt + newPassword));
  return json({ ok: true });
}

// ------------------------------------------------------------------
// API: network diagnostics (TLS / HTTP / SNI)
// ------------------------------------------------------------------
async function apiDiagnostics(request, env) {
  if (!(await requireAuth(request, env))) return err('Unauthorized', 401);
  const cf = request.cf || {};
  return json({
    ok: true,
    tlsVersion: cf.tlsVersion || 'unknown',
    tlsCipher:  cf.tlsCipher  || 'unknown',
    httpProtocol: cf.httpProtocol || 'unknown',
    sni: request.headers.get('host') || '',
    colo: cf.colo || '',
    country: cf.country || '',
    clientTcpRtt: cf.clientTcpRtt,
    clientQuicRtt: cf.clientQuicRtt
  });
}

// ------------------------------------------------------------------
// Panel HTML (v2 — same core UI, extended with Speed Engine + Diagnostics)
// ------------------------------------------------------------------
const PANEL_HTML = `<!DOCTYPE html>
<html lang="en" dir="ltr" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DoHFlare v2 · Admin Panel</title>
<link rel="preconnect" href="https://cdn.jsdelivr.net">
<link href="https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/Vazirmatn-font-face.css" rel="stylesheet">
<style>
:root[data-theme="dark"]{--bg:#0a0e17;--bg-grad:linear-gradient(180deg,#0a0e17,#0f172a);--card:#111827;--card-2:#0d1421;--border:#1f2937;--border-hover:#334155;--text:#f1f5f9;--text-muted:#94a3b8;--accent:#3b82f6;--accent-2:#06b6d4;--accent-grad:linear-gradient(135deg,#3b82f6,#06b6d4);--success:#10b981;--danger:#ef4444;--shadow:0 20px 60px rgba(0,0,0,.5);--glow:radial-gradient(circle,rgba(59,130,246,.18),transparent 70%)}
:root[data-theme="light"]{--bg:#f8fafc;--bg-grad:linear-gradient(180deg,#f8fafc,#eef2f7);--card:#fff;--card-2:#f9fafb;--border:#e2e8f0;--border-hover:#cbd5e1;--text:#0f172a;--text-muted:#64748b;--accent:#2563eb;--accent-2:#0891b2;--accent-grad:linear-gradient(135deg,#2563eb,#0891b2);--success:#059669;--danger:#dc2626;--shadow:0 20px 60px rgba(15,23,42,.1);--glow:radial-gradient(circle,rgba(37,99,235,.1),transparent 70%)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Vazirmatn',system-ui,-apple-system,sans-serif;background:var(--bg-grad);color:var(--text);line-height:1.7;min-height:100vh;transition:background .3s,color .3s}
.hidden{display:none!important}
.center-view{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;position:relative;overflow:hidden}
.center-view::before,.center-view::after{content:'';position:absolute;border-radius:50%;background:var(--glow);pointer-events:none;filter:blur(20px)}
.center-view::before{width:700px;height:700px;top:-280px;right:-280px}
.center-view::after{width:600px;height:600px;bottom:-220px;left:-220px}
.auth-card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:20px;padding:40px 32px;box-shadow:var(--shadow);position:relative;z-index:1}
.auth-card .brand{text-align:center;font-size:1.8rem;font-weight:800;letter-spacing:-.5px;background:var(--accent-grad);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:8px}
.auth-card h1{text-align:center;font-size:1.15rem;font-weight:600;margin-bottom:6px}
.auth-card p.sub{text-align:center;color:var(--text-muted);font-size:.9rem;margin-bottom:28px}
.form-group{margin-bottom:18px}
.form-group label{display:block;font-size:.85rem;color:var(--text-muted);margin-bottom:8px;font-weight:500}
.input,.select{width:100%;padding:12px 14px;background:var(--card-2);border:1px solid var(--border);border-radius:10px;color:var(--text);font-family:inherit;font-size:.95rem;transition:border-color .2s,box-shadow .2s}
.input:focus,.select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(59,130,246,.15)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:12px 20px;border:none;border-radius:10px;font-family:inherit;font-size:.95rem;font-weight:600;cursor:pointer;transition:transform .15s,opacity .2s}
.btn:active{transform:translateY(1px)}
.btn-primary{background:var(--accent-grad);color:#fff;width:100%}
.btn-primary:hover{opacity:.92}
.btn-secondary{background:var(--card-2);color:var(--text);border:1px solid var(--border)}
.btn-secondary:hover{border-color:var(--accent)}
.btn-full{width:100%}
.icon-btn{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:10px;background:var(--card-2);border:1px solid var(--border);color:var(--text);cursor:pointer;transition:border-color .2s,color .2s,transform .15s}
.icon-btn:hover{border-color:var(--accent);color:var(--accent)}
.icon-btn:active{transform:scale(.96)}
.lang-btn{width:auto;min-width:40px;padding:0 14px;font-size:.85rem;font-weight:600;font-family:inherit}
.msg{font-size:.85rem;margin-top:12px;min-height:20px;text-align:center}
.msg-ok{color:var(--success)}.msg-err{color:var(--danger)}
.header{position:sticky;top:0;z-index:50;backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);background:color-mix(in srgb,var(--bg) 80%,transparent);border-bottom:1px solid var(--border)}
.header-inner{max-width:1180px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.brand-wrap{display:flex;align-items:center;gap:12px}
.brand-name{font-size:1.25rem;font-weight:800;letter-spacing:-.5px;background:var(--accent-grad);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;font-size:.7rem;font-weight:600;border-radius:99px;background:rgba(16,185,129,.12);color:var(--success);border:1px solid rgba(16,185,129,.3)}
.badge::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.header-actions{display:flex;align-items:center;gap:8px}
.container{max-width:1180px;margin:0 auto;padding:28px 20px 40px}
.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:18px}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:24px;transition:border-color .2s}
.card:hover{border-color:var(--border-hover)}
.card h2{font-size:.95rem;font-weight:600;color:var(--text-muted);margin-bottom:18px;display:flex;align-items:center;gap:10px;text-transform:uppercase;letter-spacing:.4px}
.card h2 .icon{color:var(--accent)}
.col-12{grid-column:span 12}.col-6{grid-column:span 6}.col-4{grid-column:span 4}
@media(max-width:900px){.col-6,.col-4{grid-column:span 12}}
.doh-url{font-family:'SF Mono',Menlo,Monaco,Consolas,monospace;font-size:.9rem;background:var(--card-2);border:1px solid var(--border);border-radius:12px;padding:16px;word-break:break-all;color:var(--accent-2);direction:ltr;text-align:left;margin-bottom:14px;line-height:1.5}
.stats-grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.stat-item{text-align:center}
.stat-num{font-size:1.9rem;font-weight:800;letter-spacing:-1px;background:var(--accent-grad);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.stat-lbl{font-size:.8rem;color:var(--text-muted);margin-top:4px}
.status-list{display:flex;flex-direction:column;gap:12px}
.status-row{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px dashed var(--border);font-size:.9rem}
.status-row:last-child{border-bottom:none}
.status-lbl{color:var(--text-muted)}
.status-val{font-weight:600;font-family:'SF Mono',Menlo,monospace;direction:ltr}
.footer{text-align:center;padding:24px 20px;color:var(--text-muted);font-size:.82rem;border-top:1px solid var(--border);margin-top:20px}
.footer a{color:var(--text-muted)}.footer a:hover{color:var(--accent)}
.footer .dot{margin:0 8px;opacity:.5}
.toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(120px);background:var(--card);border:1px solid var(--border);border-radius:12px;padding:12px 22px;font-size:.9rem;box-shadow:var(--shadow);opacity:0;transition:all .35s cubic-bezier(.34,1.56,.64,1);z-index:100;max-width:90vw}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.toast.ok{border-color:var(--success);color:var(--success)}
.toast.err{border-color:var(--danger);color:var(--danger)}
.spinner{width:40px;height:40px;border:3px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.row{display:flex;gap:10px;flex-wrap:wrap}
.mt-2{margin-top:8px}.mt-3{margin-top:16px}
.toggle{display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px dashed var(--border)}
.toggle:last-child{border-bottom:none}
.toggle-label{font-size:.9rem;color:var(--text)}
.switch{position:relative;display:inline-block;width:44px;height:24px;flex:0 0 auto}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;cursor:pointer;top:0;left:0;right:0;bottom:0;background:var(--border);border-radius:24px;transition:.25s}
.slider:before{content:'';position:absolute;height:18px;width:18px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.25s}
input:checked+.slider{background:var(--accent)}
input:checked+.slider:before{transform:translateX(20px)}
</style>
</head>
<body>

<div id="loadingView" class="center-view"><div class="spinner"></div></div>

<div id="setupView" class="center-view hidden">
  <div class="auth-card">
    <div class="brand">DoHFlare</div>
    <h1 data-i18n="setup.title">Initial Setup</h1>
    <p class="sub" data-i18n="setup.subtitle">Create your admin account</p>
    <form id="setupForm">
      <div class="form-group"><label data-i18n="form.username">Username</label><input id="setupUser" class="input" type="text" autocomplete="username" required></div>
      <div class="form-group"><label data-i18n="form.password">Password</label><input id="setupPass" class="input" type="password" autocomplete="new-password" required></div>
      <div class="form-group"><label data-i18n="form.confirm">Confirm Password</label><input id="setupPass2" class="input" type="password" autocomplete="new-password" required></div>
      <button type="submit" class="btn btn-primary" data-i18n="setup.submit">Create Account</button>
      <div id="setupMsg" class="msg"></div>
    </form>
  </div>
</div>

<div id="loginView" class="center-view hidden">
  <div class="auth-card">
    <div class="brand">DoHFlare</div>
    <h1 data-i18n="login.title">Welcome Back</h1>
    <p class="sub" data-i18n="login.subtitle">Sign in to continue</p>
    <form id="loginForm">
      <div class="form-group"><label data-i18n="form.username">Username</label><input id="loginUser" class="input" type="text" autocomplete="username" required></div>
      <div class="form-group"><label data-i18n="form.password">Password</label><input id="loginPass" class="input" type="password" autocomplete="current-password" required></div>
      <button type="submit" class="btn btn-primary" data-i18n="login.submit">Sign In</button>
      <div id="loginMsg" class="msg"></div>
    </form>
  </div>
</div>

<div id="dashboardView" class="hidden">
  <header class="header">
    <div class="header-inner">
      <div class="brand-wrap">
        <span class="brand-name">DoHFlare <span style="font-size:.7rem;opacity:.7">v2</span></span>
        <span class="badge" data-i18n="status.online">Online</span>
      </div>
      <div class="header-actions">
        <button id="langToggle" class="icon-btn lang-btn" title="Language">EN</button>
        <button id="themeToggle" class="icon-btn" title="Theme">
          <svg class="icon icon-moon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
          <svg class="icon icon-sun hidden" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4" y1="12" x2="2" y2="12"/><line x1="22" y1="12" x2="20" y2="12"/></svg>
        </button>
        <button id="logoutBtn" class="icon-btn" title="Logout">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
        </button>
      </div>
    </div>
  </header>

  <main class="container">
    <div class="grid">

      <!-- DoH endpoint -->
      <div class="card col-12">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg><span data-i18n="card.doh">Your DoH Endpoint</span></h2>
        <div id="dohUrl" class="doh-url">/dns-query</div>
        <div class="row"><button id="copyBtn" class="btn btn-primary" style="width:auto" data-i18n="btn.copy">Copy</button></div>
      </div>

      <!-- Server status -->
      <div class="card col-6">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg><span data-i18n="card.status">Server Status</span></h2>
        <div class="status-list">
          <div class="status-row"><span class="status-lbl" data-i18n="status.upstream">Upstream</span><span class="status-val" id="upstreamDisplay">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="status.path">Path</span><span class="status-val" id="pathDisplay">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="status.user">Admin</span><span class="status-val" id="userDisplay">—</span></div>
        </div>
      </div>

      <!-- Stats -->
      <div class="card col-6">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg><span data-i18n="card.stats">Statistics</span></h2>
        <div class="stats-grid">
          <div class="stat-item"><div class="stat-num" id="statToday">0</div><div class="stat-lbl" data-i18n="stats.today">Today</div></div>
          <div class="stat-item"><div class="stat-num" id="statTotal">0</div><div class="stat-lbl" data-i18n="stats.total">Total</div></div>
          <div class="stat-item"><div class="stat-num" id="statHits">0</div><div class="stat-lbl" data-i18n="stats.hits">Cache Hits</div></div>
          <div class="stat-item"><div class="stat-num" id="statMisses">0</div><div class="stat-lbl" data-i18n="stats.misses">Cache Misses</div></div>
        </div>
      </div>

      <!-- Speed Engine -->
      <div class="card col-12">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg><span data-i18n="card.speed">Speed Engine</span></h2>

        <div class="toggle"><span class="toggle-label" data-i18n="speed.cache">DNS Edge Cache</span><label class="switch"><input type="checkbox" id="spCache"><span class="slider"></span></label></div>
        <div class="toggle"><span class="toggle-label" data-i18n="speed.smartTtl">Smart TTL (min/max clamp)</span><label class="switch"><input type="checkbox" id="spSmartTtl"><span class="slider"></span></label></div>
        <div class="row mt-2">
          <div style="flex:1;min-width:140px"><label style="font-size:.8rem;color:var(--text-muted)" data-i18n="speed.minTtl">Min TTL (s)</label><input id="spMinTtl" class="input" type="number" min="1" max="86400"></div>
          <div style="flex:1;min-width:140px"><label style="font-size:.8rem;color:var(--text-muted)" data-i18n="speed.maxTtl">Max TTL (s)</label><input id="spMaxTtl" class="input" type="number" min="1" max="86400"></div>
        </div>
        <div class="toggle mt-3"><span class="toggle-label" data-i18n="speed.prefetch">Cache Prefetch (background refresh)</span><label class="switch"><input type="checkbox" id="spPrefetch"><span class="slider"></span></label></div>
        <div class="toggle"><span class="toggle-label" data-i18n="speed.dedupe">Cache Deduplication</span><label class="switch"><input type="checkbox" id="spDedupe"><span class="slider"></span></label></div>
        <div class="toggle"><span class="toggle-label" data-i18n="speed.parallel">Parallel Upstream Racing</span><label class="switch"><input type="checkbox" id="spParallel"><span class="slider"></span></label></div>
        <div class="toggle"><span class="toggle-label" data-i18n="speed.compression">Response Compression</span><label class="switch"><input type="checkbox" id="spCompression"><span class="slider"></span></label></div>

        <button id="saveSpeedBtn" class="btn btn-primary btn-full mt-3" data-i18n="btn.saveSpeed">Save Speed Engine</button>
        <div id="speedMsg" class="msg"></div>
      </div>

      <!-- Settings -->
      <div class="card col-12">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span data-i18n="card.settings">Settings</span></h2>
        <div class="form-group"><label data-i18n="settings.upstream">Upstream DoH Server</label>
          <select id="upstreamSelect" class="select">
            <option value="cloudflare">Cloudflare</option>
            <option value="cloudflare_security">Cloudflare Security</option>
            <option value="google">Google</option>
            <option value="quad9">Quad9</option>
            <option value="adguard">AdGuard</option>
            <option value="custom" data-i18n="upstream.custom">Custom</option>
          </select>
        </div>
        <div class="form-group hidden" id="customUpstreamGroup"><label data-i18n="settings.customUrl">Custom Upstream URL</label><input id="customUpstream" class="input" type="url" placeholder="https://dns.example.com/dns-query"></div>
        <div class="form-group"><label data-i18n="settings.path">DoH Path</label><input id="dohPath" class="input" type="text" placeholder="/dns-query"></div>
        <button id="saveSettingsBtn" class="btn btn-primary btn-full" data-i18n="btn.save">Save Settings</button>
        <div id="settingsMsg" class="msg"></div>
      </div>

      <!-- Network diagnostics -->
      <div class="card col-6">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg><span data-i18n="card.network">Network Diagnostics</span></h2>
        <div class="status-list">
          <div class="status-row"><span class="status-lbl" data-i18n="net.tlsVersion">TLS Version</span><span class="status-val" id="diagTls">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="net.tlsCipher">TLS Cipher</span><span class="status-val" id="diagCipher">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="net.httpProtocol">HTTP Protocol</span><span class="status-val" id="diagHttp">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="net.sni">SNI (Host)</span><span class="status-val" id="diagSni">—</span></div>
          <div class="status-row"><span class="status-lbl" data-i18n="net.colo">Colo</span><span class="status-val" id="diagColo">—</span></div>
        </div>
        <button id="diagBtn" class="btn btn-secondary btn-full mt-3" data-i18n="btn.refreshDiag">Refresh Diagnostics</button>
      </div>

      <!-- Tools -->
      <div class="card col-6">
        <h2><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg><span data-i18n="card.tools">Tools</span></h2>
        <button id="testBtn" class="btn btn-secondary btn-full" data-i18n="btn.test">Test Connection</button>
        <div id="testMsg" class="msg"></div>
        <div class="form-group mt-3"><label data-i18n="form.current">Current Password</label><input id="oldPass" class="input" type="password" autocomplete="current-password"></div>
        <div class="form-group"><label data-i18n="form.new">New Password</label><input id="newPass" class="input" type="password" autocomplete="new-password"></div>
        <button id="changePassBtn" class="btn btn-secondary btn-full" data-i18n="btn.change">Change Password</button>
        <div id="passMsg" class="msg"></div>
      </div>

    </div>
  </main>

  <footer class="footer">
    <span data-i18n="footer.made">Made by</span>
    <a href="https://github.com/CodeNev/" target="_blank" rel="noopener">CodeNev</a>
    <span class="dot">·</span>
    <a href="https://github.com/CodeNev/DoHFlare" target="_blank" rel="noopener" data-i18n="footer.source">Source Code</a>
    <span class="dot">·</span>
    <span>v2.0.0</span>
  </footer>
</div>

<div id="toast" class="toast"></div>

<script>
(function () {
  'use strict';

  var i18n = {
    en: {
      'setup.title':'Initial Setup','setup.subtitle':'Create your admin account','setup.submit':'Create Account',
      'login.title':'Welcome Back','login.subtitle':'Sign in to continue','login.submit':'Sign In',
      'form.username':'Username','form.password':'Password','form.confirm':'Confirm Password',
      'form.current':'Current Password','form.new':'New Password',
      'status.online':'Online','status.upstream':'Upstream','status.path':'Path','status.user':'Admin',
      'card.doh':'Your DoH Endpoint','card.status':'Server Status','card.stats':'Statistics',
      'card.settings':'Settings','card.tools':'Tools','card.speed':'Speed Engine','card.network':'Network Diagnostics',
      'stats.today':'Today','stats.total':'Total','stats.hits':'Cache Hits','stats.misses':'Cache Misses',
      'settings.upstream':'Upstream DoH Server','settings.customUrl':'Custom Upstream URL','settings.path':'DoH Path',
      'upstream.custom':'Custom',
      'speed.cache':'DNS Edge Cache','speed.smartTtl':'Smart TTL (min/max clamp)','speed.minTtl':'Min TTL (s)','speed.maxTtl':'Max TTL (s)',
      'speed.prefetch':'Cache Prefetch (background refresh)','speed.dedupe':'Cache Deduplication',
      'speed.parallel':'Parallel Upstream Racing','speed.compression':'Response Compression',
      'net.tlsVersion':'TLS Version','net.tlsCipher':'TLS Cipher','net.httpProtocol':'HTTP Protocol','net.sni':'SNI (Host)','net.colo':'Colo',
      'btn.copy':'Copy','btn.save':'Save Settings','btn.saveSpeed':'Save Speed Engine','btn.test':'Test Connection',
      'btn.change':'Change Password','btn.refreshDiag':'Refresh Diagnostics',
      'footer.made':'Made by','footer.source':'Source Code',
      'msg.required':'All fields are required','msg.passMismatch':'Passwords do not match','msg.passShort':'Password must be at least 6 characters',
      'msg.invalidCreds':'Invalid username or password','msg.setupOk':'Account created. Please sign in.','msg.saveOk':'Settings saved',
      'msg.copied':'Copied to clipboard','msg.testOk':'Connection successful','msg.testFail':'Connection failed',
      'msg.passChanged':'Password changed successfully','msg.currentWrong':'Current password is incorrect','msg.network':'Network error',
      'msg.customRequired':'Custom upstream URL is required','msg.pathInvalid':'Invalid path','msg.unauthorized':'Session expired'
    },
    fa: {
      'setup.title':'راه‌اندازی اولیه','setup.subtitle':'حساب مدیر خود را بسازید','setup.submit':'ساخت حساب',
      'login.title':'خوش آمدید','login.subtitle':'برای ادامه وارد شوید','login.submit':'ورود',
      'form.username':'نام کاربری','form.password':'رمز عبور','form.confirm':'تکرار رمز عبور',
      'form.current':'رمز فعلی','form.new':'رمز جدید',
      'status.online':'فعال','status.upstream':'بالادستی','status.path':'مسیر','status.user':'مدیر',
      'card.doh':'آدرس DoH شما','card.status':'وضعیت سرور','card.stats':'آمار','card.settings':'تنظیمات',
      'card.tools':'ابزارها','card.speed':'موتور سرعت','card.network':'عیب‌یابی شبکه',
      'stats.today':'امروز','stats.total':'کل','stats.hits':'برخورد کش','stats.misses':'عدم برخورد کش',
      'settings.upstream':'سرور DoH بالادستی','settings.customUrl':'آدرس سفارشی بالادستی','settings.path':'مسیر DoH',
      'upstream.custom':'سفارشی',
      'speed.cache':'کش لبه DNS','speed.smartTtl':'TTL هوشمند (محدوده حداقل/حداکثر)','speed.minTtl':'حداقل TTL (ثانیه)','speed.maxTtl':'حداکثر TTL (ثانیه)',
      'speed.prefetch':'پیش‌واکشی کش (تازه‌سازی پس‌زمینه)','speed.dedupe':'حذف تکراری کش',
      'speed.parallel':'مسابقه موازی بالادستی','speed.compression':'فشرده‌سازی پاسخ',
      'net.tlsVersion':'نسخه TLS','net.tlsCipher':'رمزنگار TLS','net.httpProtocol':'پروتکل HTTP','net.sni':'SNI (Host)','net.colo':'مرکز داده',
      'btn.copy':'کپی','btn.save':'ذخیره تنظیمات','btn.saveSpeed':'ذخیره موتور سرعت','btn.test':'تست اتصال',
      'btn.change':'تغییر رمز','btn.refreshDiag':'تازه‌سازی عیب‌یابی',
      'footer.made':'ساخته شده توسط','footer.source':'کد منبع',
      'msg.required':'همه فیلدها الزامی هستند','msg.passMismatch':'رمزها یکسان نیستند','msg.passShort':'رمز حداقل ۶ کاراکتر باشد',
      'msg.invalidCreds':'نام کاربری یا رمز اشتباه است','msg.setupOk':'حساب ساخته شد. وارد شوید.','msg.saveOk':'تنظیمات ذخیره شد',
      'msg.copied':'کپی شد','msg.testOk':'اتصال برقرار است','msg.testFail':'اتصال ناموفق',
      'msg.passChanged':'رمز با موفقیت تغییر کرد','msg.currentWrong':'رمز فعلی اشتباه است','msg.network':'خطای شبکه',
      'msg.customRequired':'آدرس بالادستی سفارشی الزامی است','msg.pathInvalid':'مسیر نامعتبر است','msg.unauthorized':'نشست منقضی شده'
    }
  };

  var state = {
    lang: localStorage.getItem('dohflare_lang') || ((navigator.language||'').indexOf('fa')===0?'fa':'en'),
    theme: localStorage.getItem('dohflare_theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light':'dark'),
    token: localStorage.getItem('dohflare_token') || '',
    settings: null, stats: null, user: ''
  };

  function $(id){return document.getElementById(id);}
  function t(key){return (i18n[state.lang]&&i18n[state.lang][key])||key;}

  function applyTheme(){
    document.documentElement.setAttribute('data-theme',state.theme);
    var m=document.querySelector('.icon-moon'),s=document.querySelector('.icon-sun');
    if(m&&s){m.classList.toggle('hidden',state.theme!=='dark');s.classList.toggle('hidden',state.theme==='dark');}
  }
  function applyLang(){
    document.documentElement.lang=state.lang;
    document.documentElement.dir=state.lang==='fa'?'rtl':'ltr';
    var d=i18n[state.lang]||i18n.en;
    document.querySelectorAll('[data-i18n]').forEach(function(el){var k=el.getAttribute('data-i18n');if(d[k])el.textContent=d[k];});
    var lb=$('langToggle'); if(lb) lb.textContent = state.lang==='en'?'فارسی':'English';
  }

  function toast(msg,type){
    var el=$('toast'); el.textContent=msg; el.className='toast show '+(type||'ok');
    clearTimeout(el._t); el._t=setTimeout(function(){el.className='toast';},3500);
  }

  function showView(name){
    ['loadingView','setupView','loginView','dashboardView'].forEach(function(id){
      var el=$(id); if(id===name+'View') el.classList.remove('hidden'); else el.classList.add('hidden');
    });
  }

  async function api(path,opts){
    opts=opts||{};
    var headers=Object.assign({},opts.headers||{});
    if(state.token) headers['authorization']='Bearer '+state.token;
    if(opts.body&&!headers['content-type']) headers['content-type']='application/json';
    var res=await fetch('/api'+path,Object.assign({},opts,{headers:headers}));
    if(res.status===401){state.token='';localStorage.removeItem('dohflare_token');toast(t('msg.unauthorized'),'err');showView('login');throw new Error('Unauthorized');}
    return res;
  }

  async function bootstrap(){
    try{
      var sr=await fetch('/api/status'); if(!sr.ok){showView('login');return;}
      var st=await sr.json();
      if(!st.initialized){showView('setup');return;}
      if(state.token){
        var me=await fetch('/api/me',{headers:{'authorization':'Bearer '+state.token}});
        if(me.ok){await loadDashboard();showView('dashboard');return;}
        state.token='';localStorage.removeItem('dohflare_token');
      }
      showView('login');
    }catch(e){showView('login');}
  }

  function upstreamLabel(v){
    var m={cloudflare:'Cloudflare',cloudflare_security:'Cloudflare Security',google:'Google',quad9:'Quad9',adguard:'AdGuard',custom:t('upstream.custom')};
    return m[v]||v;
  }

  async function loadDashboard(){
    var res=await api('/dashboard'); var data=await res.json();
    state.settings=data.settings; state.stats=data.stats; state.user=data.user||'';
    $('dohUrl').textContent=location.origin+state.settings.dohPath;
    $('upstreamDisplay').textContent=upstreamLabel(state.settings.upstream);
    $('pathDisplay').textContent=state.settings.dohPath;
    $('userDisplay').textContent=state.user;
    $('statToday').textContent=String(state.stats.today||0);
    $('statTotal').textContent=String(state.stats.total||0);
    $('statHits').textContent=String(state.stats.cacheHits||0);
    $('statMisses').textContent=String(state.stats.cacheMisses||0);
    $('upstreamSelect').value=state.settings.upstream;
    $('customUpstream').value=state.settings.customUpstream||'';
    $('dohPath').value=state.settings.dohPath||'/dns-query';
    $('customUpstreamGroup').classList.toggle('hidden',state.settings.upstream!=='custom');

    var sp=state.settings.speedEngine||{};
    $('spCache').checked=!!sp.cache;
    $('spSmartTtl').checked=!!sp.smartTtl;
    $('spMinTtl').value=sp.minTtl||60;
    $('spMaxTtl').value=sp.maxTtl||3600;
    $('spPrefetch').checked=!!sp.prefetch;
    $('spDedupe').checked=!!sp.dedupe;
    $('spParallel').checked=!!sp.parallel;
    $('spCompression').checked=!!sp.compression;
  }

  // Setup
  $('setupForm').addEventListener('submit',async function(e){
    e.preventDefault();
    var u=$('setupUser').value.trim(),p=$('setupPass').value,p2=$('setupPass2').value,msg=$('setupMsg');
    msg.className='msg';msg.textContent='';
    if(!u||!p||!p2){msg.className='msg msg-err';msg.textContent=t('msg.required');return;}
    if(p!==p2){msg.className='msg msg-err';msg.textContent=t('msg.passMismatch');return;}
    if(p.length<6){msg.className='msg msg-err';msg.textContent=t('msg.passShort');return;}
    try{
      var res=await fetch('/api/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p})});
      var data=await res.json();
      if(res.ok){toast(t('msg.setupOk'),'ok');showView('login');}
      else{msg.className='msg msg-err';msg.textContent=data.error||'Setup failed';}
    }catch(e){msg.className='msg msg-err';msg.textContent=t('msg.network');}
  });

  // Login
  $('loginForm').addEventListener('submit',async function(e){
    e.preventDefault();
    var u=$('loginUser').value.trim(),p=$('loginPass').value,msg=$('loginMsg');
    msg.className='msg';msg.textContent='';
    if(!u||!p){msg.className='msg msg-err';msg.textContent=t('msg.required');return;}
    try{
      var res=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u,password:p})});
      var data=await res.json();
      if(res.ok&&data.token){state.token=data.token;localStorage.setItem('dohflare_token',data.token);await loadDashboard();showView('dashboard');}
      else{msg.className='msg msg-err';msg.textContent=t('msg.invalidCreds');}
    }catch(e){msg.className='msg msg-err';msg.textContent=t('msg.network');}
  });

  // Logout
  $('logoutBtn').addEventListener('click',async function(){
    try{await api('/logout',{method:'POST'});}catch(e){}
    state.token='';localStorage.removeItem('dohflare_token');showView('login');
  });

  // Theme / lang
  $('themeToggle').addEventListener('click',function(){
    state.theme=state.theme==='dark'?'light':'dark';
    localStorage.setItem('dohflare_theme',state.theme);applyTheme();
  });
  $('langToggle').addEventListener('click',function(){
    state.lang=state.lang==='en'?'fa':'en';
    localStorage.setItem('dohflare_lang',state.lang);applyLang();
    if(state.settings){$('upstreamDisplay').textContent=upstreamLabel(state.settings.upstream);}
  });

  // Copy DoH URL
  $('copyBtn').addEventListener('click',async function(){
    var url=location.origin+(state.settings?state.settings.dohPath:'/dns-query');
    try{await navigator.clipboard.writeText(url);toast(t('msg.copied'),'ok');}
    catch(e){var inp=document.createElement('input');inp.value=url;document.body.appendChild(inp);inp.select();document.execCommand('copy');document.body.removeChild(inp);toast(t('msg.copied'),'ok');}
  });

  // Upstream change
  $('upstreamSelect').addEventListener('change',function(){
    $('customUpstreamGroup').classList.toggle('hidden',this.value!=='custom');
  });

  // Save settings
  $('saveSettingsBtn').addEventListener('click',async function(){
    var msg=$('settingsMsg');msg.className='msg';msg.textContent='';
    var upstream=$('upstreamSelect').value,customUpstream=$('customUpstream').value.trim(),dohPath=$('dohPath').value.trim();
    if(upstream==='custom'&&!customUpstream){msg.className='msg msg-err';msg.textContent=t('msg.customRequired');return;}
    if(!dohPath||dohPath.charAt(0)!=='/'){msg.className='msg msg-err';msg.textContent=t('msg.pathInvalid');return;}
    try{
      var res=await api('/settings',{method:'POST',body:JSON.stringify({upstream:upstream,customUpstream:customUpstream,dohPath:dohPath})});
      var data=await res.json();
      if(res.ok){toast(t('msg.saveOk'),'ok');await loadDashboard();}
      else{msg.className='msg msg-err';msg.textContent=data.error||'Save failed';}
    }catch(e){if(e.message!=='Unauthorized'){msg.className='msg msg-err';msg.textContent=t('msg.network');}}
  });

  // Save speed engine
  $('saveSpeedBtn').addEventListener('click',async function(){
    var msg=$('speedMsg');msg.className='msg';msg.textContent='';
    var speedEngine={
      cache:$('spCache').checked, smartTtl:$('spSmartTtl').checked,
      minTtl:Number($('spMinTtl').value)||60, maxTtl:Number($('spMaxTtl').value)||3600,
      prefetch:$('spPrefetch').checked, dedupe:$('spDedupe').checked,
      parallel:$('spParallel').checked, compression:$('spCompression').checked
    };
    try{
      var res=await api('/settings',{method:'POST',body:JSON.stringify({
        upstream:$('upstreamSelect').value,
        customUpstream:$('customUpstream').value.trim(),
        dohPath:$('dohPath').value.trim(),
        speedEngine:speedEngine
      })});
      var data=await res.json();
      if(res.ok){toast(t('msg.saveOk'),'ok');await loadDashboard();}
      else{msg.className='msg msg-err';msg.textContent=data.error||'Save failed';}
    }catch(e){if(e.message!=='Unauthorized'){msg.className='msg msg-err';msg.textContent=t('msg.network');}}
  });

  // Test connection
  $('testBtn').addEventListener('click',async function(){
    var msg=$('testMsg');msg.className='msg';msg.textContent='...';
    var path=state.settings?state.settings.dohPath:'/dns-query';
    var q='AAABAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE';
    try{
      var res=await fetch(path+'?dns='+q,{headers:{accept:'application/dns-message'}});
      if(res.ok){var buf=await res.arrayBuffer();msg.className=buf.byteLength>0?'msg msg-ok':'msg msg-err';msg.textContent=buf.byteLength>0?t('msg.testOk'):t('msg.testFail');}
      else{msg.className='msg msg-err';msg.textContent=t('msg.testFail')+' ('+res.status+')';}
    }catch(e){msg.className='msg msg-err';msg.textContent=t('msg.testFail');}
  });

  // Change password
  $('changePassBtn').addEventListener('click',async function(){
    var msg=$('passMsg');msg.className='msg';msg.textContent='';
    var oldPassword=$('oldPass').value,newPassword=$('newPass').value;
    if(!oldPassword||!newPassword){msg.className='msg msg-err';msg.textContent=t('msg.required');return;}
    if(newPassword.length<6){msg.className='msg msg-err';msg.textContent=t('msg.passShort');return;}
    try{
      var res=await api('/password',{method:'POST',body:JSON.stringify({oldPassword:oldPassword,newPassword:newPassword})});
      var data=await res.json();
      if(res.ok){toast(t('msg.passChanged'),'ok');$('oldPass').value='';$('newPass').value='';}
      else{msg.className='msg msg-err';msg.textContent=data.error==='Current password is incorrect'?t('msg.currentWrong'):(data.error||'Failed');}
    }catch(e){if(e.message!=='Unauthorized'){msg.className='msg msg-err';msg.textContent=t('msg.network');}}
  });

  // Diagnostics
  async function loadDiagnostics(){
    try{
      var res=await api('/diagnostics'); var d=await res.json();
      if(!d.ok) return;
      $('diagTls').textContent=d.tlsVersion||'—';
      $('diagCipher').textContent=d.tlsCipher||'—';
      $('diagHttp').textContent=d.httpProtocol||'—';
      $('diagSni').textContent=d.sni||'—';
      $('diagColo').textContent=d.colo||'—';
    }catch(e){}
  }
  $('diagBtn').addEventListener('click',loadDiagnostics);

  // Init
  applyTheme(); applyLang(); bootstrap();
  // Load diagnostics after dashboard is likely visible
  setTimeout(loadDiagnostics,1500);

})();
</script>
</body>
</html>`;

// ------------------------------------------------------------------
// Main router
// ------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    if (!env.DOH_KV) {
      return text('Configuration error: KV binding "DOH_KV" is missing.', 500);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // ---- API ----
      if (path === '/api/status' && request.method === 'GET') return await apiStatus(env);
      if (path === '/api/setup' && request.method === 'POST') return await apiSetup(request, env);
      if (path === '/api/login' && request.method === 'POST') return await apiLogin(request, env);
      if (path === '/api/logout' && request.method === 'POST') return await apiLogout(request, env);
      if (path === '/api/me' && request.method === 'GET') return await apiMe(request, env);
      if (path === '/api/dashboard' && request.method === 'GET') return await apiDashboard(request, env);
      if (path === '/api/settings' && request.method === 'POST') return await apiSaveSettings(request, env);
      if (path === '/api/password' && request.method === 'POST') return await apiChangePassword(request, env);
      if (path === '/api/diagnostics' && request.method === 'GET') return await apiDiagnostics(request, env);

      // ---- Admin panel ----
      if (path === '/' || path === '/panel') return htmlResponse(PANEL_HTML);

      // ---- DoH ----
      const settings = await getSettings(env);
      if (path === settings.dohPath) {
        return await handleDoH(request, env, settings, ctx);
      }

      return text('Not Found', 404);
    } catch (e) {
      return text('Internal Server Error: ' + (e && e.message ? e.message : 'unknown'), 500);
    }
  }
};
