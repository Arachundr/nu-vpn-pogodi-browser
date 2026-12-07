// Dependency-free test suite. Run: node tests/run.mjs
// Covers the pure logic (domain parsing, config building, proxy list parsing,
// health policy) plus static checks on the manifest and imports.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  normalizeDomain,
  normalizeDomainList,
  buildBypassList,
  buildPac,
  buildProxyConfig,
} from '../src/core/domains.js';
import {
  parseProxyLine,
  parseProxyPayload,
  dedupeServers,
  normalizeServer,
  isIpv4,
  isPort,
} from '../src/core/servers.js';
import {
  selectCandidates,
  registerFailure,
  registerSuccess,
  decideHealth,
  canSwitch,
  sortServers,
  median,
  summarizePing,
  sortByPing,
  splitByAvailability,
  runProbePool,
} from '../src/core/policy.js';
import { DEFAULT_STATE, PROBE_HOST, DIRECT_PROBE_HOST } from '../src/core/constants.js';
import { pickIpUrls, isPublicIp } from '../src/core/net.js';
import { parseUnifiedCatalog, seedUnifiedServers } from '../src/core/unified.js';
import { createResolver } from './pac-eval.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}

function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}

function throws(fn, label = '') {
  let threw = false;
  try { fn(); } catch { threw = true; }
  if (!threw) throw new Error(`${label} expected an exception`);
}

// --- domains ---------------------------------------------------------------

check('normalizeDomain accepts plain and wildcard hosts', () => {
  eq(normalizeDomain('example.com'), 'example.com');
  eq(normalizeDomain('*.Example.COM'), 'example.com');
  eq(normalizeDomain('https://sub.example.com/path?x=1'), 'sub.example.com');
  eq(normalizeDomain('localhost'), 'localhost');
  eq(normalizeDomain('127.0.0.1'), '127.0.0.1');
  eq(normalizeDomain('http://example.com:8080/'), null, 'port must be rejected');
});

check('normalizeDomain rejects junk', () => {
  for (const bad of ['', '   ', 'exa mple.com', 'ftp://example.com', 'nodot',
    'https://user:pass@example.com', 'exa_mple.com', '-bad.com', '*.', 'javascript:alert(1)']) {
    eq(normalizeDomain(bad), null, `input ${JSON.stringify(bad)}`);
  }
});

check('normalizeDomainList validates every entry', () => {
  eq(normalizeDomainList(['a.com', 'A.com', 'b.org']), ['a.com', 'b.org']);
  eq(normalizeDomainList(['ok.com', 'bad host']), null);
  eq(normalizeDomainList('nope'), null);
});

check('buildBypassList keeps base bypass and adds exclude entries', () => {
  const base = buildBypassList({ mode: 'all' });
  ok(base.includes('<local>'), 'local bypass');
  ok(base.includes('192.168.0.0/16'), 'private range');
  ok(!base.includes(DIRECT_PROBE_HOST), 'all mode: ifconfig.me not in bypass');
  const excluded = buildBypassList({ mode: 'exclude', exclude: ['bank.ru'] });
  ok(excluded.includes('bank.ru'), 'exact domain');
  ok(excluded.includes('*.bank.ru'), 'wildcard domain');
  ok(!excluded.includes(DIRECT_PROBE_HOST), 'exclude mode: ifconfig.me not in bypass');
  eq(excluded.length, base.length + 2);
  eq(buildBypassList({ mode: 'only', only: ['x.com'] }).length, base.length);
  ok(!buildBypassList({ mode: 'only', only: ['x.com'] }).includes(DIRECT_PROBE_HOST),
    'only mode: ifconfig.me not in bypass');
});

