// Free exit servers, fetched live from a public service.
//
// The public service (bal.clause.su) hands out free exits (Germany / Austria /
// Netherlands) as short-lived sessions: POST the server key, get back host:port
// plus a Basic username/password valid for ~30 minutes. This module repeats that
// request so the extension can offer the real free servers on top of its own
// pool.
//
// The server list itself comes from the catalog API, ordered by live load. No
// account, no premium grant: these keys answer without any token. If the
// service is unreachable we fall back to the cached copy, then to nothing.

import { migrateKeys } from './storage.js';
import { fetchCatalog, fetchLoads, countryForKey } from './catalog.js';

const SESSION_URL = 'https://bal.clause.su/api/proxy-session/v2';
const CACHE_KEY = 'freeCache';
const INSTALL_ID_KEY = 'installId';
const FETCH_TIMEOUT_MS = 6000;
const VERSION = '2.0.75';

const PINNED_KEYS = Object.freeze(['frankfurt', 'vienna_free', 'netherlands_free']);
const MAX_KEYS = 18;
const MAX_PARALLEL = 10;

function randomInstallId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function getInstallId() {
  await migrateKeys();
  const area = chrome.storage.local;
  const stored = await new Promise(resolve => {
    area.get([INSTALL_ID_KEY], result => resolve(result && result[INSTALL_ID_KEY]));
  });
  if (typeof stored === 'string' && stored.length >= 8) return stored;
  const fresh = randomInstallId();
  await new Promise(resolve => area.set({ [INSTALL_ID_KEY]: fresh }, resolve));
  return fresh;
}

async function readCache() {
  await migrateKeys();
  const area = chrome.storage.local;
  const result = await new Promise(resolve => area.get([CACHE_KEY], r => resolve(r && r[CACHE_KEY])));
  if (!result || !Array.isArray(result.servers)) return null;
  return result;
}

async function writeCache(servers, expiresAt) {
  const area = chrome.storage.local;
  await new Promise(resolve => area.set({ [CACHE_KEY]: { at: Date.now(), expiresAt, servers } }, resolve));
}

async function requestSession(key, installId) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(SESSION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actualServer: key,
        installId,
        version: VERSION,
        client: 'chrome-extension',
        supportedProxySchemes: ['http'],
      }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || data.success !== true || !data.server || !data.auth) return null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function toServer(def, data) {
  const host = String(data.server.host || '').toLowerCase();
  const port = Number(data.server.port);
  if (!host || !Number.isInteger(port) || port <= 0) return null;
  const username = String(data.auth.username || '');
  const password = String(data.auth.password || '');
  return {
    id: `${host}:${port}`,
    host,
    port,
    scheme: data.server.scheme === 'https' ? 'https' : 'http',
    country: def.country,
    label: `${def.country} · ${host}:${port}`,
    note: 'Бесплатный сервер',
    username,
    password,
    source: 'free',
    pinned: def.pinned === true,
    seed: true,
  };
}

// Pinned first, then the freest keys; keys without load data go last.
function buildDefs(catalogKeys, loads) {
  const present = new Set(catalogKeys);
  const ranked = [...catalogKeys].sort((a, b) => {
    const aHas = Number.isFinite(loads[a]);
    const bHas = Number.isFinite(loads[b]);
    if (aHas && bHas) return loads[a] - loads[b];
    if (aHas) return -1;
    if (bHas) return 1;
    return 0;
  });
  const pinned = PINNED_KEYS.filter(key => present.has(key));
  const rest = ranked.filter(key => !PINNED_KEYS.includes(key));
  return [...pinned, ...rest].slice(0, MAX_KEYS).map(key => ({
    key,
    country: countryForKey(key),
    pinned: PINNED_KEYS.includes(key),
  }));
}

// At most MAX_PARALLEL session requests in flight. A failed key just yields null.
async function collectSessions(defs, installId) {
  const results = new Array(defs.length).fill(null);
  let cursor = 0;
  async function runner() {
    for (;;) {
      const index = cursor++;
      if (index >= defs.length) return;
      const def = defs[index];
      const data = await requestSession(def.key, installId);
      if (!data) continue;
      const server = toServer(def, data);
      if (!server) continue;
      const ttl = Number(data.auth.ttlSeconds) > 0 ? Number(data.auth.ttlSeconds) : 1800;
      results[index] = { server, expiry: Date.now() + ttl * 1000 };
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, defs.length) }, runner));
  return results;
}

/**
 * Returns the free servers (cached for their TTL). Never throws: on any failure
 * it returns the last good cache, or an empty list.
 */
export async function fetchFreeServers({ force = false } = {}) {
  const cache = await readCache();
  const fresh = cache && cache.expiresAt && Date.now() < cache.expiresAt;
  if (!force && fresh && cache.servers.length > 0) {
    return { servers: cache.servers, fromCache: true };
  }

  const installId = await getInstallId();
  const catalog = await fetchCatalog();
  const loads = await fetchLoads();
  const defs = buildDefs(catalog.keys, loads);
  const results = await collectSessions(defs, installId);

  const collected = [];
  let earliestExpiry = 0;
  for (const result of results) {
    if (!result) continue;
    if (!earliestExpiry || result.expiry < earliestExpiry) earliestExpiry = result.expiry;
    collected.push(result.server);
  }

  if (collected.length === 0) {
    // Keep serving whatever we had, but never as pinned: stale sessions must not
    // be tried first. The pool still has seeds and free proxies.
    const stale = cache && Array.isArray(cache.servers)
      ? cache.servers.map(server => ({ ...server, pinned: false }))
      : [];
    return { servers: stale, fromCache: true, failure: 'free_unavailable' };
  }

  // Refresh a touch before the earliest session dies.
  const expiresAt = Math.max(Date.now() + 60_000, earliestExpiry - 60_000);
  await writeCache(collected, expiresAt);
  return { servers: collected, fromCache: false, expiresAt };
}

/** Cached free servers without any network (fast, for the pool read). */
export async function peekFreeServers() {
  const cache = await readCache();
  if (!cache || !Array.isArray(cache.servers)) return [];
  // Expired sessions are dead: do not hand them out at all.
  if (cache.expiresAt && Date.now() < cache.expiresAt) return cache.servers;
  return [];
}

/**
 * Requests one catalog session by key, reusing the same install id and request
 * shape as the free-server flow. Used to attach Basic credentials to the
 * unified catalog's needs_auth nodes. Returns null on any failure.
 */
export async function requestSessionForKey(key) {
  const installId = await getInstallId();
  return requestSession(key, installId);
}

/** Force a fresh fetch of the free sessions. */
export function refreshFreeServers() {
  return fetchFreeServers({ force: true });
}

/** Ids of the pinned golden three, for state.topServers / diagnostics. */
export function freePinnedIds(servers) {
  return (servers || []).filter(s => s && s.source === 'free' && s.pinned).map(s => s.id);
}
