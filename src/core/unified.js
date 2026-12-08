// Unified server catalog: one verified list from the community repository.
// Every entry is already checked end-to-end there, so the extension tries this
// list first and only falls back to the older free/seeded sources.
//
// fetchUnified() never throws: on a network error it serves the cached copy,
// and without a cache it serves the built-in seed.

import { isHost, isPort, serverId } from './servers.js';
import { UNIFIED_SEED } from './unified-seed.js';
import { requestSessionForKey } from './free-servers.js';
import { attachAnonVpnCreds } from './anonvpn.js';

export const CATALOG_URL = 'https://raw.githubusercontent.com/Arachundr/nu-vpn-pogodi-catalog/master/servers.json';

const CACHE_KEY = 'unifiedCache';
const CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

// Basic credentials for the catalog's needs_auth Bunny nodes, keyed by node
// `key`. A successful session lives for its ttlSeconds (~30 min); a failure is
// remembered briefly so a dead endpoint is not hammered on every pool read.
const CREDS_KEY = 'bunnyCreds';
const CRED_RETRY_MS = 60 * 1000;
const CRED_PARALLEL = 6;

function cacheArea() {
  return chrome.storage.local;
}

function readCache() {
  return new Promise(resolve => {
    try {
      cacheArea().get([CACHE_KEY], result => resolve(result && result[CACHE_KEY]));
    } catch {
      resolve(null);
    }
  });
}

function writeCache(at, data) {
  return new Promise(resolve => {
    try {
      cacheArea().set({ [CACHE_KEY]: { at, data } }, () => resolve());
    } catch {
      resolve();
    }
  });
}

function readCreds() {
  return new Promise(resolve => {
    try {
      cacheArea().get([CREDS_KEY], result => resolve((result && result[CREDS_KEY]) || {}));
    } catch {
      resolve({});
    }
  });
}

function writeCreds(creds) {
  return new Promise(resolve => {
    try {
      cacheArea().set({ [CREDS_KEY]: creds }, () => resolve());
    } catch {
      resolve();
    }
  });
}

function isBunnyAuth(server) {
  return Boolean(server && server.needsAuth === true && server.source === 'bunny' && server.key);
}

/**
 * Attaches Basic credentials to needs_auth Bunny nodes. A valid cached session
 * is reused; the rest are requested through the same endpoint as the free
 * servers. Nodes whose session cannot be obtained (503, timeout) are left out of
 * the returned list, so the engine skips them instead of bouncing off a 407.
 * Nodes from other sources (e.g. dp, which has no token endpoint here) pass
 * through untouched.
 */
async function hydrateBunnyCredentials(servers) {
  if (!Array.isArray(servers) || servers.length === 0) return servers;
  const targets = servers.filter(isBunnyAuth);
  if (targets.length === 0) return servers;

  const now = Date.now();
  const cache = await readCreds();
  const resolved = new Map();
  const pending = [];
  const seen = new Set();
  for (const server of targets) {
    if (seen.has(server.key)) continue;
    seen.add(server.key);
    const entry = cache[server.key];
    if (entry && entry.username && Number(entry.expiresAt) > now) {
      resolved.set(server.key, entry);
    } else if (!entry || !(Number(entry.retryAt) > now)) {
      pending.push(server.key);
    }
  }

  const fresh = {};
  let cursor = 0;
  async function runner() {
    for (;;) {
      const index = cursor++;
      if (index >= pending.length) return;
      const key = pending[index];
      const data = await requestSessionForKey(key).catch(() => null);
      const auth = data && data.auth;
      if (auth && auth.username) {
        const ttl = Number(auth.ttlSeconds) > 0 ? Number(auth.ttlSeconds) : 1800;
        const entry = {
          username: String(auth.username),
          password: String(auth.password || ''),
          expiresAt: Date.now() + ttl * 1000,
        };
        resolved.set(key, entry);
        fresh[key] = entry;
      } else {
        fresh[key] = { retryAt: Date.now() + CRED_RETRY_MS };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CRED_PARALLEL, pending.length) }, runner));

  if (pending.length > 0) {
    const next = {};
    for (const [key, entry] of Object.entries({ ...cache, ...fresh })) {
      if (entry && entry.username && Number(entry.expiresAt) > now) next[key] = entry;
      else if (entry && Number(entry.retryAt) > now) next[key] = entry;
    }
    await writeCreds(next);
  }

  const out = [];
  for (const server of servers) {
    if (!isBunnyAuth(server)) {
      out.push(server);
      continue;
    }
    const entry = resolved.get(server.key);
    if (!entry || !entry.username) continue;
    out.push({ ...server, username: entry.username, password: entry.password });
  }
  return out;
}