check('buildProxyConfig covers all three split modes', () => {
  const server = { host: '1.2.3.4', port: 8080, scheme: 'http' };

  const all = buildProxyConfig(server, { mode: 'all' });
  eq(all.mode, 'fixed_servers');
  eq(all.rules.proxyForHttps, { scheme: 'http', host: '1.2.3.4', port: 8080 });

  const exclude = buildProxyConfig(server, { mode: 'exclude', exclude: ['site.com'] });
  ok(exclude.rules.bypassList.includes('site.com'));

  const only = buildProxyConfig(server, { mode: 'only', only: ['site.com'] });
  eq(only.mode, 'pac_script');
  eq(only.pacScript.mandatory, true, 'only PAC is mandatory');
  ok(only.pacScript.data.includes('PROXY 1.2.3.4:8080'), 'pac directive');
  ok(only.pacScript.data.includes('"site.com"'), 'pac domain');
  ok(only.pacScript.data.includes('return "DIRECT"'), 'pac default');

  throws(() => buildProxyConfig(server, { mode: 'only', only: [] }), 'empty only');
});

check('buildPac escapes domains safely', () => {
  const pac = buildPac(['a"b.com'], { host: '1.2.3.4', port: 80 });
  // JSON.stringify escapes the quote; the script stays valid JS.
  ok(pac.includes('\\"'), 'escaped quote');
  ok(!/host === "a"b\.com"/.test(pac), 'no broken literal');
});

check('buildPac only mode routes list + probe hosts', () => {
  const endpoint = { host: '1.2.3.4', port: 8080, scheme: 'http' };
  const pac = buildPac({
    only: ['site.com'],
    endpoint,
    defaultProxy: false,
    forceProxyHosts: [PROBE_HOST],
    forceDirectHosts: [DIRECT_PROBE_HOST],
  });
  const resolve = createResolver(pac);

  eq(resolve('https://api.ipify.org/?format=json'), 'PROXY 1.2.3.4:8080', 'probe host via proxy');
  eq(resolve('https://site.com/'), 'PROXY 1.2.3.4:8080', 'exact domain via proxy');
  eq(resolve('https://sub.site.com/'), 'PROXY 1.2.3.4:8080', 'subdomain via proxy');
  eq(resolve('https://other.org/'), 'DIRECT', 'other host direct');
  eq(resolve(`https://${DIRECT_PROBE_HOST}/all.json`), 'DIRECT', 'direct probe host direct');
});

check('buildPac exclude mode routes everything but the list', () => {
  const endpoint = { host: '1.2.3.4', port: 8080, scheme: 'http' };
  const pac = buildPac({ exclude: ['bank.ru'], endpoint, defaultProxy: true });
  const resolve = createResolver(pac);

  eq(resolve('https://bank.ru/'), 'DIRECT', 'excluded domain direct');
  eq(resolve('https://sub.bank.ru/'), 'DIRECT', 'excluded subdomain direct');
  eq(resolve('https://example.org/'), 'PROXY 1.2.3.4:8080', 'other host via proxy');
  eq(resolve(`https://${DIRECT_PROBE_HOST}/all.json`), 'PROXY 1.2.3.4:8080',
    'direct probe host follows default proxy in exclude mode');
});

check('buildPac extra routes win for the ping sweep', () => {
  const endpoint = { host: '1.2.3.4', port: 8080, scheme: 'http' };
  const candidate = { host: '5.6.7.8', port: 3128, scheme: 'http' };
  const pac = buildPac({
    only: ['site.com'],
    endpoint,
    defaultProxy: false,
    extra: [{ hosts: ['api.ipify.org', 'icanhazip.com'], endpoint: candidate }],
  });
  const resolve = createResolver(pac);

  eq(resolve('http://api.ipify.org/?ts=1'), 'PROXY 5.6.7.8:3128', 'probe via candidate');
  eq(resolve('http://icanhazip.com/'), 'PROXY 5.6.7.8:3128', 'second probe via candidate');
  eq(resolve('https://site.com/'), 'PROXY 1.2.3.4:8080', 'user domain via current endpoint');
  eq(resolve('https://other.org/'), 'DIRECT', 'other host direct');
});

check('buildPac with null endpoint never emits PROXY', () => {
  const pac = buildPac({ only: ['site.com'], endpoint: null, defaultProxy: false });
  const resolve = createResolver(pac);
  eq(resolve('https://site.com/'), 'DIRECT', 'null endpoint falls back to direct');
  ok(!pac.includes('PROXY '), 'no proxy directive without endpoint');
});

check('buildPac stays ASCII for non-latin domains', () => {
  const pac = buildPac({
    only: ['пример.рф', 'сайт.рф'],
    endpoint: { host: '1.2.3.4', port: 8080, scheme: 'http' },
    defaultProxy: false,
  });
  ok(/^[\u0000-\u007F]*$/.test(pac), 'PAC must be pure ASCII');
  ok(pac.includes('xn--'), 'non-latin hosts become punycode');
});

check('buildPac is ASCII in all three split modes', () => {
  const endpoint = { host: '1.2.3.4', port: 8080, scheme: 'http' };
  const cases = [
    buildPac({ endpoint, defaultProxy: true }),
    buildPac({ exclude: ['банк.рф'], endpoint, defaultProxy: true }),
    buildPac({ only: ['сайт.рф'], endpoint, defaultProxy: false }),
  ];
  for (const pac of cases) ok(/^[\u0000-\u007F]*$/.test(pac), 'PAC must be pure ASCII');
});

// --- servers ---------------------------------------------------------------

check('parseProxyLine handles all supported formats', () => {
  eq(parseProxyLine('1.2.3.4:8080').id, '1.2.3.4:8080');
  eq(parseProxyLine('http://1.2.3.4:8080/').port, 8080);
  const auth = parseProxyLine('user:p@ss@1.2.3.4:3128');
  eq(auth.username, 'user');
  eq(auth.password, 'p@ss');
  eq(auth.host, '1.2.3.4');
  eq(parseProxyLine('# comment'), null);
  eq(parseProxyLine('1.2.3.4'), null);
  eq(parseProxyLine('999.1.1.1:80'), null);
  eq(parseProxyLine('1.2.3.4:0'), null);
});

check('normalizeServer keeps credentials', () => {
  const server = normalizeServer({ host: 'example.org', port: 80, username: 'u', password: 'p' });
  eq(server.username, 'u');
  eq(server.password, 'p');
  ok(isIpv4('8.8.8.8'), 'ipv4');
  ok(!isIpv4('8.8.8'), 'short ipv4');
  ok(isPort(65535) && !isPort(65536), 'port bounds');
});

check('parseProxyPayload handles text and ProxyScrape JSON', () => {
  const text = parseProxyPayload('1.1.1.1:80\n2.2.2.2:81\ninvalid\n');
  eq(text.length, 2);

  const json = parseProxyPayload(JSON.stringify({
    proxies: [
      { ip: '3.3.3.3', port: 8080, country: 'DE', protocol: 'http' },
      { proxy: '4.4.4.4:9090' },
      '5.5.5.5:7070',
    ],
  }));
  eq(json.length, 3);
  eq(json[0].country, 'DE');
  eq(json[1].id, '4.4.4.4:9090');
});

check('dedupeServers deduplicates and limits subnets', () => {
  const list = [
    '5.5.5.5:80', '5.5.5.5:80', '5.5.6.6:80', '5.5.7.7:80', '5.5.8.8:80',
    '9.9.9.9:80',
  ].map(parseProxyLine);
  const out = dedupeServers(list, { max: 10, perSubnet: 3 });
  const ids = out.map(item => item.id);
  eq(ids.length, 4, 'three from 5.5.x plus one from 9.9');
  ok(!ids.includes('5.5.8.8:80'), 'fourth subnet entry skipped');
  eq(new Set(ids).size, ids.length, 'no duplicates');
});

// --- policy ----------------------------------------------------------------

check('decideHealth switches only after configured strikes', () => {
  const base = { thresholdMs: 2000, failureLimit: 2, slowLimit: 3 };
  eq(decideHealth({ ...base, ok: false, failure: 0, slow: 0 }).action, 'none');
  eq(decideHealth({ ...base, ok: false, failure: 1, slow: 0 }).action, 'switch');
  eq(decideHealth({ ...base, ok: false, failure: 1, slow: 0 }).reason, 'unreachable');
  eq(decideHealth({ ...base, ok: true, pingMs: 500, slow: 2 }).slow, 0, 'fast resets slow');
  eq(decideHealth({ ...base, ok: true, pingMs: 3000, slow: 1 }).action, 'none');
  const slowSwitch = decideHealth({ ...base, ok: true, pingMs: 3000, slow: 2 });
  eq(slowSwitch.action, 'switch');
  eq(slowSwitch.reason, 'slow');
});

check('canSwitch enforces the window budget', () => {
  const now = 1_000_000;
  const window = 60_000;
  eq(canSwitch([now - 10, now - 20], now, 2, window).allowed, false);
  eq(canSwitch([now - 10], now, 2, window).allowed, true);
  eq(canSwitch([now - 90_000, now - 10], now, 2, window).allowed, true, 'old entry pruned');
  eq(canSwitch([], now, 1, window).history, []);
});

check('sortServers puts reachable+fastest first, cooling last', () => {
  const now = 1_000_000;
  const servers = [
    { id: 'a', host: 'a', port: 1 },
    { id: 'b', host: 'b', port: 1 },
    { id: 'c', host: 'c', port: 1 },
    { id: 'd', host: 'd', port: 1 },
  ];
  const stats = {
    a: { pingMs: 300, lastOkAt: 10 },
    b: { pingMs: 100, lastOkAt: 5 },
    c: { pingMs: null, failUntil: now + 60_000 }, // cooling down
    d: {}, // never tested -> Infinity ping, but not cooling
  };
  eq(sortServers(servers, stats, now).map(s => s.id), ['b', 'a', 'd', 'c']);
});

check('median and summarizePing handle outliers and sub-10ms lies', () => {
  eq(median([300, 100, 200]), 200, 'median of three');
  eq(median([100, 400]), 250, 'median of even count rounds');
  eq(median([]), null, 'empty median');

  // A clear outlier (> 5x median) is dropped before the median is taken.
  const withOutlier = summarizePing([100, 110, 120, 5000]);
  eq(withOutlier.ms, 110, 'outlier dropped');
  eq(withOutlier.suspicious, false);

  // Sub-10ms means the probe never left the machine: flagged, not a real ping.
  const lie = summarizePing([3, 4, 5]);
  eq(lie.suspicious, true, 'sub-10ms flagged');
  ok(Number.isFinite(lie.ms), 'value kept for the record');

  eq(summarizePing([]).ms, null, 'no samples -> no ms');
});

check('sortByPing puts fresh data first and suspicious/unknown last', () => {
  const now = 1_000_000;
  const servers = [
    { id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' },
  ];
  const results = {
    a: { ms: 300, ok: true, suspicious: false, at: now - 1000 }, // fresh, usable
    b: { ms: 100, ok: true, suspicious: false, at: now - 1000 }, // fresh, fastest
    c: { ms: 5, ok: true, suspicious: true, at: now - 1000 }, // suspicious -> last
    d: { ms: 50, ok: false, suspicious: false, at: now - 1000 }, // failed -> last
    // e: no data -> last
  };
  eq(sortByPing(servers, results, now).map(s => s.id), ['b', 'a', 'c', 'd', 'e']);

  // A stale (older than 10 min) result is not usable -> sinks below fresh data.
  const stale = {
    a: { ms: 10, ok: true, suspicious: false, at: now - 20 * 60 * 1000 }, // stale
    b: { ms: 200, ok: true, suspicious: false, at: now - 1000 }, // fresh
  };
  eq(sortByPing([{ id: 'a' }, { id: 'b' }], stale, now).map(s => s.id), ['b', 'a']);
});

check('splitByAvailability shows only working servers and hides dead/no-data', () => {
  const now = 1_000_000;
  const servers = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }, { id: 'f' }];
  const results = {
    a: { ms: 900, ok: true, suspicious: false, err: null, reason: null, at: now - 1000 },
    b: { ms: 120, ok: true, suspicious: false, err: null, reason: null, at: now - 1000 },
    c: { ms: null, ok: false, suspicious: false, err: 'http_407', reason: 'http_407', at: now - 1000 },
    d: { ms: null, ok: false, suspicious: false, err: 'timeout', reason: 'timeout', at: now - 1000 },
    e: { ms: 4000, ok: true, suspicious: false, err: null, reason: null, at: now - 1000 },
    // f: no data
  };
  const { visible, hidden } = splitByAvailability(servers, results, now);
  eq(visible.map(s => s.id), ['b', 'a', 'e'], 'working servers sorted by ping');
  eq(hidden.map(s => s.id), ['c', 'd', 'f'], 'HTTP 407, timeout and no-data hidden');

  // A once-ok but stale record is not "available" any more.
  const stale = { b: { ms: 100, ok: true, suspicious: false, err: null, reason: null, at: now - 20 * 60 * 1000 } };
  eq(splitByAvailability([{ id: 'b' }], stale, now).visible.length, 0, 'stale result is hidden');
});

