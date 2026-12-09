// Tests the free-server session client against a stubbed network.
// No real network: global fetch and chrome.storage.local both come from the
// in-memory mock, and fetch is overridden to answer the catalog, load and
// session endpoints locally.
import { installMock } from './mock-chrome.mjs';
import { fetchLoads } from '../src/core/catalog.js';
import { fetchFreeServers, peekFreeServers } from '../src/core/free-servers.js';

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}
function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}

const PINNED = ['frankfurt', 'vienna_free', 'netherlands_free'];
const FAIL_KEY = 'r3';
const REST = Array.from({ length: 22 }, (_, i) => `r${i + 1}`);
const LOADS = Object.fromEntries(REST.map((key, i) => [key, i + 1]));
// Give the pinned three a heavy load, so only the pinned rule can put them first.
Object.assign(LOADS, { frankfurt: 95, vienna_free: 96, netherlands_free: 97 });

function response(status, body) {
  return {
    ok: status >= 200 && status < 400,
    status,
    async json() { return body; },
  };
}

// Catalog deliberately lists the free keys in reverse load order: the client
// must sort them itself, not trust the catalog order.
function catalogBody() {
  const servers = [
    { key: 'premium_de', product: 'premium', protocol: 'http', port: 6443, enabled: true },
    { key: 'free_disabled', product: 'free', protocol: 'http', port: 6443, enabled: false },
  ];
  for (const key of [...REST].reverse()) {
    servers.push({ key, product: 'free', protocol: 'http', port: 6443, enabled: true });
  }
  for (const key of PINNED) {
    servers.push({ key, product: 'free', protocol: 'http', port: 6443, enabled: true });
  }
  return { servers };
}

function loadsBody() {
  // Real API shape: { servers: { key: entry } }.
  const servers = {};
  for (const key of [...PINNED, ...REST]) {
    servers[key] = { connections: 1, load: LOADS[key], online: true, proxyOnline: true };
  }
  return { servers };
}

function keyOf(server) {
  return server.username.replace(/^bunny_/, '');
}

async function main() {
  installMock();

  const sessionKeys = [];
  const sessionBodies = [];
  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    if (text.includes('extension-servers-20261111-ext1')) {
      return response(200, catalogBody());
    }
    if (text.includes('server-load-20261111-ext1')) {
      return response(200, loadsBody());
    }
    if (text.includes('proxy-session')) {
      const body = JSON.parse(init.body || '{}');
      sessionBodies.push(body);
      const key = body.actualServer;
      sessionKeys.push(key);
      if (key === FAIL_KEY) return response(503, {});
      return response(200, {
        success: true,
        serverKey: key,
        server: { scheme: 'http', host: `${key}.example`, port: 6443 },
        auth: { username: `bunny_${key}`, password: 'secret', ttlSeconds: 1800 },
      });
    }
    throw new Error(`unexpected url ${text}`);
  };

  const { servers } = await fetchFreeServers({ force: true });

  // Catalog filtering: premium and disabled entries never trigger a session.
  ok(!sessionKeys.includes('premium_de'), 'premium key is not requested');
  ok(!sessionKeys.includes('free_disabled'), 'disabled key is not requested');
  ok(servers.every(server => server.source === 'free'), 'all servers are free');
  ok(sessionBodies.every(body => body.version === '2.0.75'), 'client version is 2.0.73');

  // Exactly the golden three are pinned, whatever their load.
  const pinned = servers.filter(server => server.pinned);
  eq(pinned.length, 3, 'three pinned golden servers');
  eq(pinned.map(keyOf), PINNED, 'pinned are the golden three, in order');

  // At most 18 keys are requested even though the catalog offers 25.
  ok(sessionKeys.length <= 18, `requests stay within the 18-key budget (${sessionKeys.length})`);
  eq(sessionKeys.length, 18, 'the whole budget is used when keys are available');

  // A 503 is skipped without breaking the rest of the batch.
  ok(sessionKeys.includes(FAIL_KEY), 'the failing key was attempted');
  ok(!servers.some(server => keyOf(server) === FAIL_KEY), 'the 503 key is skipped');
  ok(servers.some(server => keyOf(server) === 'r1'), 'other keys still come through');

  // Sorting: pinned first, then the remaining keys by ascending load.
  const rest = servers.filter(server => !server.pinned).map(keyOf);
  const restLoads = rest.map(key => LOADS[key]);
  ok(restLoads.every(Number.isFinite), 'every requested rest key has a load');
  ok(restLoads.every((load, i) => i === 0 || restLoads[i - 1] < load),
    `rest sorted by load, smaller first: ${JSON.stringify(restLoads)}`);

  // The successful fetch is cached; a second call must not hit the network.
  const before = sessionKeys.length;
  const cached = await fetchFreeServers();
  eq(cached.fromCache, true, 'second call is served from cache');
  eq(sessionKeys.length, before, 'cache does not make new session requests');
  eq((await peekFreeServers()).length, servers.length, 'peek returns the cached servers');

  // The array-shaped load payload is also understood.
  installMock();
  globalThis.fetch = async url => {
    if (String(url).includes('server-load-20261111-ext1')) {
      return response(200, { servers: [{ key: 'array_key', load: 42, proxyOnline: true }] });
    }
    throw new Error(`unexpected url ${url}`);
  };
  eq(await fetchLoads({ force: true }), { array_key: 42 }, 'array-shaped load payload is read');

  // A dead network must not throw: it returns an array and keeps working.
  installMock();
  globalThis.fetch = async () => { throw new Error('offline'); };
  const { servers: none } = await fetchFreeServers({ force: true });
  ok(Array.isArray(none), 'offline returns an array, never throws');

  console.log('All free-server scenarios passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
