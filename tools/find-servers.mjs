// Tests candidate proxies for real: CONNECT tunnel + TLS to the hosts that
// matter (OpenAI / OpenRouter), then keeps only what works.
// Run: node tools/find-servers.mjs [maxTested] [keep]

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import net from 'node:net';

const MAX_TESTED = Number(process.argv[2]) || 400;
const KEEP = Number(process.argv[3]) || 20;
const CONCURRENCY = 80;
const CONNECT_TIMEOUT = 6000;
const TLS_TIMEOUT = 7000;
const HARD_TIMEOUT = 16000;

// The honest indicator: a real TLS session to OpenAI / OpenRouter.
const TARGETS = [
  { host: 'chatgpt.com', tag: 'chatgpt' },
  { host: 'openrouter.ai', tag: 'openrouter' },
];

const SOURCES = [
  'https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/http.txt',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt',
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
  'https://cdn.jsdelivr.net/gh/iplocate/free-proxy-list@main/protocols/http.txt',
];

function get(url, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? httpsRequest : httpRequest;
    const req = lib(url, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, res => {
      let body = '';
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 3_000_000) req.destroy();
      });
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300
        ? resolve(body)
        : reject(new Error(`http_${res.statusCode}`))));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function collect() {
  const all = [];
  for (const url of SOURCES) {
    try {
      const text = await get(url);
      const lines = text.split(/\r?\n/)
        .map(s => s.trim())
        .filter(s => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(s));
      if (lines.length) console.log(`  + ${lines.length} from ${url.replace('https://', '').slice(0, 60)}`);
      all.push(...lines);
    } catch (error) {
      console.log(`  ! ${url.replace('https://', '').slice(0, 60)} -> ${error.message}`);
    }
  }
  return [...new Set(all)];
}

/** CONNECT tunnel. Resolves with the raw socket positioned at the TLS start. */
function openTunnel(host, port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    let head = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) {
        socket.removeAllListeners();
        socket.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve(value);
      }
    };
    socket.setTimeout(CONNECT_TIMEOUT);
    socket.on('connect', () => {
      socket.write(`CONNECT ${target}:443 HTTP/1.1\r\nHost: ${target}:443\r\n\r\n`);
    });
    socket.on('data', chunk => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      const status = Number((/^HTTP\/[0-9.]+ (\d+)/.exec(head) || [])[1] || 0);
      if (status !== 200) return finish(new Error(`connect_${status}`));
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('timeout');
      socket.setTimeout(0);
      finish(null, socket);
    });
    socket.on('timeout', () => finish(new Error('connect_timeout')));
    socket.on('error', error => finish(error));
  });
}

function tlsOver(socket, target) {
  return new Promise((resolve, reject) => {
    let secure;
    const done = (error, value) => {
      try { secure.destroy(); } catch { /* already gone */ }
      error ? reject(error) : resolve(value);
    };
    try {
      secure = tlsConnect({ socket, servername: target, rejectUnauthorized: false }, () => {
        const cert = secure.getPeerCertificate();
        const cn = cert && cert.subject ? String(cert.subject.CN || '') : '';
        done(cn ? null : new Error('no_cn'), cn);
      });
      secure.setTimeout(TLS_TIMEOUT, () => done(new Error('tls_timeout')));
      secure.on('error', error => done(error));
    } catch (error) {
      done(error);
    }
  });
}

async function checkOne(entry) {
  const [host, portText] = entry.split(':');
  const results = {};
  for (const target of TARGETS) {
    let socket = null;
    try {
      socket = await openTunnel(host, Number(portText), target.host);
      results[target.tag] = await tlsOver(socket, target.host);
      socket = null;
    } catch {
      // This target is unreachable through this proxy.
    } finally {
      if (socket) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
    }
  }
  return results;
}

function mapPool(items, limit, worker) {
  return new Promise(resolve => {
    const out = new Array(items.length);
    let cursor = 0;
    let running = 0;
    let finished = 0;
    const launch = () => {
      while (running < limit && cursor < items.length) {
        const index = cursor++;
        running += 1;
        worker(items[index]).then(
          value => { out[index] = value; },
          () => { out[index] = null; },
        ).finally(() => {
          running -= 1;
          finished += 1;
          if (finished === items.length) resolve(out);
          else launch();
        });
      }
    };
    if (!items.length) resolve(out);
    else launch();
  });
}

const withTimeout = (promise, ms) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error('hard_timeout')), ms)),
]);

console.log('Собираю списки…');
const candidates = await collect();
const sample = candidates.slice(0, MAX_TESTED);
console.log(`Кандидатов: ${candidates.length}, проверяю ${sample.length}`);

const outcomes = await mapPool(sample, CONCURRENCY, entry =>
  withTimeout(checkOne(entry), HARD_TIMEOUT).catch(() => null));

const alive = [];
for (let i = 0; i < sample.length; i += 1) {
  const result = outcomes[i];
  if (!result) continue;
  const tags = Object.keys(result).filter(tag => result[tag]);
  if (!tags.length) continue;
  alive.push({ proxy: sample[i], tags, certs: result });
}

console.log(`\nЖивых: ${alive.length} из ${sample.length}`);
for (const item of alive.slice(0, 30)) {
  console.log(`  ${item.proxy}  ${item.tags.join('+')}  ${item.certs[item.tags[0]]}`);
}

// Prefer proxies reaching both targets; one entry per /24 so the pool is
// genuinely diverse instead of 20 ports of the same box.
alive.sort((a, b) => b.tags.length - a.tags.length);
const perSubnet = new Map();
const picked = [];
for (const item of alive) {
  const subnet = item.proxy.split('.').slice(0, 3).join('.');
  if (perSubnet.has(subnet)) continue;
  perSubnet.set(subnet, item);
  picked.push(item);
  if (picked.length >= KEEP) break;
}

// Second pass: if the /24 rule left us short, allow a second entry per /24
// but only on a different port.
if (picked.length < KEEP) {
  const secondPorts = new Map();
  for (const item of alive) {
    if (picked.includes(item)) continue;
    const subnet = item.proxy.split('.').slice(0, 3).join('.');
    const port = Number(item.proxy.split(':')[1]);
    const seen = secondPorts.get(subnet) || new Set();
    if (seen.has(port)) continue;
    seen.add(port);
    secondPorts.set(subnet, seen);
    picked.push(item);
    if (picked.length >= KEEP) break;
  }
}

const lines = picked.map(item => `${item.proxy}\t${item.tags.join('+')}`);
writeFileSync(new URL('../servers-verified.txt', import.meta.url), `${lines.join('\n')}\n`, 'utf8');
console.log(`\nГотово: ${picked.length} -> servers-verified.txt`);
void readFileSync;
void existsSync;