check('buildPac no longer injects probe hosts into the PAC', () => {
  const pac = buildPac(['site.com'], { host: '1.2.3.4', port: 8080 });
  // Probe hosts must NOT be forced through the proxy in "only" mode: the
  // probe follows the same route as user traffic, otherwise a dead proxy
  // would look healthy.
  ok(!pac.includes('www.gstatic.com'), 'gstatic must not be in PAC');
  ok(!pac.includes('api.ipify.org'), 'ipify must not be in PAC');
  ok(!pac.includes('chatgpt.com'), 'chatgpt must not be in PAC');
  ok(pac.includes('"site.com"'), 'user domain is in PAC');
});

check('selectCandidates respects manual pick, cooldown and order', () => {
  const servers = [
    { id: 'a:1', host: 'a', port: 1 },
    { id: 'b:1', host: 'b', port: 1 },
    { id: 'c:1', host: 'c', port: 1 },
  ];
  const now = 1000;
  const stats = {
    'a:1': { pingMs: 400, failUntil: 0 },
    'b:1': { pingMs: 100, failUntil: 0 },
    'c:1': { pingMs: 90, failUntil: now + 60_000 },
  };

  eq(selectCandidates({ servers, selection: { mode: 'manual', serverId: 'a:1' }, stats, now, limit: 3 })
    .map(item => item.id), ['a:1']);
  eq(selectCandidates({ servers, selection: { mode: 'auto' }, stats, now, limit: 3 })
    .map(item => item.id), ['b:1', 'a:1']);
  eq(selectCandidates({ servers, selection: { mode: 'auto' }, stats, now, limit: 3, excludeId: 'b:1' })
    .map(item => item.id), ['a:1']);

  const failure = registerFailure({}, 'a:1', now, 1000);
  eq(failure['a:1'].failUntil, now + 1000);
  const success = registerSuccess(failure, 'a:1', now + 10, 42);
  eq(success['a:1'].pingMs, 42);
  eq(success['a:1'].failUntil, 0);
});

