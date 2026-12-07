// AnonVPN free nodes: the catalog marks some nodes source === "anonvpn" with
// needsAuth, but hands out no credentials. The extension's API (3.3.4) issues a
// signed request and returns an encrypted envelope with the live node list and
// per-node Basic credentials. This module repeats that protocol so the catalog
// nodes can be used like the Bunny ones.
//
// Everything is WebCrypto (HMAC / HKDF / AES-CBC): no extra dependencies. The
// protocol constants below were taken from AnonVPN 3.3.4 and are version-bound.

import { isHost, isPort } from './servers.js';

export const ANONVPN_SOURCE = 'anonvpn';

const ANONVPN_HMAC_KEY_HEX = '901734b2192c892f416365f223a6b91717780030770ec6c2f5d8bcab379037f8';
const ANONVPN_SHARED_SECRET_HEX = '98b84a9c7dd4a12f29b6eb074642174a7e4fff4255b0d2a344d17a6e847505b4';
const ANONVPN_HKDF_INFO = 'AnonVPN-ProxyList-v1';
const ANONVPN_EXT_ID = 'pieoffaiheelaipjennepjbhnbdhcfck';
const ANONVPN_VERSION = '3.3.4';
const ANONVPN_PROTO = '1';

// Secondary signing key (sk2), reconstructed from the extension's obfuscated
// byte table. Reversed into place, then XOR-mangled exactly as the client does.
const SK2_TABLE = [241, 95, 213, 213, 191, 154, 159, 24, 231, 0, 244, 212, 120, 164, 148, 122, 228, 119, 152, 168, 244, 244, 51, 146, 97, 39, 88, 197, 139, 238, 82, 148];
const SK2_BYTES = (() => {
  const out = new Uint8Array(32);
  for (let i = 0; i < SK2_TABLE.length; i++) {
    out[31 - i] = (SK2_TABLE[i] ^ 0x5c ^ ((i * 13 + 29) & 0xff)) & 0xff;
  }
  return out;
})();

// Endpoint domains, tried in order. g8wk8.apiget.ru is fine; the bare apiget.ru
// is a decoy and is deliberately absent.
const ANONVPN_DOMAINS = [
  'https://t8qr6.1150.ru',
  'https://m4yw6.adsdzr.ru',
  'https://c9iv8.booktabs.ru',
  'https://d2vw9.bot-support.ru',
  'https://v9zj4.construct2free.ru',
  'https://x9af6.convetra.ru',
  'https://g8wk8.apiget.ru',
  'https://p8ez7.foofle.ru',
  'https://i6va4.ets2multiplayer.ru',
  'https://c2pt2.pro100kino.ru',
  'https://k5pu6.sibirlife.ru',
  'https://d7ak3.steamcatalog.ru',
  'https://q8ci2.unkill.ru',
  'https://w3rm9.ipgeo.ru',
  'https://x2rm3.1150.ru',
];

const UID_KEY = 'anonvpnUid';
const UID_RE = /^u_[0-9a-z]+_[0-9a-z]+$/;
const NODES_CACHE_KEY = 'anonvpnNodes';
const CREDS_CACHE_KEY = 'anonvpnCreds';
const NODES_TTL_MS = 5 * 60 * 1000;
const NODES_FALLBACK_MS = 6 * 60 * 60 * 1000;
const CREDS_TTL_MS = 6 * 60 * 60 * 1000;
const CRED_BATCH = 8;
const MAX_PARALLEL = 6;
const FETCH_TIMEOUT_MS = 8000;

function utf8(value) {
  return new TextEncoder().encode(String(value));
}

function bytesToHex(bytes) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-f]/gi, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function concat(...arrays) {
  const total = arrays.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of arrays) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, dataBytes);
  return new Uint8Array(signature);
}