// Bunny first (its own cache/retry), then AnonVPN. With no AnonVPN nodes this
// performs zero network requests.
async function hydrateCredentials(servers) {
  return attachAnonVpnCreds(await hydrateBunnyCredentials(servers));
}

function toServer(raw, source, key) {
  if (!raw || typeof raw !== 'object' || raw.status !== 'ok') return null;
  const host = String(raw.host || '').toLowerCase();
  const port = Number(raw.port);
  if (!isHost(host) || !isPort(port)) return null;
  const ping = Number(raw.ping_ms);
  const pingMs = raw.ping_ms !== null && raw.ping_ms !== undefined && Number.isFinite(ping) ? ping : null;
  return {
    id: serverId(host, port),
    host,
    port,
    scheme: raw.scheme === 'https' ? 'https' : 'http',
    needsAuth: raw.needs_auth === true,
    label: typeof raw.label === 'string' && raw.label.trim()
      ? raw.label.trim().slice(0, 60)
      : `${source}:${key || host}`,
    ...(typeof raw.place === 'string' && raw.place.trim() ? { place: raw.place.trim().slice(0, 60) } : {}),
    ...(typeof raw.short === 'string' && raw.short.trim() ? { short: raw.short.trim().slice(0, 8) } : {}),
    source: String(raw.source || source || 'unified').slice(0, 32),
    ...(key ? { key: String(key).slice(0, 64) } : {}),
    ...(pingMs !== null ? { pingMs } : {}),
    status: 'ok',
  };
}

const SOURCE_PRIORITY = { bunny: 0, censor: 1, dp: 2, rusvpn: 3, anonvpn: 4, browsec: 5 };

function sourceRank(server) {
  const rank = SOURCE_PRIORITY[server.source];
  return Number.isInteger(rank) ? rank : 6;
}

/** One row per host:port; the preferred source wins regardless of list order. */
function dedupeByEndpoint(servers) {
  const best = new Map();
  for (const server of servers) {
    const prev = best.get(server.id);
    if (!prev || sourceRank(server) < sourceRank(prev)) best.set(server.id, server);
  }
  return [...best.values()];
}

/**
 * Keeps only verified entries (status === "ok"), drops every other status
 * (fail / leak / anything unknown) and invalid host/port, collapses duplicate
 * host:port rows by source priority, then orders by the measured ping so the
 * fastest server is tried first.
 */
export function parseUnifiedCatalog(data) {
  const list = Array.isArray(data) ? data
    : data && Array.isArray(data.servers) ? data.servers
      : [];
  const servers = [];
  for (const item of list) {
    const server = toServer(item, (item && item.source) || 'unified', item && item.key);
    if (server) servers.push(server);
  }
  const unique = dedupeByEndpoint(servers);
  unique.sort((a, b) => (a.pingMs ?? Infinity) - (b.pingMs ?? Infinity));
  return unique;
}

/** The static fallback list, in the same shape as a parsed catalog. */
export function seedUnifiedServers() {
  return UNIFIED_SEED.map(item => toServer({
    host: item.host,
    port: item.port,
    scheme: item.scheme,
    needs_auth: item.needs_auth,
    ping_ms: item.ping,
    label: `${item.source}:${item.id}`,
    source: item.source,
    status: 'ok',
  }, item.source, item.id));
}

async function fetchCatalog() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(CATALOG_URL, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`http_${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns { servers, at, fromCache }. A fresh cache wins unless `force`; a
 * network failure falls back to any cache, then to the built-in seed.
 */
export async function fetchUnified({ force = false } = {}) {
  try {
    const now = Date.now();
    let cache = await readCache();
    if (!force && cache && cache.data && now - Number(cache.at) < CACHE_TTL_MS) {
      const servers = parseUnifiedCatalog(cache.data);
      if (servers.length > 0) {
        return { servers: await hydrateCredentials(servers), at: Number(cache.at) || 0, fromCache: true };
      }
    }

    try {
      const data = await fetchCatalog();
      const servers = parseUnifiedCatalog(data);
      if (servers.length === 0) throw new Error('empty_catalog');
      const at = Date.now();
      await writeCache(at, data);
      return { servers: await hydrateCredentials(servers), at, fromCache: false };
    } catch {
      // Serve the last good copy below.
    }

    cache = cache || await readCache();
    if (cache && cache.data) {
      const servers = parseUnifiedCatalog(cache.data);
      if (servers.length > 0) {
        return { servers: await hydrateCredentials(servers), at: Number(cache.at) || 0, fromCache: true };
      }
    }

    return { servers: await hydrateCredentials(seedUnifiedServers()), at: 0, fromCache: false };
  } catch {
    return { servers: await hydrateCredentials(seedUnifiedServers()), at: 0, fromCache: false };
  }
}
