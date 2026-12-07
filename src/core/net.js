// Network helpers. When the proxy is applied, these fetches go through the
// browser's proxy stack, which is exactly what we want for health checks.

import { CANARY_URL, FETCH_TIMEOUT_MS, IP_URLS, DIRECT_IP_URLS } from './constants.js';

export async function timedFetch(url, { timeoutMs = FETCH_TIMEOUT_MS, cache = 'no-store' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      cache,
      redirect: 'follow',
      signal: controller.signal,
      credentials: 'omit',
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, options = {}) {
  const response = await timedFetch(url, options);
  if (!response.ok) throw new Error(`http_${response.status}`);
  return await response.text();
}

/**
 * A request through the currently applied route. Any HTTP answer except 5xx and
 * 407 proves the route carries traffic: 403/404/3xx mean the server answered,
 * only a broken tunnel or a dead proxy yields 5xx / 407 / no answer.
 * In "only" split mode the probe URL is PROBE_HOST, forced through the proxy.
 */
export async function probeRoute(probeUrl = null) {
  const started = Date.now();
  const base = probeUrl || CANARY_URL;
  const url = `${base}${base.includes('?') ? '&' : '?'}ts=${started}-${Math.random().toString(36).slice(2)}`;
  const response = await timedFetch(url, { timeoutMs: FETCH_TIMEOUT_MS });
  const pingMs = Date.now() - started;
  const status = response ? response.status : 0;
  const alive = Boolean(response) && status < 500 && status !== 407;
  if (!alive) {
    throw new Error(`probe_http_${response ? status : 'none'}`);
  }
  return { ok: true, pingMs };
}

export function parseIpPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    const data = JSON.parse(trimmed);
    const ip = data.ip || data.ip_addr || data.query || data.address;
    if (typeof ip === 'string' && ip.length >= 3) return ip.trim();
  } catch {
    // Plain-text answer, e.g. "203.0.113.7".
  }
  const match = /^[0-9a-fA-F:.]{3,45}$/.exec(trimmed.split(/\s/)[0]);
  return match ? match[0] : null;
}

function urlHost(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** True when `host` equals `domain` or is one of its subdomains. */
export function hostMatchesDomain(host, domain) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  const d = String(domain || '').toLowerCase().replace(/\.$/, '');
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

/** Drops probe URLs whose host is excluded by the split list. */
export function pickIpUrls(urls, exclude = []) {
  const list = (Array.isArray(urls) ? urls : []).filter(url => {
    const host = urlHost(url);
    return !(Array.isArray(exclude) && exclude.some(domain => hostMatchesDomain(host, domain)));
  });
  return list;
}

/**
 * Fetches the public IP. When `direct` is true, uses DIRECT_IP_URLS (hosts
 * that bypass the proxy in "only" mode) to get the real external IP.
 * When false (default), uses IP_URLS which go through the current route.
 * `exclude` drops URLs whose host is in the split exclude list, so a probe
 * never goes direct and reports a false "unchanged" IP.
 */
export async function fetchPublicIp({ direct = false, exclude = [] } = {}) {
  const urls = pickIpUrls(direct ? DIRECT_IP_URLS : IP_URLS, exclude);
  for (const url of urls) {
    try {
      const response = await timedFetch(`${url}${url.includes('?') ? '&' : '?'}ts=${Date.now()}`,
        { timeoutMs: 5000 });
      if (!response.ok) continue;
      const ip = parseIpPayload(await response.text());
      if (ip) return ip;
    } catch {
      // Try the next provider.
    }
  }
  return null;
}

export function sameIp(a, b) {
  return Boolean(a && b && String(a).trim() === String(b).trim());
}

/**
 * True only for a public IPv4 address. A proxy that reports a private/internal
 * address (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 0/8) is not carrying
 * traffic to the outside world, even though the HTTP request succeeded.
 */
export function isPublicIp(value) {
  const text = String(value || '').trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some(part => part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  return true;
}
