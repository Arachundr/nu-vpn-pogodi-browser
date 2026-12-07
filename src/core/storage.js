// Thin, promise-based storage layer. All persisted data lives in
// chrome.storage.local so the service worker can be restarted at any time.

import { KEYS, DEFAULT_STATE, DEFAULT_RUNTIME } from './constants.js';

// Old key -> new key. The free-server cache and install id used to carry the
// original product name; new keys must not. Migration is one-way and idempotent.
const LEGACY_KEYS = Object.freeze({
  bunnyFreeCache: 'freeCache',
  bunnyInstallId: 'installId',
});

let migrationPromise = null;

/**
 * Moves data from the legacy key names to the new ones, then deletes the old
 * keys. Safe to call repeatedly and from multiple entry points: the work is
 * memoised per worker and a no-op once the old keys are gone.
 */
export function migrateKeys() {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      const area = getArea('local');
      const oldNames = Object.keys(LEGACY_KEYS);
      const stored = await call(area, 'get', oldNames);
      const present = oldNames.filter(name => name in stored && stored[name] !== undefined);
      if (!present.length) return;
      const toSet = {};
      for (const oldName of present) {
        const newName = LEGACY_KEYS[oldName];
        const existing = await call(area, 'get', newName);
        if (!(newName in existing)) toSet[newName] = stored[oldName];
      }
      if (Object.keys(toSet).length) await call(area, 'set', toSet);
      await call(area, 'remove', present);
    })().catch(() => {});
  }
  return migrationPromise;
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function getArea(area) {
  return chrome.storage[area];
}

// Always call storage methods on the area object itself:
// `const get = chrome.storage.local.get; get(...)` throws
// "Illegal invocation: Function must be called on an object of type StorageArea".
function call(area, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      area[method](...args, result => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
    } catch (error) {
      reject(error);
    }
  });
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function mergeState(saved) {
  return deepMerge(copy(DEFAULT_STATE), saved || {});
}

export function mergeRuntime(saved) {
  return deepMerge(copy(DEFAULT_RUNTIME), saved || {});
}

export async function getState() {
  await migrateKeys();
  const area = getArea('local');
  const result = await call(area, 'get', KEYS.state);
  return mergeState(result && result[KEYS.state]);
}

export async function setState(patch) {
  const area = getArea('local');
  const current = await getState();
  const next = deepMerge(current, typeof patch === 'function' ? patch(current) : patch);
  next.updatedAt = Date.now();
  await call(area, 'set', { [KEYS.state]: next });
  return next;
}

export async function getRuntime() {
  await migrateKeys();
  const area = getArea('local');
  const result = await call(area, 'get', KEYS.runtime);
  return mergeRuntime(result && result[KEYS.runtime]);
}

export async function setRuntime(runtime) {
  const area = getArea('local');
  const current = await getRuntime();
  const next = deepMerge(current, runtime || {});
  await call(area, 'set', { [KEYS.runtime]: next });
  return next;
}

export async function getServersCache() {
  await migrateKeys();
  const area = getArea('local');
  const result = await call(area, 'get', KEYS.servers);
  const cache = result && result[KEYS.servers];
  if (!cache || !Array.isArray(cache.servers)) return { at: 0, servers: [] };
  return { at: Number(cache.at) || 0, servers: cache.servers };
}

export async function setServersCache(servers) {
  const area = getArea('local');
  const value = { at: Date.now(), servers: Array.isArray(servers) ? servers : [] };
  await call(area, 'set', { [KEYS.servers]: value });
  return value;
}

export async function resetAll() {
  const area = getArea('local');
  // Include the free-server session cache and install id (owned by free-servers.js)
  // under both their current and legacy names, so a reset really wipes every
  // trace of the previous run.
  await call(area, 'remove', [
    KEYS.state,
    KEYS.runtime,
    KEYS.servers,
    'freeCache',
    'installId',
    'unifiedCache',
    'bunnyCreds',
    ...Object.keys(LEGACY_KEYS),
  ]);
}