// --- net -------------------------------------------------------------------

check('pickIpUrls drops excluded probe hosts (exact and subdomain)', () => {
  const urls = [
    'https://api.ipify.org?format=json',
    'https://icanhazip.com/',
    'https://ipinfo.io/ip',
    'https://checkip.amazonaws.com/',
  ];
  eq(pickIpUrls(urls, []), urls, 'no exclude keeps all');
  eq(pickIpUrls(urls, ['api.ipify.org']), urls.slice(1), 'exact host dropped');
  eq(pickIpUrls(urls, ['ipify.org']), urls.slice(1), 'parent domain drops subdomain');
  eq(pickIpUrls(urls, ['api.ipify.org', 'icanhazip.com', 'ipinfo.io', 'checkip.amazonaws.com']),
    [], 'all excluded leaves nothing');
  eq(pickIpUrls(urls, ['nope.example']), urls, 'unrelated exclude keeps all');
});

// --- unified catalog -------------------------------------------------------

check('parseUnifiedCatalog keeps only ok and sorts by ping', () => {
  const data = {
    servers: [
      { id: 'a', source: 's', host: '5.5.5.5', port: 80, scheme: 'http', needs_auth: false, ping_ms: 500, status: 'ok', label: 'A' },
      { id: 'b', source: 's', host: '6.6.6.6', port: 81, scheme: 'https', needs_auth: true, ping_ms: 100, status: 'ok' },
      { id: 'c', source: 's', host: '7.7.7.7', port: 82, ping_ms: 50, status: 'fail' },
      { id: 'd', source: 's', host: '8.8.8.8', port: 83, ping_ms: 1, status: 'leak' },
      { id: 'e', source: 's', host: 'bad host', port: 84, ping_ms: 2, status: 'ok' },
      { id: 'f', source: 's', host: '9.9.9.9', port: 99999, ping_ms: 3, status: 'ok' },
    ],
  };
  const out = parseUnifiedCatalog(data);
  eq(out.map(server => server.id), ['6.6.6.6:81', '5.5.5.5:80']);
  eq(out[0].scheme, 'https');
  eq(out[0].needsAuth, true);
  eq(out[1].status, 'ok');
  eq(out[1].pingMs, 500);
});