async function hkdfSha256(ikm, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

/** The two request signatures over the shared signed-input string. */
export async function signRequest(uid, ts, nonce) {
  const input = utf8(`${uid}|${ts}|${nonce}|${ANONVPN_EXT_ID}|${ANONVPN_VERSION}`);
  const sig = await hmacSha256(hexToBytes(ANONVPN_HMAC_KEY_HEX), input);
  const sig2 = await hmacSha256(SK2_BYTES, input);
  return { sig: bytesToHex(sig), sig2: bytesToHex(sig2) };
}

/**
 * Verifies the MAC on an envelope and decrypts it. Returns the parsed payload
 * (the `creds` or `proxies` object). Throws on a bad MAC or padding.
 */
export async function decryptEnvelope(uid, env) {
  if (!env || env.v !== 1) throw new Error('bad_envelope');
  const km = await hkdfSha256(
    hexToBytes(ANONVPN_SHARED_SECRET_HEX),
    utf8(`${uid}|${env.ts}`),
    utf8(ANONVPN_HKDF_INFO),
    64,
  );
  const iv = hexToBytes(env.iv);
  const ct = hexToBytes(env.ct);
  const macInput = concat(utf8(`${ANONVPN_EXT_ID}|${ANONVPN_VERSION}`), iv, ct);
  const mac = bytesToHex(await hmacSha256(km.slice(32, 64), macInput));
  if (mac !== String(env.mac).toLowerCase()) throw new Error('bad_mac');
  const aesKey = await crypto.subtle.importKey('raw', km.slice(0, 32), { name: 'AES-CBC' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

/** A persistent uid, in the format the API expects, cached in storage. */
async function getUid() {
  const stored = await storageGet(UID_KEY);
  if (typeof stored === 'string' && UID_RE.test(stored)) return stored;
  const random = crypto.getRandomValues(new Uint8Array(5));
  let n = 0n;
  for (const byte of random) n = (n << 8n) | BigInt(byte);
  const uid = `u_${Date.now().toString(36)}_${n.toString(36).padStart(8, '0')}`;
  await storageSet(UID_KEY, uid);
  return uid;
}

function storageGet(key) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.get([key], result => resolve(result && result[key]));
    } catch {
      resolve(undefined);
    }
  });
}

function storageSet(key, value) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.set({ [key]: value }, () => resolve());
    } catch {
      resolve();
    }
  });
}

// Remember the domain that last worked and try it first.
function orderDomains(cache) {
  const list = [...ANONVPN_DOMAINS];
  const last = cache && typeof cache.domain === 'string' ? cache.domain : '';
  const index = list.indexOf(last);
  if (index > 0) {
    list.splice(index, 1);
    list.unshift(last);
  }
  return list;
}

async function requestDomain(domain, endpoint, body, uid) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const { sig, sig2 } = await signRequest(uid, ts, nonce);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${domain}/AnonVPN/version/${ANONVPN_VERSION}/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AnonVPN-Proto': ANONVPN_PROTO,
        'X-AnonVPN-Version': ANONVPN_VERSION,
        'X-AnonVPN-ExtID': ANONVPN_EXT_ID,
        'X-AnonVPN-UID': uid,
        'X-AnonVPN-Timestamp': String(ts),
        'X-AnonVPN-Nonce': nonce,
        'X-AnonVPN-Sig': sig,
        'X-AnonVPN-Sig2': sig2,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const envelope = await response.json();
    return await decryptEnvelope(uid, envelope);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The anti-scraping decoys are reserved/private addresses. Never hand those to
// the engine, and never treat such a reply as the truth.
export function isPublicIPv4(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
  if (!match) return false;
  const [a, b, c] = match.slice(1).map(Number);
  const parts = match.slice(1).map(Number);
  if (parts.some(part => part > 255)) return false;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // private
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function toNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type && raw.type !== 'free') return null;
  const host = String(raw.host || '').toLowerCase();
  const port = Number(raw.port);
  if (!isHost(host) || !isPort(port)) return null;
  if (!isPublicIPv4(host)) return null;
  return {
    host,
    port,
    country: typeof raw.country === 'string' ? raw.country.slice(0, 48) : '',
  };
}

/**
 * Returns the free nodes ({ nodes, domain, fromCache }). Cached for 5 minutes;
 * `force` bypasses that. An empty or bogus reply is not cached: the previous
 * good copy is served instead while it is younger than 6 hours.
 */
