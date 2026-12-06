// Server catalog and live load, fetched from the public bal.clause.su API.
// Both helpers are cache-first and never throw: the pool must keep working on a
// dead network.

const CATALOG_URL = 'https://bal.clause.su/api/extension-servers-20261111-ext1';
const LOAD_URL = 'https://bal.clause.su/api/server-load-20261111-ext1';
const FETCH_TIMEOUT_MS = 6000;

const CATALOG_CACHE_KEY = 'catalogCache';
const LOAD_CACHE_KEY = 'loadCache';
const CATALOG_DEFAULT_TTL = 3600000;
const LOAD_TTL = 5 * 60 * 1000;

export const FALLBACK_KEYS = Object.freeze([
  'frankfurt',
  'frankfurt_backup_7',
  'frankfurt_backup_8',
  'frankfurt_backup_13',
  'frankfurt_backup_14',
  'frankfurt_backup_15',
  'frankfurt_backup_16',
  'frankfurt_backup_19',
  'frankfurt_backup_21',
  'frankfurt_backup_22',
  'frankfurt_backup_23',
  'frankfurt_backup_24',
  'frankfurt_backup_25',
  'frankfurt_backup_26',
  'frankfurt_backup_27',
  'frankfurt_backup_28',
  'netherlands_free',
  'netherlands_backup_8',
  'netherlands_backup_9',
  'netherlands_backup_10',
  'vienna_free',
  'vienna_free_2',
  'vienna_free_3',
  'vienna_free_5',
  'vienna_free_6',
]);

function storageGet(key) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.get([key], result => resolve(result && result[key]));
    } catch {
      resolve(undefined);
    }
  });
}

function storageSet(items) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.set(items, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns the enabled free server keys. Fresh cache wins unless `force`; on a
 * network failure a stale cache is still better than nothing, then the static
 * fallback list.
 */
export async function fetchCatalog({ force = false } = {}) {
  try {
    const cache = await storageGet(CATALOG_CACHE_KEY);
    const cachedKeys = cache && Array.isArray(cache.keys) ? cache.keys : null;
    const ttl = cache && Number(cache.refreshAfterMs) > 0 ? Number(cache.refreshAfterMs) : 0;
    const fresh = cachedKeys && ttl > 0 && Date.now() - Number(cache.at) < ttl;
    if (!force && fresh) {
      return { keys: cachedKeys, at: Number(cache.at) || 0, fromCache: true };
    }

    const data = await getJson(CATALOG_URL);
    const servers = data && Array.isArray(data.servers) ? data.servers : null;
    if (servers) {
      const keys = servers
        .filter(server => server && server.product === 'free' && server.enabled === true)
        .map(server => server.key)
        .filter(key => typeof key === 'string' && key.length > 0);
      const at = Date.now();
      const refreshAfterMs = Number(data.refreshAfterSeconds) > 0
        ? Number(data.refreshAfterSeconds) * 1000
        : CATALOG_DEFAULT_TTL;
      await storageSet({ [CATALOG_CACHE_KEY]: { at, keys, refreshAfterMs } });
      return { keys, at, fromCache: false };
    }
  } catch {
    // fall through to cache / fallback
  }

  try {
    const cache = await storageGet(CATALOG_CACHE_KEY);
    if (cache && Array.isArray(cache.keys)) {
      return { keys: cache.keys, at: Number(cache.at) || 0, fromCache: true };
    }
  } catch {
    // fall through
  }

  return { keys: [...FALLBACK_KEYS], at: Date.now(), fromCache: false };
}

/**
 * Returns key -> load (0..100) for servers that are online. Cached for five
 * minutes. On any failure returns an empty object.
 */
export async function fetchLoads({ force = false } = {}) {
  try {
    const cache = await storageGet(LOAD_CACHE_KEY);
    const cachedLoads = cache && cache.loads && typeof cache.loads === 'object' ? cache.loads : null;
    if (!force && cachedLoads && Date.now() - Number(cache.at) < LOAD_TTL) {
      return cachedLoads;
    }

    const data = await getJson(LOAD_URL);
    // The live API returns { servers: { key: entry } }, but array payloads
    // (of entries or of key-carrying objects) are also accepted.
    const pairs = data && Array.isArray(data.servers)
      ? data.servers.map(entry => [entry && entry.key, entry])
      : data && Array.isArray(data)
        ? data.map(entry => [entry && entry.key, entry])
        : data && data.servers && typeof data.servers === 'object'
          ? Object.entries(data.servers)
          : null;
    if (pairs) {
      const loads = {};
      for (const [key, entry] of pairs) {
        if (!entry || entry.proxyOnline !== true) continue;
        const value = Number(entry.load);
        if (!Number.isFinite(value) || typeof key !== 'string' || key.length === 0) continue;
        loads[key] = Math.max(0, Math.min(100, value));
      }
      await storageSet({ [LOAD_CACHE_KEY]: { at: Date.now(), loads } });
      return loads;
    }
  } catch {
    // fall through to empty
  }
  return {};
}

export function countryForKey(key) {
  if (typeof key !== 'string') return 'Европа';
  if (key.startsWith('frankfurt')) return 'Германия';
  if (key.startsWith('vienna')) return 'Австрия';
  if (key.startsWith('netherlands')) return 'Нидерланды';
  return 'Европа';
}