check('unified seed has every verified node in catalog order', () => {
  const seed = seedUnifiedServers();
  eq(seed.length, 11);
  eq(seed[0].id, '45.130.130.220:8000');
  eq(seed[0].host, '45.130.130.220');
  eq(seed[0].port, 8000);
  eq(seed[0].scheme, 'http');
  eq(seed[0].needsAuth, true);
  eq(seed[0].pingMs, 610);
  ok(seed.every(server => server.status === 'ok'), 'seed entries are ok');
  eq(seed.map(server => server.pingMs), [...seed.map(server => server.pingMs)].sort((a, b) => a - b));
});

check('isPublicIp rejects private and reserved addresses', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.252.5', '192.168.1.1',
    '127.0.0.1', '169.254.1.1', '0.0.0.0', 'not-an-ip', '256.1.1.1']) {
    eq(isPublicIp(ip), false, `must reject ${ip}`);
  }
  for (const ip of ['8.8.8.8', '203.0.113.9', '45.130.130.220']) {
    eq(isPublicIp(ip), true, `must accept ${ip}`);
  }
});

check('PAC for unified probing stays pure ASCII', () => {
  const pac = buildPac({
    extra: [{ hosts: ['api.ipify.org'], endpoint: { host: '1.2.3.4', port: 6443, scheme: 'https' } }],
    endpoint: null,
  });
  ok(/^[\u0000-\u007F]*$/.test(pac), 'PAC must be pure ASCII');
});

