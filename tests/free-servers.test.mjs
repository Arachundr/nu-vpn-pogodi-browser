// Tests the live free-server session client with a stubbed fetch + mock storage.
import { installMock } from './mock-chrome.mjs';
import { fetchFreeServers, peekFreeServers, FREE_SERVER_KEYS } from '../src/core/free-servers.js';

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}
function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}

async function main() {
  installMock();

  let calls = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls += 1;
    const body = JSON.parse(init.body || '{}');
    const key = body.actualServer;
    const n = FREE_SERVER_KEYS.findIndex(k => k.key === key);
    return {
      ok: true,
      async json() {
        return {
          success: true,
          serverKey: key,
          server: { scheme: 'http', host: `10.0.0.${n + 1}`, port: 6443 },
          auth: { username: `bunny_${key}`, password: 'secret', ttlSeconds: 1800 },
        };
      },
    };
  };

  const { servers } = await fetchFreeServers({ force: true });
  eq(servers.length, FREE_SERVER_KEYS.length, 'one server per free key');
  const pinned = servers.filter(s => s.pinned);
  eq(pinned.length, 3, 'three pinned golden servers');
  eq(pinned.map(s => s.country), ['Германия', 'Австрия', 'Нидерланды'], 'one per country');
  ok(servers.every(s => s.source === 'free'), 'all marked as free source');
  ok(servers.every(s => s.username && s.password), 'credentials present');
  eq(servers[0].port, 6443, 'port 6443');

  // Second call is served from cache (no new network).
  const before = calls;
  const cached = await peekFreeServers();
  eq(cached.length, servers.length, 'peek returns cached servers');
  eq(calls, before, 'peek does not hit the network');

  // A dead service must not throw: returns empty (pool still has seeds).
  globalThis.fetch = async () => { throw new Error('offline'); };
  const { servers: none } = await fetchFreeServers({ force: true });
  ok(Array.isArray(none), 'offline returns an array, never throws');

  console.log('All free-server scenarios passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});