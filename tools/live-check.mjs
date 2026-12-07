// Live diagnosis of the loaded extension in an isolated headless Chrome.
// Run: node tools/live-check.mjs
// Node 26, no dependencies. Does not modify the extension and never kills
// chrome by image name: only the PID tree it spawned is terminated.

import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitByAvailability } from '../src/core/policy.js';
import { PING_FRESH_MS } from '../src/core/constants.js';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
// Chrome 137+ ignores --load-extension; Edge (same Chromium) still loads it.
const BROWSERS = [
  { name: 'chrome', bin: 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
  { name: 'edge', bin: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' },
];
const PORT = 9333;
const BASE = `http://127.0.0.1:${PORT}`;
const SCRATCH = path.join(tmpdir(), 'nu-vpn-live-check');
const PROFILES = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let child = null;
let worker = null;
let page = null;
let pageWsUrl = null;
const consoleErrors = [];

function pushError(text) {
  const value = String(text || '').trim();
  if (!value) return;
  if (consoleErrors.length >= 20) return;
  if (consoleErrors.includes(value)) return;
  consoleErrors.push(value);
}

async function getJson(url, method = 'GET', timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method, signal: controller.signal });
    const text = await response.text();
    try {
      return { ok: response.ok, status: response.status, body: JSON.parse(text) };
    } catch {
      return { ok: response.ok, status: response.status, body: text };
    }
  } catch (error) {
    return { ok: false, status: 0, body: String(error && error.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const handlers = new Map();
    let seq = 0;
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}, timeoutMs = 30000) {
          seq += 1;
          const id = seq;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`cdp_timeout:${method}`));
            }, timeoutMs);
            pending.set(id, { res, rej, timer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(method, fn) {
          if (!handlers.has(method)) handlers.set(method, []);
          handlers.get(method).push(fn);
        },
        close() {
          try { ws.close(); } catch { /* ignore */ }
        },
      });
    });
    ws.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.rej(new Error(message.error.message || 'cdp_error'));
        else entry.res(message.result);
        return;
      }
      if (message.method && handlers.has(message.method)) {
        for (const fn of handlers.get(message.method)) {
          try { fn(message.params || {}); } catch { /* ignore */ }
        }
      }
    });
    ws.addEventListener('error', () => reject(new Error('cdp_websocket_error')));
    ws.addEventListener('close', () => reject(new Error('cdp_websocket_closed')));
  });
}

function attachDiagnostics(client) {
  client.on('Runtime.consoleAPICalled', params => {
    if (params.type !== 'error' && params.type !== 'warning') return;
    const parts = (params.args || []).map(arg => {
      if (arg && Object.prototype.hasOwnProperty.call(arg, 'value')) return String(arg.value);
      return String(arg.description || arg.type || '');
    });
    pushError(`${params.type}: ${parts.join(' ')}`);
  });
  client.on('Runtime.exceptionThrown', params => {
    const details = params.exceptionDetails || {};
    const text = details.exception && details.exception.description
      ? details.exception.description
      : details.text;
    pushError(`exception: ${text}`);
  });
  client.on('Log.entryAdded', params => {
    const entry = params.entry || {};
    if (entry.level !== 'error' && entry.level !== 'warning') return;
    pushError(`${entry.level} [${entry.source || 'log'}] ${entry.text || ''}`);
  });
}

async function evaluate(client, expression, timeoutMs = 30000) {
  const result = await client.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    timeoutMs,
  );
  if (result && result.exceptionDetails) {
    const details = result.exceptionDetails;
    return {
      __evalError: details.exception && details.exception.description
        ? details.exception.description
        : details.text || 'evaluate_failed',
    };
  }
  return result && result.result ? result.result.value : undefined;
}

function messageExpr(type, payload = {}) {
  const message = JSON.stringify({ type, ...payload });
  return `new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(${message}, response => {
        const error = chrome.runtime.lastError;
        if (error) resolve({ ok: false, error: error.message });
        else resolve(response);
      });
    } catch (error) {
      resolve({ ok: false, error: String(error && error.message || error) });
    }
  })`;
}