// --- static checks ---------------------------------------------------------

check('default state stays coherent', () => {
  eq(DEFAULT_STATE.split.mode, 'all');
  eq(DEFAULT_STATE.offBehavior, 'direct');
  ok(Array.isArray(DEFAULT_STATE.manualServers));
  ok(DEFAULT_STATE.auto.maxSwitches < 10, 'switch budget is bounded');
});

check('no leftover references to the original product', () => {
  // This extension intentionally uses the public free-server session endpoint
  // (bal.clause.su), so that is allowed. What must never appear is the original
  // extension id.
  const banned = [/lklimgabcbcgnpdmhcgeomcpigimjdfe/i];
  const files = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'icons') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(js|mjs|json|html|css)$/i.test(name) && !/servers-verified/.test(name)) files.push(full);
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'ui'));
  walk(join(ROOT, 'tools'));
  files.push(join(ROOT, 'manifest.json'));
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of banned) {
      ok(!pattern.test(source), `${file} must not mention ${pattern}`);
    }
  }
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  for (const pattern of banned) {
    ok(!pattern.test(readme), `README must not mention ${pattern}`);
  }
});

check('configsEqual ignores Chrome-added defaults', async () => {
  const { configsEqual } = await import('../src/core/proxy.js');
  const ours = { mode: 'pac_script', pacScript: { data: 'x' } };
  const readback = { mode: 'pac_script', pacScript: { data: 'x', mandatory: false } };
  ok(configsEqual(ours, readback), 'mandatory must be ignored');
  ok(configsEqual({ mode: 'direct' }, { mode: 'direct' }), 'direct equal');
  ok(!configsEqual({ mode: 'direct' }, { mode: 'system' }), 'different modes differ');
  const a = { mode: 'fixed_servers', rules: { bypassList: ['a', 'b'] } };
  const b = { rules: { bypassList: ['a', 'b'] }, mode: 'fixed_servers' };
  ok(configsEqual(a, b), 'key order must not matter');
});

