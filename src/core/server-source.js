// Loads the proxy pool: bundled sources first, then the local cache, always
// merged with servers the user pasted manually.

import { fetchText } from './net.js';
import { dedupeServers, parseProxyPayload } from './servers.js';
import { seedServerList } from './seed.js';
import { peekFreeServers } from './free-servers.js';
import { getServersCache, getState, getRuntime, setServersCache } from './storage.js';
import { sortServers } from './policy.js';
import { fetchUnified } from './unified.js';

const CONFIG_URL = 'servers.json';
const DEFAULT_CONFIG = {
  refreshAfterMs: 6 * 60 * 60 * 1000,
  maxServers: 40,
  perSubnet: 3,
  sources: [],
};

let configPromise = null;

async function loadConfig() {
  if (!configPromise) {
    configPromise = (async () => {
      try {
        const response = await fetch(chrome.runtime.getURL(CONFIG_URL), { cache: 'no-store' });
        const data = await response.json();
        return {
          refreshAfterMs: Number(data.refreshAfterMs) || DEFAULT_CONFIG.refreshAfterMs,
          maxServers: Number(data.maxServers) || DEFAULT_CONFIG.maxServers,
          perSubnet: Number(data.perSubnet) || DEFAULT_CONFIG.perSubnet,
          sources: Array.isArray(data.sources) ? data.sources.filter(item => item && typeof item.url === 'string') : [],
        };
      } catch {
        return { ...DEFAULT_CONFIG };
      }
    })();
  }
  return configPromise;
}

export async function fetchRemoteServers({ force = false } = {}) {
  const config = await loadConfig();
  const cache = await getServersCache();
  const fresh = cache.at && Date.now() - cache.at < config.refreshAfterMs;
  if (!force && fresh && cache.servers.length > 0) {
    return { servers: cache.servers, fromCache: true, at: cache.at };
  }

  const collected = [];
  const failures = [];
  for (const source of config.sources) {
    try {
      const text = await fetchText(source.url, { timeoutMs: 8000 });
      collected.push(...parseProxyPayload(text));
    } catch (error) {
      failures.push({ url: source.url, error: error.message || 'fetch_failed' });
    }
  }

  // The built-in pool is always merged in, so a blocked or empty remote list
  // can never leave the user with nothing to connect to.
  collected.push(...seedServerList());

  if (collected.length === 0) {
    return { servers: cache.servers, fromCache: true, failure: 'sources_unavailable', failures };
  }

  const servers = dedupeServers(collected, { max: config.maxServers, perSubnet: config.perSubnet });
  await setServersCache(servers);
  return { servers, fromCache: false, failures, at: Date.now() };
}

export async function getServerPool() {
  const state = await getState();
  const cache = await getServersCache();
  const manual = Array.isArray(state.manualServers) ? state.manualServers : [];
  const free = await peekFreeServers();
  // Free servers come first (the pinned golden three on top), then the
  // user's own proxies, then the built-in seeds, then the fetched free lists.
  const pool = dedupeServers([...free, ...manual, ...seedServerList(), ...cache.servers], { max: 80, perSubnet: 6 });
  // Fastest and reachable on top, so "Авто — самый шустрый" is literally true
  // and the list is useful without the user hunting for a working server.
  const runtime = await getRuntime();
  return sortServers(pool, runtime.stats, Date.now());
}

export function resetServerSourceCache() {
  configPromise = null;
}

/**
 * The unified catalog first (it is already verified and sorted), then the old
 * local pool as a reserve. Credentials from a matching old server are carried
 * over, because the catalog only says needs_auth, not the login itself.
 * Never throws: fetchUnified always returns at least its seed list.
 */
export async function getCandidatePool({ forceUnified = false } = {}) {
  const pool = await getServerPool();
  let unified = [];
  try {
    unified = (await fetchUnified({ force: forceUnified })).servers;
  } catch {
    unified = [];
  }

  const byId = new Map(pool.map(server => [server.id, server]));
  const seen = new Set();
  const merged = [];
  for (const server of unified) {
    const match = byId.get(server.id);
    merged.push(match && (match.username || match.password)
      ? { ...server, username: match.username, password: match.password }
      : server);
    seen.add(server.id);
  }
  for (const server of pool) {
    if (seen.has(server.id)) continue;
    seen.add(server.id);
    merged.push(server);
  }
  return { unified, servers: merged };
}