async function sendMessage(type, payload = {}, timeoutMs = 30000) {
  if (!page) throw new Error('no_extension_page');
  const value = await evaluate(page, messageExpr(type, payload), timeoutMs);
  if (value && value.__evalError) return { ok: false, error: value.__evalError };
  return value;
}

async function findWorkerTarget() {
  const list = await getJson(`${BASE}/json/list`);
  const targets = Array.isArray(list.body) ? list.body : [];
  return {
    targets,
    workerTarget: targets.find(target =>
      (target.type === 'service_worker' || target.type === 'background_page') &&
      String(target.url || '').startsWith('chrome-extension://') &&
      /\/src\/background\.js(\?|$)/.test(String(target.url || ''))),
  };
}

async function waitForWorker(deadlineMs = 30000) {
  const started = Date.now();
  let lastTargets = [];
  while (Date.now() - started < deadlineMs) {
    const found = await findWorkerTarget();
    lastTargets = found.targets;
    if (found.workerTarget && found.workerTarget.webSocketDebuggerUrl) {
      return { workerTarget: found.workerTarget, targets: found.targets };
    }
    await sleep(250);
  }
  return { workerTarget: null, targets: lastTargets };
}

async function createExtensionPage(extensionId) {
  const url = `chrome-extension://${extensionId}/ui/options.html`;
  const created = await getJson(`${BASE}/json/new?${encodeURIComponent(url)}`, 'PUT');
  let wsUrl = created && created.body && created.body.webSocketDebuggerUrl;
  if (!wsUrl) {
    const list = await getJson(`${BASE}/json/list`);
    const targets = Array.isArray(list.body) ? list.body : [];
    const target = targets.find(item => String(item.url || '').startsWith(url));
    wsUrl = target && target.webSocketDebuggerUrl;
  }
  if (!wsUrl) throw new Error('cannot_open_extension_page');
  return wsUrl;
}

async function storageSnapshot() {
  const value = await evaluate(worker, `new Promise(resolve => {
    chrome.storage.local.get(null, data => resolve(data || {}));
  })`, 10000);
  if (!value || value.__evalError) return { __evalError: value && value.__evalError };
  return value;
}

function storageSummary(raw, status) {
  const state = (raw && raw.state) || {};
  return {
    keys: Object.keys(raw || {}),
    enabled: Boolean(state.enabled),
    status: state.status || status || null,
    mode: state.split ? state.split.mode : null,
    selection: state.selection || null,
    current: state.current || null,
    lastError: state.lastError || null,
    pingAt: state.ping ? state.ping.at : null,
    pingRunning: Boolean(state.ping && state.ping.running),
    directIp: state.directIp || null,
    state,
  };
}

const IP_FETCH = `(async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('https://api.ipify.org', { cache: 'no-store', signal: controller.signal });
    return { ok: response.ok, status: response.status, text: (await response.text()).trim() };
  } catch (error) {
    return { ok: false, error: String(error && error.name || '') + ': ' + String(error && error.message || error) };
  } finally {
    clearTimeout(timer);
  }
})()`;

const TUNNEL_CHECK = `(async () => {
  const out = {};
  const first = new AbortController();
  const t1 = setTimeout(() => first.abort(), 8000);
  try {
    out.ipify = await (await fetch('https://api.ipify.org', { cache: 'no-store', signal: first.signal })).text();
  } catch (error) {
    out.ipifyError = String(error && error.name || '') + ': ' + String(error && error.message || error);
  } finally {
    clearTimeout(t1);
  }
  const second = new AbortController();
  const t2 = setTimeout(() => second.abort(), 8000);
  try {
    const response = await fetch('https://gstatic.com/generate_204', { cache: 'no-store', signal: second.signal });
    out.gstaticStatus = response.status;
  } catch (error) {
    out.gstaticError = String(error && error.name || '') + ': ' + String(error && error.message || error);
  } finally {
    clearTimeout(t2);
  }
  return out;
})()`;