check('manifest is valid MV3 with minimal permissions', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  eq(manifest.manifest_version, 3);
  eq(manifest.background.type, 'module');
  ok(manifest.background.service_worker.endsWith('background.js'));

  const permissions = manifest.permissions;
  for (const needed of ['proxy', 'storage', 'webRequest', 'alarms', 'privacy']) {
    ok(permissions.includes(needed), `permission ${needed}`);
  }
  for (const forbidden of ['management', 'tabs', 'cookies', 'history', 'bookmarks']) {
    ok(!permissions.includes(forbidden), `permission ${forbidden} must be absent`);
  }
  eq(manifest.content_scripts, undefined, 'no content scripts');
  ok(!manifest.key, 'no embedded key');

  for (const path of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
  ]) {
    ok(existsSync(join(ROOT, path)), `referenced file ${path}`);
  }
});

check('popup layout is a fixed 360x600 panel that scrolls only the server list', () => {
  const html = readFileSync(join(ROOT, 'ui', 'popup.html'), 'utf8');
  const css = readFileSync(join(ROOT, 'ui', 'ui.css'), 'utf8');

  // Every id the popup script wires up must exist in the markup.
  for (const id of [
    'power', 'powerLabel', 'siteBanner', 'bannerText', 'bannerAdd', 'bannerOff',
    'chipTab', 'chipServer', 'chipPing', 'modeSeg', 'siteList', 'siteInput',
    'siteAdd', 'siteCount', 'statusLine', 'serverList', 'pingNow',
    'openOptions', 'openOptionsLink', 'footerState',
  ]) {
    ok(html.includes(`id="${id}"`), `popup.html must contain #${id}`);
  }

  // Fixed popup size, and no page-level scroll.
  ok(/body\.popup\s*\{[^}]*width:\s*360px/.test(css), 'popup body must be 360px wide');
  ok(/body\.popup\s*\{[^}]*height:\s*600px/.test(css), 'popup body must be 600px tall');
  ok(/body\.popup\s*\{[^}]*overflow:\s*hidden/.test(css), 'the popup panel must not scroll');

  // Only the server list may scroll.
  ok(/\.server-list\s*\{[^}]*overflow-y:\s*auto/.test(css), 'the server list must scroll');
  ok(!/main\.popup-content\s*\{[^}]*overflow-y:\s*auto/.test(css), 'the whole panel must not scroll');

  // No leftover "Пинг всех" button and no <select> menus in the popup.
  ok(!/id="pingAll"/.test(html), 'the big "Пинг всех" button must be gone');
  ok(!/<select\b/i.test(html), 'the popup must not use <select> menus');
});

check('icons are valid PNGs at the declared sizes', () => {
  for (const size of [16, 32, 48, 128]) {
    const file = join(ROOT, 'icons', `${size}.png`);
    ok(existsSync(file), `icons/${size}.png exists`);
    const data = readFileSync(file);
    eq(data.subarray(1, 4).toString('ascii'), 'PNG', `icons/${size}.png signature`);
    eq(data.readUInt32BE(16), size, `icons/${size}.png width`);
    eq(data.readUInt32BE(20), size, `icons/${size}.png height`);
    eq(data[24], 8, 'bit depth');
    eq(data[25], 6, 'RGBA colour type');
  }
});

