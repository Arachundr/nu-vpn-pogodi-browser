// Chrome proxy layer: apply, read back, verify, auth and WebRTC policy.

import { READBACK_TIMEOUT_MS } from './constants.js';

function proxyGet() {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.get({ incognito: false }, details => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(details || {});
    });
  });
}

function proxySet(value) {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set({ value, scope: 'regular' }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

export async function readProxySettings() {
  try {
    const details = await proxyGet();
    return {
      ok: true,
      value: details.value || null,
      levelOfControl: details.levelOfControl || 'unknown',
    };
  } catch (error) {
    return { ok: false, value: null, levelOfControl: 'unknown', error: error.message };
  }
}

export async function applyProxyConfig(config) {
  // Chrome rejects PAC scripts with any non-ASCII byte ("supports only ASCII
  // code"). Refuse before touching chrome.proxy so the current route is left
  // intact; callers roll back their state like any other apply error.
  if (config && config.mode === 'pac_script' && typeof config.pacScript?.data === 'string'
      && !/^[\u0000-\u007F]*$/.test(config.pacScript.data)) {
    throw new Error('pac_not_ascii');
  }
  await proxySet(config);
}

export async function applyDirect() {
  await proxySet({ mode: 'direct' });
}

export async function applySystem() {
  await proxySet({ mode: 'system' });
}

/**
 * Chrome adds fields we never wrote (e.g. `mandatory: false` on a PAC script)
 * and may reorder keys. Compare only the parts that carry meaning, so a
 * correct readback is not reported as a failure.
 */
export function configsEqual(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (key === 'mandatory') continue; // Chrome-only default, not ours
    out[key] = canonical(value[key]);
  }
  return out;
}

export function isControlledByUs(details) {
  return Boolean(details && details.levelOfControl === 'controlled_by_this_extension');
}

/**
 * Chrome applies proxy settings asynchronously. Poll briefly until the value
 * we wrote is actually readable and owned by this extension.
 */
export async function verifyApplied(config, timeoutMs = READBACK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() <= deadline) {
    const details = await readProxySettings();
    last = details;
    if (details.ok && isControlledByUs(details) && configsEqual(details.value, config)) {
      return { ok: true, details };
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  return { ok: false, details: last, error: 'proxy_readback_failed' };
}

export async function verifyDirect(timeoutMs = READBACK_TIMEOUT_MS) {
  const expected = { mode: 'direct' };
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() <= deadline) {
    const details = await readProxySettings();
    last = details;
    if (details.ok && isControlledByUs(details) && configsEqual(details.value, expected)) {
      return { ok: true, details };
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  return { ok: false, details: last, error: 'proxy_direct_readback_failed' };
}

// ---- Proxy authentication -------------------------------------------------

let authEndpoints = [];

function normalizeEndpoint(endpoint) {
  if (!endpoint) return null;
  const host = String(endpoint.host || '').toLowerCase();
  const port = Number(endpoint.port);
  if (!host || !Number.isFinite(port)) return null;
  return { host, port, username: endpoint.username || '', password: endpoint.password || '' };
}

export function setAuthEndpoint(endpoint) {
  const normalized = normalizeEndpoint(endpoint);
  authEndpoints = normalized ? [normalized] : [];
}

/** Registers several endpoints at once, e.g. while probing a whole batch. */
export function setAuthEndpoints(endpoints) {
  authEndpoints = (Array.isArray(endpoints) ? endpoints : [])
    .map(normalizeEndpoint)
    .filter(Boolean);
}

export function handleAuthRequired(details, callback) {
  try {
    if (!details || details.isProxy !== true || authEndpoints.length === 0) {
      callback({});
      return;
    }
    const challenger = details.challenger || {};
    const host = String(challenger.host || '').toLowerCase();
    const port = Number(challenger.port || 0);
    const endpoint = authEndpoints.find(item =>
      (!host || host === item.host) && (!port || port === item.port));
    if (!endpoint || !endpoint.username) {
      callback({});
      return;
    }
    callback({ authCredentials: { username: endpoint.username, password: endpoint.password } });
  } catch {
    callback({});
  }
}

export function registerAuthListener() {
  if (!chrome.webRequest || !chrome.webRequest.onAuthRequired) return;
  chrome.webRequest.onAuthRequired.addListener(
    handleAuthRequired,
    { urls: ['<all_urls>'] },
    ['asyncBlocking'],
  );
}

// ---- WebRTC policy --------------------------------------------------------

export async function setWebRtcPolicy(policy) {
  const value = policy === 'strict'
    ? 'disable_non_proxied_udp'
    : policy === 'compat'
      ? 'default_public_interface_only'
      : 'default';
  try {
    if (!chrome.privacy || !chrome.privacy.network || !chrome.privacy.network.webRTCIPHandlingPolicy) {
      return { ok: false, error: 'webrtc_policy_unavailable', value };
    }
    await new Promise(resolve => {
      chrome.privacy.network.webRTCIPHandlingPolicy.set({ value }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error.message || 'webrtc_policy_failed', value };
  }
}