export async function fetchAnonVpnNodes({ force = false } = {}) {
  const cache = await storageGet(NODES_CACHE_KEY);
  const now = Date.now();
  const valid = cache && Array.isArray(cache.nodes) ? cache : null;
  if (!force && valid && Number(cache.expiresAt) > now && valid.nodes.length > 0) {
    return { nodes: valid.nodes, domain: valid.domain || '', fromCache: true };
  }

  const uid = await getUid();
  for (const domain of orderDomains(valid)) {
    const data = await requestDomain(domain, 'proxy_list.php', undefined, uid);
    if (!data || !Array.isArray(data.proxies)) continue;
    const nodes = data.proxies.map(toNode).filter(Boolean);
    if (nodes.length === 0) continue; // decoy or empty: try the next domain
    const expiresAt = now + NODES_TTL_MS;
    await storageSet(NODES_CACHE_KEY, { at: now, expiresAt, domain, nodes });
    return { nodes, domain, fromCache: false, expiresAt };
  }

  const fallback = valid && Number(cache.at) > 0 && now - Number(cache.at) < NODES_FALLBACK_MS
    ? valid.nodes
    : [];
  return { nodes: fallback, domain: (valid && valid.domain) || '', fromCache: true };
}

function credExpiry(cred, now) {
  const raw = Number(cred && cred.expiresAt);
  if (Number.isFinite(raw) && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  return now + CREDS_TTL_MS;
}

function liveCreds(cache, now) {
  const out = {};
  for (const [key, entry] of Object.entries(cache || {})) {
    if (entry && entry.username && Number(entry.expiresAt) > now) out[key] = entry;
  }
  return out;
}

/**
 * Returns a map "host:port" -> { username, password, expiresAt } for the given
 * node keys. Live cache entries are reused; the rest are requested in batches
 * of 8 (at most 6 requests in flight). Never throws.
 */
export async function fetchAnonVpnCreds(keys) {
  const requested = [...new Set((keys || []).map(String).filter(Boolean))];
  if (requested.length === 0) return {};
  const now = Date.now();
  const cached = liveCreds(await storageGet(CREDS_CACHE_KEY), now);

  const resolved = new Map();
  const pending = [];
  for (const key of requested) {
    if (cached[key]) resolved.set(key, cached[key]);
    else pending.push(key);
  }
  if (pending.length === 0) return Object.fromEntries(resolved);

  const batches = [];
  for (let i = 0; i < pending.length; i += CRED_BATCH) batches.push(pending.slice(i, i + CRED_BATCH));

  const uid = await getUid();
  const domains = orderDomains(await storageGet(NODES_CACHE_KEY));
  const fresh = {};
  let cursor = 0;
  async function runner() {
    for (;;) {
      const index = cursor++;
      if (index >= batches.length) return;
      const batch = batches[index];
      let data = null;
      for (const domain of domains) {
        data = await requestDomain(domain, 'node_cred.php', { nodes: batch }, uid);
        if (data && data.creds) break;
      }
      if (!data || !data.creds) continue;
      for (const [key, cred] of Object.entries(data.creds)) {
        if (!cred || !cred.username) continue;
        const entry = {
          username: String(cred.username),
          password: String(cred.password || ''),
          expiresAt: credExpiry(cred, now),
        };
        resolved.set(key, entry);
        fresh[key] = entry;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, batches.length) }, runner));

  if (batches.length > 0) {
    await storageSet(CREDS_CACHE_KEY, { ...cached, ...fresh });
  }
  return Object.fromEntries(resolved);
}

function isAnonAuth(server) {
  return Boolean(server && server.source === ANONVPN_SOURCE && server.needsAuth === true && server.key);
}

/**
 * Attaches Basic credentials to anonvpn needs_auth nodes, using the cache first
 * and the signed endpoint for the rest. Nodes whose credentials cannot be
 * obtained are dropped, so the engine never hits a 407. Other sources pass
 * through untouched. Never throws.
 */
export async function attachAnonVpnCreds(servers) {
  try {
    if (!Array.isArray(servers) || servers.length === 0) return servers;
    const targets = servers.filter(isAnonAuth);
    if (targets.length === 0) return servers;

    const keys = [...new Set(targets.map(server => String(server.key)))];
    const creds = await fetchAnonVpnCreds(keys);

    const out = [];
    for (const server of servers) {
      if (!isAnonAuth(server)) {
        out.push(server);
        continue;
      }
      const entry = creds[server.key];
      if (!entry || !entry.username) continue;
      out.push({ ...server, username: entry.username, password: entry.password });
    }
    return out;
  } catch {
    return servers;
  }
}