function pingServerList(state, listResponse) {
  const results = state && state.ping && state.ping.results ? state.ping.results : {};
  const servers = listResponse && Array.isArray(listResponse.servers) ? listResponse.servers : [];
  return servers.map(server => {
    const record = results[server.id] || {};
    return {
      id: server.id,
      label: server.label || server.country || server.id,
      host: server.host,
      port: server.port,
      source: server.source || 'seed',
      ping: Number.isFinite(record.ms) ? record.ms : null,
      ok: record.ok === true,
      ip: record.ip || null,
      suspicious: record.suspicious === true,
      lastError: record.err || null,
      at: Number.isFinite(record.at) ? record.at : null,
    };
  });
}

function summarizeVerdict({ statusAfterConnect, connectRaw, tunnelAfterConnect, tunnelAfterPing, ipDirect, ipThroughProxy, pingServers, pingRaw, phases }) {
  const state = (statusAfterConnect && statusAfterConnect.state) || {};
  const userVisibleError = (connectRaw && connectRaw.ok === false && (connectRaw.message || connectRaw.error))
    || state.lastError
    || null;
  const failed = (pingServers || []).filter(server => server.ok !== true);
  const pingOk = (pingServers || []).length - failed.length;
  const lastPhase = [...(phases || [])].reverse().find(item => item && item.phase) || null;
  const gstatic = tunnelAfterConnect ? tunnelAfterConnect.gstaticStatus : null;
  const ipChanged = ipDirect && ipThroughProxy ? ipDirect !== ipThroughProxy : null;
  let outcome = 'unknown';
  if (connectRaw && connectRaw.ok === false) outcome = 'connect_failed';
  else if (state.status === 'error') outcome = 'state_error';
  else if (state.status === 'on') outcome = ipChanged === false ? 'proxy_ip_unchanged' : 'connected';
  else if (state.status === 'off') outcome = 'disconnected';
  return {
    outcome,
    userVisibleError,
    errorCode: connectRaw ? connectRaw.error || null : null,
    statusAfterConnect: state.status || null,
    currentServer: state.current || null,
    lastConnectingPhase: lastPhase,
    ipChanged,
    pingOk,
    pingFailed: failed.length,
    pingFailedServers: failed.slice(0, 5).map(server => ({ label: server.label, lastError: server.lastError })),
    gstaticStatus: gstatic,
    gstaticError: tunnelAfterConnect ? tunnelAfterConnect.gstaticError || null : null,
    tunnelAfterPing: tunnelAfterPing || null,
  };
}

