// Domain validation and proxy configuration builders.
// Pure functions only: this module is safe to unit-test in Node.

import { BASE_BYPASS, MAX_SPLIT_DOMAINS, PROBE_HOST, DIRECT_PROBE_HOST } from './constants.js';

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOST_MIN_LEN = 1;

// Health-check and IP-probe hosts are NOT injected by default: in "only" mode
// the probe must follow the same route as the user's traffic, otherwise a dead
// proxy would look healthy while the user sees no change. The engine adds them
// explicitly (PROBE_HOST forced through the proxy, DIRECT_PROBE_HOST forced
// direct) when it needs a guaranteed route.

export function isValidIpv4(value) {
  if (typeof value !== 'string' || !IPV4_RE.test(value)) return false;
  return value.split('.').every(part => Number(part) >= 0 && Number(part) <= 255);
}

/**
 * Accepts "example.com", "*.example.com", "https://example.com/path" and
 * returns a bare lowercase hostname, or null.
 */
export function normalizeDomain(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value || value.length > 4096) return null;
  if (/[\s\\]/.test(value)) return null;
  if (value.startsWith('*.')) value = value.slice(2);

  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
  if (hasScheme && !/^https?:\/\//i.test(value)) return null;

  let url;
  try {
    url = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port) return null;

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.length > 253 || host.length < HOST_MIN_LEN) return null;
  if (isValidIpv4(host)) return host;
  if (host.startsWith('[') || host.includes(':')) return null; // IPv6 not supported in split lists
  if (host === 'localhost') return host;
  if (!host.includes('.')) return null;

  const labels = host.split('.');
  if (labels.some(label => !LABEL_RE.test(label))) return null;
  return host;
}

export function normalizeDomainList(rawList, limit = MAX_SPLIT_DOMAINS) {
  if (!Array.isArray(rawList)) return null;
  const result = [];
  for (const item of rawList) {
    const domain = normalizeDomain(item);
    if (!domain) return null;
    if (!result.includes(domain)) result.push(domain);
    if (result.length > limit) return null;
  }
  return result;
}

export function expandDomain(domain) {
  return [domain, `*.${domain}`];
}

/**
 * True when the host must always go DIRECT: local network, localhost, single
 * label hostnames and the usual private ranges. Mirrors isPrivateHost() in the
 * generated PAC so routeForUrl() and the real proxy agree.
 */
export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  if (!h.includes('.')) return true; // single-label name / localhost
  if (h === 'localhost') return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal')) return true;
  return false;
}

function asciiDomain(raw) {
  try {
    return new URL(`https://${raw}`).hostname.toLowerCase();
  } catch {
    return String(raw).toLowerCase();
  }
}

export function buildBypassList(split) {
  const list = [...BASE_BYPASS];
  if (split && split.mode === 'exclude') {
    for (const domain of split.exclude || []) {
      list.push(...expandDomain(domain));
    }
  }
  return list;
}

export function proxyDirective(endpoint) {
  if (!endpoint || typeof endpoint.host !== 'string') throw new Error('bad_endpoint');
  const scheme = endpoint.scheme === 'https' ? 'HTTPS' : 'PROXY';
  return `${scheme} ${endpoint.host}:${endpoint.port}`;
}

/**
 * Single PAC generator. Builds an ES5 FindProxyForURL that decides per host:
 *   1) extra       — temporary per-server routes used by the ping sweep
 *   2) forceDirect — always DIRECT (e.g. the direct IP probe)
 *   3) forceProxy  — always through the endpoint (e.g. the proxied IP probe)
 *   4) isPrivateHost
 *   5) exclude     — DIRECT when defaultProxy
 *   6) only        — PROXY when !defaultProxy
 *   7) default     — PROXY when defaultProxy, else DIRECT
 * When endpoint is null the PROXY branches fall back to DIRECT.
 */
