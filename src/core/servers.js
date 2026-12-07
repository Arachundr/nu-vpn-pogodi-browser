// Parsing, validation and de-duplication of proxy server lists.
// Works with plain text ("ip:port"), ProxyScrape JSON and raw GitHub lists.

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isIpv4(value) {
  return typeof value === 'string' && IPV4_RE.test(value);
}

export function isHost(value) {
  if (typeof value !== 'string') return false;
  return isIpv4(value) || HOST_RE.test(value.toLowerCase());
}

export function isPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function serverId(host, port) {
  return `${String(host).toLowerCase()}:${Number(port)}`;
}

export function normalizeServer(input) {
  if (!input) return null;
  if (typeof input === 'string') return parseProxyLine(input);

  const host = String(input.host || input.ip || '').toLowerCase();
  const port = Number(input.port);
  if (!isHost(host) || !isPort(port)) return null;

  const scheme = input.scheme === 'https' ? 'https' : 'http';
  const country = typeof input.country === 'string' ? input.country.slice(0, 48) : '';
  const label = typeof input.label === 'string' && input.label.trim()
    ? input.label.trim().slice(0, 60)
    : country
      ? `${country} · ${host}:${port}`
      : `${host}:${port}`;
  const username = typeof input.username === 'string' ? input.username : '';
  const password = typeof input.password === 'string' ? input.password : '';
  const pingMs = Number.isFinite(input.pingMs) ? input.pingMs : null;
  const source = typeof input.source === 'string' ? input.source : '';
  const pinned = input.pinned === true;

  return {
    id: serverId(host, port),
    host,
    port,
    scheme,
    country,
    label,
    ...(username ? { username, password } : {}),
    ...(pingMs !== null ? { pingMs } : {}),
    ...(source ? { source } : {}),
    ...(input.needsAuth === true ? { needsAuth: true } : {}),
    ...(typeof input.status === 'string' ? { status: input.status } : {}),
    ...(pinned ? { pinned: true } : {}),
  };
}

/**
 * Accepts:
 *   1.2.3.4:8080
 *   http://1.2.3.4:8080
 *   user:pass@1.2.3.4:8080
 *   http://user:pass@1.2.3.4:8080
 * Credentials are returned separately and are not stored in the id.
 */
export function parseProxyLine(raw) {
  if (typeof raw !== 'string') return null;
  let line = raw.trim();
  if (!line || line.startsWith('#') || line.startsWith('//')) return null;

  let scheme = 'http';
  const schemeMatch = /^(https?):\/\//i.exec(line);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    line = line.slice(schemeMatch[0].length);
  }

  let username = '';
  let password = '';
  const at = line.lastIndexOf('@');
  if (at !== -1) {
    const auth = line.slice(0, at);
    line = line.slice(at + 1);
    const colon = auth.indexOf(':');
    if (colon === -1) {
      username = auth;
    } else {
      username = auth.slice(0, colon);
      password = auth.slice(colon + 1);
    }
  }

  line = line.split(/[/?#]/, 1)[0];
  const colon = line.lastIndexOf(':');
  if (colon === -1) return null;

  const host = line.slice(0, colon).toLowerCase();
  const port = Number(line.slice(colon + 1));
  if (!isHost(host) || !isPort(port)) return null;

  return {
    id: serverId(host, port),
    host,
    port,
    scheme,
    country: '',
    label: `${host}:${port}`,
    username,
    password,
  };
}

function collectCandidates(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.proxies)) return payload.proxies;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.results)) return payload.results;
  return [];
}

/**
 * Parses JSON or newline-separated text from any of the supported sources.
 */
export function parseProxyPayload(text) {
  if (typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const out = [];
      for (const item of collectCandidates(data)) {
        if (typeof item === 'string') {
          const server = parseProxyLine(item);
          if (server) out.push(server);
          continue;
        }
        if (!item || typeof item !== 'object') continue;

        const raw = item.proxy || item.ip || item.host || item.server;
        if (typeof raw === 'string' && raw.includes(':') && !item.port) {
          const server = parseProxyLine(raw);
          if (server) {
            if (item.country) server.country = String(item.country).slice(0, 48);
            out.push(server);
          }
          continue;
        }

        const server = normalizeServer({
          host: item.ip || item.host || item.address,
          port: item.port,
          scheme: item.scheme || item.protocol,
          country: item.country || item.countryCode || item.country_code,
          label: item.label,
        });
        if (server) out.push(server);
      }
      return out;
    } catch {
      // Fall through to plain text parsing.
    }
  }

  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const server = parseProxyLine(line);
    if (server) out.push(server);
  }
  return out;
}

function subnetKey(server) {
  if (isIpv4(server.host)) {
    const parts = server.host.split('.');
    return `${parts[0]}.${parts[1]}`;
  }
  const parts = server.host.split('.');
  return parts.slice(-2).join('.');
}

/**
 * Keeps the pool diverse: distinct endpoints, limited entries per /16
 * (or per registrable domain), capped at `max`.
 */
export function dedupeServers(list, { max = 40, perSubnet = 3 } = {}) {
  const seen = new Set();
  const subnetCount = new Map();
  const result = [];
  for (const raw of list || []) {
    const item = normalizeServer(raw);
    if (!item) continue;
    if (raw && typeof raw === 'object' && raw.note) {
      item.note = String(raw.note).slice(0, 40);
      item.seed = true;
    }
    const key = item.id;
    if (seen.has(key)) continue;
    const subnet = subnetKey(item);
    const count = subnetCount.get(subnet) || 0;
    if (count >= perSubnet) continue;
    seen.add(key);
    subnetCount.set(subnet, count + 1);
    result.push(item);
    if (result.length >= max) break;
  }
  return result;
}

export function mergeServerLists(...lists) {
  return dedupeServers(lists.flat().filter(Boolean), { max: 40, perSubnet: 3 });
}