async function killChrome() {
  try { if (worker) worker.close(); } catch { /* ignore */ }
  try { if (page) page.close(); } catch { /* ignore */ }
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    await new Promise(resolve => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
  } else {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  await sleep(1500);
}

async function launchBrowser(browser) {
  const profile = path.join(SCRATCH, `live-profile-${process.pid}-${browser.name}`);
  PROFILES.push(profile);
  mkdirSync(profile, { recursive: true });
  const args = [
    '--headless=new',
    `--user-data-dir=${profile}`,
    `--disable-extensions-except=${REPO}`,
    `--load-extension=${REPO}`,
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
  ];
  console.error(`[live-check] browser: ${browser.name} (${browser.bin})`);
  console.error(`[live-check] profile: ${profile}`);
  const proc = spawn(browser.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', chunk => { log += String(chunk); });
  proc.stderr.on('data', chunk => { log += String(chunk); });
  proc.on('exit', code => { console.error(`[live-check] ${browser.name} exit code ${code}`); });
  return { proc, log: () => log };
}

async function run() {
  let found = null;
  let browserLog = '';
  for (const browser of BROWSERS) {
    const launched = await launchBrowser(browser);
    child = launched.proc;
    const waitMs = browser.name === 'chrome' ? 12000 : 30000;
    found = await waitForWorker(waitMs);
    browserLog = launched.log();
    if (found.workerTarget) break;
    console.error(`[live-check] ${browser.name}: no extension worker, log tail: ${browserLog.slice(-600)}`);
    await killChrome();
    child = null;
  }
  if (!found || !found.workerTarget) {
    return {
      result: { error: 'no_service_worker', targets: found ? found.targets : [], browserLog: browserLog.slice(-4000) },
      code: 2,
    };
  }

  const extensionId = String(found.workerTarget.url).split('/')[2];
  console.error(`[live-check] worker: ${found.workerTarget.url}`);

  worker = await connectCdp(found.workerTarget.webSocketDebuggerUrl);
  attachDiagnostics(worker);
  await worker.send('Runtime.enable');
  await worker.send('Log.enable');

  pageWsUrl = await createExtensionPage(extensionId);
  page = await connectCdp(pageWsUrl);
  await page.send('Runtime.enable');

  // Give the options page a moment to reach the extension runtime.
  let pageReady = false;
  for (let i = 0; i < 20 && !pageReady; i += 1) {
    const href = await evaluate(page, 'location.href').catch(() => null);
    pageReady = typeof href === 'string' && href.startsWith('chrome-extension://');
    if (!pageReady) await sleep(250);
  }
  if (!pageReady) throw new Error('extension_page_not_ready');

  const rawStorage = await storageSnapshot();
  let statusRaw = await sendMessage('getState', {}, 15000);
  if (!statusRaw || statusRaw.ok !== true) {
    // The page may still be booting; retry once.
    await sleep(500);
    statusRaw = await sendMessage('getState', {}, 15000);
  }
  const storage = storageSummary(rawStorage, statusRaw && statusRaw.state && statusRaw.state.status);
  const statusAction = 'getState';

  const ipDirectBaseline = await evaluate(worker, IP_FETCH, 15000);
  let ipDirect = ipDirectBaseline && ipDirectBaseline.text ? ipDirectBaseline.text : null;
  if (!ipDirect && statusRaw && statusRaw.state && statusRaw.state.directIp) {
    ipDirect = statusRaw.state.directIp;
  }

  // Connect exactly like the power button in the popup: type "toggle".
  const phases = [];
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const snapshot = await sendMessage('getState', {}, 10000).catch(() => null);
      const state = snapshot && snapshot.state;
      if (state) {
        const phase = String(state.phase || '').trim();
        const status = String(state.status || '');
        if (phase && (!phases.length || phases[phases.length - 1].phase !== phase)) {
          phases.push({ at: Date.now(), status, phase });
        }
      }
      await sleep(300);
    }
  })();

  let connectRaw;
  try {
    connectRaw = await sendMessage('toggle', {}, 40000);
  } catch (error) {
    connectRaw = { ok: false, error: String(error && error.message || error) };
  } finally {
    polling = false;
    await poller.catch(() => {});
  }
  if (!connectRaw) connectRaw = { ok: false, error: 'no_response' };

  const statusAfterConnect = await sendMessage('getState', {}, 15000);
  const stateAfterConnect = statusAfterConnect && statusAfterConnect.state ? statusAfterConnect.state : {};

  const tunnelAfterConnect = await evaluate(worker, TUNNEL_CHECK, 25000);
  const ipThroughProxy = tunnelAfterConnect && tunnelAfterConnect.ipify
    ? String(tunnelAfterConnect.ipify).trim()
    : null;

  // Refresh pings the same way the "Обновить пинг сейчас" button does.
  let pingResponse;
  try {
    pingResponse = await sendMessage('pingServers', { ids: null }, 80000);
  } catch (error) {
    pingResponse = { ok: false, error: String(error && error.message || error) };
  }
  if (!pingResponse) pingResponse = { ok: false, error: 'no_response' };

  const afterPingStatus = await sendMessage('getState', {}, 15000);
  const afterPingState = afterPingStatus && afterPingStatus.state ? afterPingStatus.state : {};
  const listResponse = await sendMessage('listServers', {}, 15000);
  const pingServers = pingServerList(afterPingState, listResponse);
  const tunnelAfterPing = await evaluate(worker, TUNNEL_CHECK, 25000);

  // What the popup shows by default vs. behind "Показать недоступные".
  const listServersAll = listResponse && Array.isArray(listResponse.servers) ? listResponse.servers : [];
  const pingResults = afterPingState.ping && afterPingState.ping.results ? afterPingState.ping.results : {};
  const { visible, hidden } = splitByAvailability(listServersAll, pingResults, Date.now(), PING_FRESH_MS);
  const visibleSummary = visible.map(server => ({
    id: server.id,
    label: server.label || server.country || server.id,
    ping: Number.isFinite((pingResults[server.id] || {}).ms) ? Math.round(pingResults[server.id].ms) : null,
  }));
  const hiddenReasons = hidden.reduce((acc, server) => {
    const rec = pingResults[server.id] || {};
    const reason = !Number.isFinite(rec.at) ? 'нет данных'
      : rec.err || rec.reason || (rec.suspicious ? 'подозрительный' : !rec.ok ? 'ошибка' : 'устарел');
    acc[reason] = (acc[reason] || 0) + 1;
    return acc;
  }, {});
  const noAuthErrorsVisible = visible.every(server => {
    const rec = pingResults[server.id] || {};
    return rec.ok === true && rec.err !== 'http_407' && rec.reason !== 'http_407';
  });
  const availability = {
    visibleCount: visible.length,
    hiddenCount: hidden.length,
    visibleAtLeastOne: visible.length >= 1,
    no407Visible: noAuthErrorsVisible,
    visible: visibleSummary,
    hiddenReasons,
  };

  const pingRaw = {
    response: pingResponse,
    at: afterPingState.ping ? afterPingState.ping.at : null,
    running: Boolean(afterPingState.ping && afterPingState.ping.running),
    done: afterPingState.ping ? afterPingState.ping.done : null,
    total: afterPingState.ping ? afterPingState.ping.total : null,
    servers: pingServers,
    availability,
  };

  // Turn the VPN back off if the connection stayed up.
  let disconnectRaw = null;
  let ipDirectOffVpn = null;
  const stillEnabled = Boolean(afterPingState.enabled) || afterPingState.status === 'on';
  if (stillEnabled) {
    try {
      disconnectRaw = await sendMessage('toggle', {}, 40000);
    } catch (error) {
      disconnectRaw = { ok: false, error: String(error && error.message || error) };
    }
    await sleep(1200);
    const off = await evaluate(worker, IP_FETCH, 15000);
    ipDirectOffVpn = off && off.text ? off.text : null;
    if (!ipDirectOffVpn) {
      const freshStorage = await storageSnapshot();
      const freshDirect = freshStorage && freshStorage.state ? freshStorage.state.directIp : null;
      ipDirectOffVpn = freshDirect || null;
    }
  } else {
    ipDirectOffVpn = ipDirect;
  }

  const finalStorage = await storageSnapshot();
  const finalStatus = await sendMessage('getState', {}, 15000).catch(() => null);

  const verdict = summarizeVerdict({
    statusAfterConnect: { state: stateAfterConnect },
    connectRaw,
    tunnelAfterConnect,
    tunnelAfterPing,
    ipDirect,
    ipThroughProxy,
    pingServers,
    pingRaw,
    phases,
  });
  verdict.disconnect = disconnectRaw;
  verdict.finalStatus = finalStatus && finalStatus.state ? finalStatus.state.status : null;
  verdict.finalLastError = finalStatus && finalStatus.state ? finalStatus.state.lastError : null;

  const result = {
    extensionId,
    storage: storageSummary(finalStorage, finalStatus && finalStatus.state && finalStatus.state.status),
    statusAction,
    statusRaw,
    pingRaw,
    connectRaw,
    ipThroughProxy,
    ipDirect,
    ipDirectOffVpn,
    consoleErrors,
    verdict,
    extra: {
      tunnelAfterConnect,
      tunnelAfterPing,
      phases,
      disconnectRaw,
    },
  };
  return { result, code: 0 };
}

let outcome;
try {
  outcome = await run();
} catch (error) {
  outcome = {
    result: {
      error: String(error && error.message || error),
      consoleErrors,
    },
    code: 1,
  };
} finally {
  await killChrome();
  for (const profile of PROFILES) {
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(JSON.stringify(outcome.result, null, 2));
process.exit(outcome.code);