export function buildPac(options = {}, legacyEndpoint) {
  // Backwards compatibility: buildPac(onlyDomains, endpoint).
  const opts = Array.isArray(options)
    ? { only: options, endpoint: legacyEndpoint || null, defaultProxy: false }
    : (options || {});
  const {
    only = [],
    exclude = [],
    endpoint = null,
    defaultProxy = false,
    forceProxyHosts = [],
    forceDirectHosts = [],
    extra = [],
  } = opts;

  const hasEndpoint = Boolean(endpoint && typeof endpoint.host === 'string');
  const directive = hasEndpoint ? proxyDirective(endpoint) : 'DIRECT';

  const lines = [];
  const matchHost = host => `host === ${JSON.stringify(host)} || dnsDomainIs(host, ${JSON.stringify(`.${host}`)})`;
  const block = (hosts, action) => {
    for (const raw of hosts || []) {
      const host = asciiDomain(raw);
      if (!host) continue;
      lines.push(`  if (${matchHost(host)}) return ${JSON.stringify(action)};`);
    }
  };

  // 1) Temporary per-server routes for the ping sweep.
  for (const entry of extra || []) {
    if (!entry || !Array.isArray(entry.hosts)) continue;
    const route = entry.endpoint && typeof entry.endpoint.host === 'string'
      ? proxyDirective(entry.endpoint)
      : 'DIRECT';
    block(entry.hosts, route);
  }
  // 2) Hosts that must always go direct.
  block(forceDirectHosts, 'DIRECT');
  // 3) Hosts that must always go through the endpoint.
  block(forceProxyHosts, directive);

  const onlyList = (only || []).map(asciiDomain).filter(Boolean);
  const excludeList = (exclude || []).map(asciiDomain).filter(Boolean);

  lines.push('  if (!host || isPrivateHost(host)) return "DIRECT";');
  // 5) Excluded domains go direct in "all traffic" mode.
  if (defaultProxy) block(excludeList, 'DIRECT');
  // 6) Only-listed domains go through the proxy in "only these" mode.
  if (!defaultProxy) block(onlyList, directive);
  // 7) Default route.
  lines.push(`  return ${JSON.stringify(defaultProxy ? directive : 'DIRECT')};`);

  return `// Generated by nu-vpn-pogodi. Do not edit by hand.
function isPrivateHost(host) {
  if (isPlainHostName(host)) return true;
  if (host === "localhost") return true;
  if (/^127\\./.test(host)) return true;
  if (/^10\\./.test(host)) return true;
  if (/^192\\.168\\./.test(host)) return true;
  if (/^172\\.(1[6-9]|2\\d|3[01])\\./.test(host)) return true;
  if (/^169\\.254\\./.test(host)) return true;
  if (dnsDomainIs(host, ".local")) return true;
  if (dnsDomainIs(host, ".lan")) return true;
  if (dnsDomainIs(host, ".internal")) return true;
  return false;
}
function FindProxyForURL(url, host) {
  host = String(host || "").toLowerCase().replace(/\\.$/, "");
${lines.join('\n')}
}`;
}

/**
 * Builds a Chrome proxy config object for one endpoint and split settings.
 */
export function buildProxyConfig(endpoint, split) {
  const mode = split && split.mode ? split.mode : 'all';
  if (mode === 'only') {
    if (!Array.isArray(split.only) || split.only.length === 0) {
      throw new Error('split_tunneling_empty');
    }
    return {
      mode: 'pac_script',
      pacScript: {
        data: buildPac({
          only: split.only,
          endpoint,
          defaultProxy: false,
          forceProxyHosts: [PROBE_HOST],
          forceDirectHosts: [DIRECT_PROBE_HOST],
        }),
        mandatory: true,
      },
    };
  }

  const server = { scheme: endpoint.scheme || 'http', host: endpoint.host, port: Number(endpoint.port) };
  return {
    mode: 'fixed_servers',
    rules: {
      proxyForHttp: { ...server },
      proxyForHttps: { ...server },
      bypassList: buildBypassList(split),
    },
  };
}