check('every relative import resolves', () => {
  const files = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name === 'node_modules' || name === '.git') continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.js') || name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'ui'));

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const pattern = /from\s+['"](\.[^'"]+)['"]/g;
    let match;
    while ((match = pattern.exec(source))) {
      const target = resolve(dirname(file), match[1]);
      ok(existsSync(target), `${file} -> ${match[1]}`);
    }
    ok(!/\bchrome\.management\b/.test(source), `${file} must not touch chrome.management`);
  }
});

check('all scripts parse as ES modules', () => {
  const files = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name === 'node_modules' || name === '.git' || name === 'icons') continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.js') || name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'ui'));
  walk(join(ROOT, 'tests'));

  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

// --- report ----------------------------------------------------------------

// Async check: applyProxyConfig must refuse a non-ASCII PAC with pac_not_ascii.
try {
  const { applyProxyConfig } = await import('../src/core/proxy.js');
  let code = null;
  try {
    await applyProxyConfig({ mode: 'pac_script', pacScript: { data: '// привет\n' } });
  } catch (error) {
    code = error.message;
  }
  eq(code, 'pac_not_ascii', 'non-ASCII PAC must throw pac_not_ascii');
  passed += 1;
} catch (error) {
  failures.push(`applyProxyConfig rejects non-ASCII PAC: ${error.message}`);
}

// Async check: the probe pool stops at the first answer, caps parallelism and
// respects the overall budget.
try {
  const cancelProbe = () => signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const first = await runProbePool([
    cancelProbe(),
    async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { ok: true, id: 'win' }; },
    cancelProbe(),
    cancelProbe(),
  ], { concurrency: 4, attemptTimeoutMs: 2000, budgetMs: 2000 });
  eq(first.winner && first.winner.value.id, 'win', 'first answer wins');

  const hanging = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const budget = await runProbePool([hanging, hanging, hanging, hanging],
    { concurrency: 4, attemptTimeoutMs: 2000, budgetMs: 40 });
  ok(budget.timedOut, 'overall budget is enforced');
  ok(budget.results.every(item => item && item.ok === false), 'probes fail on budget');

  let active = 0;
  let peak = 0;
  const slow = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active -= 1;
    return { ok: false };
  };
  const parallel = await runProbePool(Array.from({ length: 8 }, () => slow),
    { concurrency: 4, attemptTimeoutMs: 1000, budgetMs: 2000 });
  eq(parallel.results.filter(item => item && item.ok === false).length, 8);
  ok(peak <= 4, `parallelism is capped (peak ${peak})`);
  passed += 4;
} catch (error) {
  failures.push(`probe pool: ${error.message}`);
}

// Async check: a private exit IP is rejected, and exhausting every candidate
// reports all_servers_dead.
try {
  const { installMock } = await import('./mock-chrome.mjs');
  const engine = await import('../src/core/engine.js');

  installMock({ proxiedIp: '172.31.252.5' });
  await engine.importServers('10.0.0.1:8080');
  await engine.setSelection('10.0.0.1:8080');
  const privateRun = await engine.connect();
  ok(!privateRun.ok, 'a private exit IP must not connect');
  eq(privateRun.error, 'private_exit_ip');
  ok(String(privateRun.message).includes('внутренний адрес'), 'private exit message is clear');

  installMock({ reachable: false });
  await engine.importServers('10.0.0.1:8080\n10.9.0.2:8080');
  const deadRun = await engine.connect();
  ok(!deadRun.ok, 'all-dead connect fails');
  eq(deadRun.error, 'all_servers_dead');
  ok(String(deadRun.message).includes('Ни один сервер'), 'all-dead message is clear');
  passed += 2;
} catch (error) {
  failures.push(`engine unified scenarios: ${error.message}`);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed:`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`All ${passed} checks passed.`);
