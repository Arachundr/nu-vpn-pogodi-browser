// Connection engine: the only place that decides when the proxy is changed.
// All public entry points are serialized, so two clicks can never interleave.

import {
  HEALTH_ALARM,
  PING_ALARM,
  PING_FRESH_MS,
  SUSPICIOUS_MS,
  PING_ATTEMPTS,
  PING_ATTEMPT_TIMEOUT_MS,
  PING_SWEEP_LIMIT,
  PING_SWEEP_BUDGET_MS,
  PING_SKIP_FRESH_MS,
  CONNECT_TIMEOUT_MS,
  CONNECT_BUDGET_MS,
  CANDIDATE_PARALLEL,
  CANDIDATE_ATTEMPT_TIMEOUT_MS,
  MAX_CANDIDATES,
  IP_URLS,
} from './constants.js';
import { buildProxyConfig, buildPac, normalizeDomainList, isPrivateHost } from './domains.js';
import { fetchRemoteServers, getServerPool, getCandidatePool } from './server-source.js';
import { fetchFreeServers, refreshFreeServers } from './free-servers.js';
import { probeRoute, fetchPublicIp, sameIp, hostMatchesDomain, isPublicIp, parseIpPayload } from './net.js';
import { probeUrlForSplit } from './constants.js';
import { getState, setState, getRuntime, setRuntime } from './storage.js';
import {
  applyProxyConfig,
  applyDirect,
  readProxySettings,
  verifyApplied,
  verifyDirect,
  isControlledByUs,
  setAuthEndpoint,
  setAuthEndpoints,
  setWebRtcPolicy,
} from './proxy.js';
import {
  selectCandidates,
  registerFailure,
  registerSuccess,
  decideHealth,
  canSwitch,
  summarizePing,
  sortByPing,
  runProbePool,
} from './policy.js';
import { dedupeServers, parseProxyPayload } from './servers.js';

let chain = Promise.resolve();

// Writes (anything that touches the proxy) are serialized so two clicks can
// never interleave. Reads must NOT join that queue: otherwise a slow connect
// attempt (several servers × several seconds each) freezes the popup and the
// options page, which looks exactly like "the extension is broken".
function locked(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// A user operation (connect/disconnect/toggle) counts as busy from the moment it
// is CALLED, not from when it reaches the write queue. Without this, a second
// click during connecting/disconnecting would queue behind the first and run
// after it — turning the VPN on and straight back off. The flag is module-level
// and is always cleared in finally, so an error or a preempted sweep cannot
// leave it stuck. Autosave actions (setSplit/updateSettings/setSelection/
// refreshServers) do not touch it, so they keep working while an op is in flight.
let userOpInFlight = false;

// Runs a user operation under the busy gate. The busy check and the preempt run
// synchronously (before the write queue) so a repeated click is rejected at once
// and a pending op still cuts a running sweep short.
function runUserOp(fn) {
  if (userOpInFlight) {
    return getState().then(state => ({ ok: false, error: 'busy', state }));
  }
  userOpInFlight = true;
  requestPreempt();
  return locked(fn).finally(() => {
    userOpInFlight = false;
  });
}

// --- Preemption ------------------------------------------------------------
// A background ping sweep can run for up to PING_SWEEP_BUDGET_MS. While it
// runs, a user click must not wait behind it: requestPreempt() (called at the
// very start of every public user action, before it joins the write queue)
// raises a flag and aborts the in-flight measurement, so the sweep unwinds and
// the user action runs next.
let preemptRequested = false;
let activeSweepAbort = null;
let pingSweeping = false;

/**
 * Interrupts the running ping sweep and marks that a user action is pending.
 * The next sweep must not start until the pending action has run.
 */
export function requestPreempt() {
  preemptRequested = true;
  if (activeSweepAbort) activeSweepAbort.abort();
}

// Serializes sweeps and rejects overlap: while one sweep is pending or running,
// a second call returns busy instead of queueing behind it.
function withSweepLock(fn) {
  if (pingSweeping) return Promise.resolve({ ok: false, error: 'busy' });
  pingSweeping = true;
  return locked(fn).finally(() => {
    pingSweeping = false;
  });
}

// Combines the per-attempt timeout with the sweep's preempt signal. Uses
// AbortSignal.any when available, otherwise a manual controller.
function combineSignals(signals) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      return controller.signal;
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

/**
 * Reads never join the write queue: a slow connect (several servers × several
 * seconds) must not freeze the popup. Storage writes are atomic per key, so a
 * read either sees the previous or the next state, never a torn one.
 */
export async function readUnlocked(fn) {
  return fn();
}

/**
 * The proxy config the engine believes is applied for the current server and
 * split mode, or null when no server is selected. Used to detect that someone
 * else replaced our proxy settings.
 */
export function expectedConfigFor(state, pool) {
  if (!state || !state.current || !state.current.serverId) return null;
  const server = (pool || []).find(item => item.id === state.current.serverId);
  if (!server) return null;
  return buildProxyConfig(server, state.split);
}

const ERROR_TEXT = {
  no_servers: 'Список серверов пуст. Обновите список или добавьте свои прокси.',
  server_not_found: 'Выбранный сервер не найден в списке.',
  proxy_control_blocked: 'Прокси управляется другим расширением. Отключите его в chrome://extensions.',
  proxy_control_not_controllable: 'Браузер не разрешает менять прокси.',
  proxy_readback_failed: 'Настройки прокси не применились.',
  proxy_direct_readback_failed: 'Не удалось вернуть прямое подключение.',
  split_tunneling_empty: 'Добавьте хотя бы один домен для режима «только выбранные».',
  proxy_ip_unchanged: 'Прокси не изменил внешний IP — соединение не защищено.',
  private_exit_ip: 'Сервер показал внутренний адрес вместо внешнего — не годится.',
  all_servers_dead: 'Ни один сервер не отвечает. Проверь интернет или обнови список серверов.',
  failed_to_fetch: 'Не удалось получить список серверов: нет связи с источником.',
  probe_http_0: 'Сервер не отвечает.',
  timeout: 'Сервер не ответил за 10 секунд.',
  server_down: 'Сервер не отвечает. Выбери другой или обнови пинг.',
  switch_limit: 'Сервер нестабилен. Автопереключение приостановлено, чтобы не перебирать серверы бесконечно.',
  split_domain_invalid: 'В списке есть неверный домен. Нужен формат example.com — без пробелов, путей и портов.',
  servers_parse_empty: 'Не удалось распознать ни одного адреса. Формат: host:port или user:pass@host:port.',
  settings_invalid: 'Проверьте числовые настройки: отрицательные и пустые значения недопустимы.',
};

export function humanizeError(code) {
  if (!code) return null;
  const raw = String(code);
  if (ERROR_TEXT[raw]) return ERROR_TEXT[raw];
  if (/^TypeError\b/i.test(raw) || /failed to fetch|networkerror|load failed/i.test(raw)) {
    return ERROR_TEXT.failed_to_fetch;
  }
  if (raw.startsWith('probe_http_')) return `Сервер ответил ошибкой HTTP ${raw.split('_').pop()}.`;
  if (raw.startsWith('http_')) return `Источник списка ответил HTTP ${raw.slice(5)}.`;
  return raw;
}

function alarmCreate(name, info) {
  return new Promise(resolve => {
    try {
      chrome.alarms.create(name, info);
    } catch {
      // ignore
    }
    resolve();
  });
}

function alarmClear(name) {
  return new Promise(resolve => {
    try {
      chrome.alarms.clear(name, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

async function armHealthAlarm(minutes) {
  await alarmCreate(HEALTH_ALARM, { periodInMinutes: Math.max(1, Number(minutes) || 2) });
}

async function clearHealthAlarm() {
  await alarmClear(HEALTH_ALARM);
}

async function armPingAlarm(minutes) {
  const value = Math.min(10, Math.max(5, Number(minutes) || 5));
  await alarmCreate(PING_ALARM, { periodInMinutes: value });
}

// True while a connect/disconnect transition is in flight; a second user action
// must be rejected instead of starting a parallel transition.
function isTransitioning(state) {
  return Boolean(state && (state.status === 'connecting' || state.status === 'disconnecting'));
}

function webrtcPolicyFor(state) {
  return state.webrtc && state.webrtc.strict === false ? 'compat' : 'strict';
}

async function applyWebRtcForOn(state) {
  return setWebRtcPolicy(webrtcPolicyFor(state));
}

async function capturePreviousProxy() {
  const runtime = await getRuntime();
  if (runtime.previousProxy) return;
  const before = await readProxySettings();
  if (before.ok && before.value && before.levelOfControl !== 'controlled_by_this_extension') {
    await setRuntime({ previousProxy: { value: before.value, levelOfControl: before.levelOfControl } });
  }
}

async function goOff(state) {
  await clearHealthAlarm();
  setAuthEndpoint(null);
  await setWebRtcPolicy('default');

  if (state.offBehavior === 'restore') {
    const runtime = await getRuntime();
    const saved = runtime.previousProxy && runtime.previousProxy.value;
    if (saved) {
      try {
        await applyProxyConfig(saved);
        const check = await verifyApplied(saved);
        if (check.ok) {
          await setRuntime({ previousProxy: null });
          return { ok: true, restored: true };
        }
      } catch {
        // Fall through to direct below.
      }
    }
  }

  try {
    await applyDirect();
    const check = await verifyDirect();
    await setRuntime({ previousProxy: null });
    return { ok: check.ok, error: check.ok ? null : 'proxy_direct_readback_failed' };
  } catch (error) {
    return { ok: false, error: error.message || 'proxy_direct_readback_failed' };
  }
}

async function markFailure(server, reason) {
  const runtime = await getRuntime();
  const state = await getState();
  const stats = registerFailure(runtime.stats, server.id, Date.now(), state.auto.cooldownMs);
  if (reason === 'private_exit_ip' || reason === 'proxy_ip_unchanged') {
    stats[server.id] = { ...stats[server.id], leak: reason };
  }
  await setRuntime({ stats });
}

async function ensurePool() {
  let pool = await getServerPool();
  if (pool.length > 0) return pool;
  try {
    await fetchRemoteServers({ force: true });
  } catch {
    // The caller reports the empty pool.
  }
  pool = await getServerPool();
  return pool;
}

async function stopWithError(message, { keepEnabled = false } = {}) {
  const state = await getState();
  const off = await goOff(state);
  const text = humanizeError(message) || humanizeError(off.error) || 'Не удалось подключиться.';
  await setState({
    enabled: keepEnabled ? state.enabled : false,
    status: 'error',
    phase: '',
    current: { serverId: null, label: null, pingMs: null, since: null },
    lastError: off.ok ? text : `${text} ${humanizeError(off.error) || ''}`.trim(),
    lastErrorAt: Date.now(),
  });
  return { ok: false, error: message, message: text, state: await getState() };
}

// Hosts used to probe several candidates at once. Each candidate gets its own
// host, so one PAC can route all of them through different proxies.
const PROBE_HOSTS = IP_URLS
  .map(url => {
    try { return new URL(url).hostname; } catch { return ''; }
  })
  .filter(Boolean);

function classifyProbeError(error) {
  if (!error) return 'timeout';
  const name = String(error.name || '');
  const message = String(error.message || '');
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|aborted/i.test(message)) {
    return 'timeout';
  }
  const http = /http_(\d{3})/.exec(message);
  if (http) return `http_${http[1]}`;
  return networkErrorText(error);
}

/**
 * Probes up to CANDIDATE_PARALLEL candidates through one temporary PAC (each
 * probe host is routed to a different candidate), then returns the first one
 * that answered. The caller still applies the winning config and re-checks it.
 */
async function probeCandidates(servers, state, deadline) {
  const batch = (servers || []).slice(0, CANDIDATE_PARALLEL);
  const hosts = PROBE_HOSTS.slice(0, batch.length);
  const count = Math.min(batch.length, hosts.length);
  if (count === 0) return { winner: null, results: [], batch: [] };

  const candidates = batch.slice(0, count);
  const extra = hosts.slice(0, count).map((host, index) => ({
    hosts: [host],
    endpoint: candidates[index],
  }));
  const pac = buildPac({
    only: state.split.mode === 'only' ? state.split.only : [],
    exclude: state.split.mode === 'exclude' ? state.split.exclude : [],
    endpoint: null,
    defaultProxy: false,
    extra,
  });

  setAuthEndpoints(candidates);
  await applyProxyConfig({ mode: 'pac_script', pacScript: { mandatory: true, data: pac } });

  const probes = candidates.map((server, index) => async signal => {
    const started = Date.now();
    const response = await fetch(`http://${hosts[index]}/?ts=${started}-${Math.random()}`, {
      cache: 'no-store',
      signal,
    });
    const ms = Date.now() - started;
    const ip = response.ok ? parseIpPayload(await response.text()) : null;
    return { ok: Boolean(ip), status: response.status, ms, ip: ip || null, server };
  });

  const outcome = await runProbePool(probes, {
    concurrency: CANDIDATE_PARALLEL,
    attemptTimeoutMs: CANDIDATE_ATTEMPT_TIMEOUT_MS,
    budgetMs: Math.max(1000, deadline - Date.now()),
  });
  return { ...outcome, batch: candidates };
}

async function connectLocked({ reason = 'manual', serverId = null, excludeId = null, autoOnly = false, keepEnabled = false } = {}) {
  // The whole body is guarded: any unexpected throw must land in stopWithError,
  // otherwise status stays "connecting" forever.
  try {
    const state = await getState();

    // A single explicit server keeps the short timeout; auto mode gets a larger
    // budget across all candidates so one slow proxy cannot exhaust the whole
    // attempt before the next one is even tried.
    const deadline = Date.now() + ((reason === 'manual' || reason === 'selection')
      ? CONNECT_TIMEOUT_MS
      : CONNECT_BUDGET_MS);

    // When the user takes the wheel (explicit connect or picking a server), the
    // auto-switch budget must start fresh. Otherwise a bad spell that exhausted
    // maxSwitches keeps blocking auto-switch for the whole window even after the
    // user reconnected by hand — the extension looks "stuck" for no reason.
    if (reason === 'manual' || reason === 'selection') {
      await setRuntime({ switchHistory: [] });
    }

    if (!serverId) {
      const control = await readProxySettings();
      if (control.levelOfControl === 'controlled_by_other_extensions' ||
          control.levelOfControl === 'not_controllable') {
        return stopWithError(
          control.levelOfControl === 'controlled_by_other_extensions'
            ? 'proxy_control_blocked'
            : 'proxy_control_not_controllable',
          { keepEnabled },
        );
      }
    }

    await setState({
      enabled: true,
      status: 'connecting',
      phase: reason === 'selection' ? 'Переключаю…' : 'Выбираем сервер',
      lastError: null,
    });

    // Make sure the free sessions are present (cached, or fetched once).
    await fetchFreeServers().catch(() => {});

    const pool = await ensurePool();
    if (pool.length === 0) return stopWithError('no_servers', { keepEnabled });

    // Unified catalog first, the old sources as a reserve. getCandidatePool
    // never throws: it always returns at least the built-in seed.
    const { unified, servers: combined } = await getCandidatePool();
    if (combined.length === 0) return stopWithError('no_servers', { keepEnabled });

    // Remember a direct IP once, so we can prove the proxy really changed it.
    // Use direct=true so the IP probe goes through a DIRECT host (bypasses the
    // proxy in "only" mode), giving the real external address.
    let directIp = state.directIp;
    if (!directIp || Date.now() - (state.directIpAt || 0) > 24 * 3600 * 1000) {
      if (!state.enabled || state.status === 'off' || state.status === 'error') {
        const ip = await fetchPublicIp({ direct: true }).catch(() => null);
        if (ip) {
          directIp = ip;
          await setState({ directIp: ip, directIpAt: Date.now() });
        }
      }
    }

    await capturePreviousProxy();

    const selection = serverId
      ? { mode: 'manual', serverId }
      : (!autoOnly && state.selection.mode === 'manual' && state.selection.serverId
        ? { mode: 'manual', serverId: state.selection.serverId }
        : { mode: 'auto', serverId: '' });

    const runtime = await getRuntime();

    const pickCandidates = (stats) => {
      const auto = { mode: 'auto', serverId: '' };
      const seen = new Set();
      const picked = [];
      const sources = [
        ...selectCandidates({ servers: unified, selection: auto, stats, now: Date.now(), limit: MAX_CANDIDATES, excludeId }),
        ...selectCandidates({ servers: pool, selection: auto, stats, now: Date.now(), limit: MAX_CANDIDATES, excludeId }),
      ];
      for (const server of sources) {
        if (seen.has(server.id)) continue;
        seen.add(server.id);
        picked.push(server);
        if (picked.length >= MAX_CANDIDATES) break;
      }
      return picked;
    };

    let candidates;
    if (selection.mode === 'manual') {
      const match = combined.find(server => server.id === selection.serverId);
      if (!match) return stopWithError('server_not_found', { keepEnabled });
      candidates = [match];
    } else {
      candidates = pickCandidates(runtime.stats);
      if (candidates.length === 0) {
        // Everything is cooling down: a single fresh look at the whole pool.
        await setRuntime({ stats: {} });
        candidates = pickCandidates({});
      }
      if (candidates.length === 0) return stopWithError('no_servers', { keepEnabled });
    }

    let lastError = 'no_servers';
    let attempted = 0;
    let sawOtherReason = false;

    for (let offset = 0; offset < candidates.length; offset += CANDIDATE_PARALLEL) {
      if (Date.now() > deadline) break;
      const batch = candidates.slice(offset, offset + CANDIDATE_PARALLEL);

      let probe;
      try {
        probe = await probeCandidates(batch, state, deadline);
      } catch {
        probe = { winner: null, results: [], batch };
      }

      if (!probe.winner) {
        for (let index = 0; index < batch.length; index += 1) {
          const server = batch[index];
          const record = (probe.results || [])[index];
          attempted += 1;
          lastError = record && Number.isInteger(record.status) && record.status > 0 && !record.ok
            ? `http_${record.status}`
            : classifyProbeError(record && record.error ? record.error : null);
          if (lastError !== 'proxy_ip_unchanged') sawOtherReason = true;
          await markFailure(server, lastError);
        }
        continue;
      }

      const server = probe.winner.value.server;
      attempted += 1;
      try {
        setAuthEndpoint(server);
        const verb = reason === 'selection' ? 'Переключаю' : 'Подключаемся';
        await setState({ phase: `${verb}: ${server.label || server.id}` });

        const config = buildProxyConfig(server, state.split);
        await applyProxyConfig(config);

        const readback = await verifyApplied(config);
        if (!readback.ok) throw new Error(readback.error || 'proxy_readback_failed');

        const route = await probeRoute(probeUrlForSplit(state.split));

        // Mandatory proof: the exit address must be public and different from
        // the direct one. A proxy that echoes a private address is a leak.
        const proxiedIp = await fetchPublicIp({
          exclude: state.split.mode === 'exclude' ? state.split.exclude : [],
        }).catch(() => null);
        if (proxiedIp !== null) {
          if (!isPublicIp(proxiedIp)) throw new Error('private_exit_ip');
          if (sameIp(directIp, proxiedIp)) throw new Error('proxy_ip_unchanged');
        }

        const pingMs = route.pingMs;
        const now = Date.now();
        const updatedRuntime = await getRuntime();
        await setRuntime({
          stats: registerSuccess(updatedRuntime.stats, server.id, now, pingMs),
          strikes: { ...updatedRuntime.strikes, [server.id]: { fail: 0, slow: 0 } },
          lastHealthAt: now,
        });

        await setState({
          enabled: true,
          status: 'on',
          phase: '',
          lastError: null,
          lastErrorAt: null,
          current: {
            serverId: server.id,
            label: server.label || server.id,
            pingMs,
            since: now,
          },
        });

        await applyWebRtcForOn(state);
        await armHealthAlarm(state.auto.healthIntervalMin);
        return { ok: true, state: await getState() };
      } catch (error) {
        lastError = error && error.message ? error.message : 'connect_failed';
        if (lastError !== 'proxy_ip_unchanged') sawOtherReason = true;
        await markFailure(server, lastError);
      }
    }

    if (selection.mode === 'manual') {
      return stopWithError(lastError, { keepEnabled });
    }
    if (attempted < candidates.length && Date.now() > deadline) {
      return stopWithError('timeout', { keepEnabled });
    }
    if (lastError === 'proxy_ip_unchanged' && !sawOtherReason) {
      return stopWithError('proxy_ip_unchanged', { keepEnabled });
    }
    return stopWithError('all_servers_dead', { keepEnabled });
  } catch (error) {
    const message = error && error.message ? error.message : 'connect_failed';
    return stopWithError(/^TypeError\b/i.test(message) ? 'failed_to_fetch' : message, { keepEnabled });
  }
}

/**
 * Re-applies the auth credentials for the current server. The service worker
 * can be woken at any time, and the module-level auth endpoint is lost on wake,
 * so Basic proxies would answer 407 until this runs again.
 */
export async function ensureAuthEndpoint() {
  const state = await getState();
  if (!state.current || !state.current.serverId) {
    setAuthEndpoint(null);
    return;
  }
  const { servers: pool } = await getCandidatePool();
  const server = pool.find(item => item.id === state.current.serverId);
  setAuthEndpoint(server || null);
}

/**
 * Detects that the applied proxy is no longer ours (another extension or the
 * user changed it) and rebuilds the connection. Ignores our own writes because
 * they match expectedConfigFor.
 */
export function enforceRoute() {
  return locked(async () => {
    const state = await getState();
    if (!state.enabled) return { ok: true, skipped: true };
    await ensureAuthEndpoint();
    const { servers: pool } = await getCandidatePool();
    const expected = expectedConfigFor(state, pool);
    if (!expected) return { ok: true, skipped: true };
    const applied = await verifyApplied(expected, 800);
    if (!applied.ok) return connectLocked({ reason: 'proxy_changed' });
    return { ok: true, state: await getState() };
  });
}

async function reapplyRoute(state) {
  const { servers: pool } = await getCandidatePool();
  const server = pool.find(item => item.id === state.current.serverId);
  if (!server) return connectLocked({ reason: 'route_missing' });

  try {
    setAuthEndpoint(server);
    const config = buildProxyConfig(server, state.split);
    await applyProxyConfig(config);
    const readback = await verifyApplied(config);
    if (!readback.ok) throw new Error(readback.error || 'proxy_readback_failed');
    const probe = await probeRoute(probeUrlForSplit(state.split));
    await setState({ current: { ...state.current, pingMs: probe.pingMs }, lastError: null });
    return { ok: true, state: await getState() };
  } catch {
    // The old route is gone. Rebuild the connection through another server
    // rather than leaving the extension "enabled" while traffic is direct.
    await setRuntime({ stats: registerFailure((await getRuntime()).stats, state.current.serverId, Date.now(), state.auto.cooldownMs) });
    return connectLocked({ reason: 'reapply_failed' });
  }
}

async function disconnectLocked() {
  const state = await getState();
  await setState({ enabled: false, status: 'disconnecting', phase: 'Отключаемся', lastError: null });
  const off = await goOff(state);
  if (!off.ok) {
    await setState({
      enabled: false,
      status: 'error',
      phase: '',
      current: { serverId: null, label: null, pingMs: null, since: null },
      lastError: humanizeError(off.error),
      lastErrorAt: Date.now(),
    });
    return { ok: false, error: off.error, state: await getState() };
  }
  await setState({
    enabled: false,
    status: 'off',
    phase: '',
    current: { serverId: null, label: null, pingMs: null, since: null },
    lastError: null,
    lastErrorAt: null,
  });
  return { ok: true, state: await getState() };
}

export function connect(options = {}) {
  return runUserOp(async () => {
    try {
      const state = await getState();
      if (isTransitioning(state)) return { ok: false, error: 'busy', state };
      return connectLocked(options);
    } finally {
      preemptRequested = false;
    }
  });
}

export function disconnect() {
  return runUserOp(async () => {
    try {
      const state = await getState();
      if (isTransitioning(state)) return { ok: false, error: 'busy', state };
      return disconnectLocked();
    } finally {
      preemptRequested = false;
    }
  });
}

export function toggle() {
  return runUserOp(async () => {
    try {
      const state = await getState();
      if (isTransitioning(state)) return { ok: false, error: 'busy', state };
      return state.enabled || state.status === 'on'
        ? disconnectLocked()
        : connectLocked({ reason: 'manual' });
    } finally {
      preemptRequested = false;
    }
  });
}

export function listServers() {
  return readUnlocked(async () => {
    const state = await getState();
    const { servers: pool } = await getCandidatePool();
    const results = state.ping && state.ping.results ? state.ping.results : {};
    const now = Date.now();
    const servers = sortByPing(pool, results, now, PING_FRESH_MS);
    const at = state.ping ? state.ping.at : null;
    const stale = !Number.isFinite(at) || now - at > PING_FRESH_MS;
    return { ok: true, servers, pingAt: at, stale };
  });
}

// Three ready-made characters for the chase, so nobody has to tune numbers.
const CHASE_PRESETS = Object.freeze({
  calm: {
    pingThresholdMs: 3500, slowStrikes: 3, failureStrikes: 2,
    maxAttempts: 4, maxSwitches: 2, cooldownMs: 5 * 60 * 1000, healthIntervalMin: 3,
  },
  normal: {
    pingThresholdMs: 1800, slowStrikes: 2, failureStrikes: 1,
    maxAttempts: 6, maxSwitches: 4, cooldownMs: 3 * 60 * 1000, healthIntervalMin: 2,
  },
  fast: {
    pingThresholdMs: 900, slowStrikes: 1, failureStrikes: 1,
    maxAttempts: 8, maxSwitches: 6, cooldownMs: 2 * 60 * 1000, healthIntervalMin: 1,
  },
});

export function setChasePreset(preset) {
  return locked(async () => {
    const values = CHASE_PRESETS[preset];
    if (!values) return { ok: false, error: 'preset_unknown' };
    const next = await setState({ auto: { ...values, enabled: true } });
    if (next.enabled && next.status === 'on') {
      await armHealthAlarm(next.auto.healthIntervalMin);
    }
    return { ok: true, state: next };
  });
}

/**
 * Health tick without the "must already be connected" guard: used right after
 * a manual connect, so a server that answers the first probe but is already
 * unusably slow gets replaced instead of surviving a full interval.
 */
export function healthCheckNow() {
  return locked(async () => {
    const state = await getState();
    if (!state.enabled || state.status !== 'on' || !state.current.serverId) {
      return { ok: true, skipped: true, state };
    }
    return healthTick();
  });
}

export function setSplit(split) {
  requestPreempt();
  return locked(async () => {
    try {
      const mode = split && split.mode;
      if (!['all', 'exclude', 'only'].includes(mode)) {
        return { ok: false, error: 'split_mode_invalid' };
      }
      const exclude = normalizeDomainList(split.exclude || []);
      const only = normalizeDomainList(split.only || []);
      if (!exclude || !only) {
        return { ok: false, error: 'split_domain_invalid', message: humanizeError('split_domain_invalid') };
      }
      if (mode === 'only' && only.length === 0) {
        return { ok: false, error: 'split_tunneling_empty', message: humanizeError('split_tunneling_empty') };
      }

      const next = await setState({ split: { mode, exclude, only } });
      if (next.enabled && next.status === 'on') return reapplyRoute(next);
      return { ok: true, state: next };
    } finally {
      preemptRequested = false;
    }
  });
}

/**
 * Re-applies the stored split to the live connection (or reports there is
 * nothing to apply). The popup calls this on open so the last configuration is
 * enforced without a separate "Apply" button.
 */
export function applySplitNow() {
  return locked(async () => {
    const state = await getState();
    if (state.enabled && state.status === 'on') return reapplyRoute(state);
    return { ok: true, skipped: true, state };
  });
}

export function setSelection(serverId) {
  requestPreempt();
  return locked(async () => {
    try {
      const state = await getState();
      if (isTransitioning(state)) return { ok: false, error: 'busy', state };

      const { servers: pool } = await getCandidatePool();
      if (serverId && serverId !== 'auto' && !pool.some(server => server.id === serverId)) {
        return { ok: false, error: 'server_not_found' };
      }

      // Picking a server that the last fresh sweep saw as down must not silently
      // do nothing: say so and let the user pick another or refresh the ping.
      if (serverId && serverId !== 'auto') {
        const results = state.ping && state.ping.results ? state.ping.results : {};
        const rec = results[serverId];
        const fresh = rec && Number.isFinite(rec.at) && Date.now() - rec.at <= PING_FRESH_MS;
        if (fresh && rec.ok === false) {
          return { ok: false, error: 'server_down', message: humanizeError('server_down'), state };
        }
      }

      const selection = serverId && serverId !== 'auto'
        ? { mode: 'manual', serverId }
        : { mode: 'auto', serverId: '' };
      const next = await setState({ selection });
      if (next.enabled && next.status === 'on') {
        const prevId = state.current && state.current.serverId;
        const result = await connectLocked({
          reason: 'selection',
          serverId: selection.mode === 'manual' ? serverId : null,
        });
        // On failure keep the previously working server instead of dropping to a
        // dead state; surface the error so the user knows the pick did not take.
        if (!result.ok && prevId && prevId !== serverId) {
          const back = await connectLocked({ reason: 'selection', serverId: prevId });
          if (back.ok) {
            return { ok: false, error: result.error, message: result.message || humanizeError(result.error), state: back.state };
          }
        }
        return result;
      }
      return { ok: true, state: next };
    } finally {
      preemptRequested = false;
    }
  });
}

export function updateSettings(patch) {
  requestPreempt();
  return locked(async () => {
    try {
      const allowed = {};
      if (patch.auto && typeof patch.auto === 'object') {
        const auto = {};
        const numbers = ['pingThresholdMs', 'slowStrikes', 'failureStrikes', 'maxAttempts',
          'maxSwitches', 'switchWindowMs', 'cooldownMs', 'healthIntervalMin', 'pingIntervalMin'];
        for (const key of numbers) {
          if (patch.auto[key] === undefined) continue;
          let value = Number(patch.auto[key]);
          // Per-key floor. The switch-budget keys must stay positive, otherwise a
          // zero window/cooldown would silently disable the "no endless hopping"
          // guarantee that the whole chase mode is built on.
          const floor = {
            pingThresholdMs: 100,
            slowStrikes: 1,
            failureStrikes: 1,
            healthIntervalMin: 1,
            maxAttempts: 1,
            maxSwitches: 1,
            switchWindowMs: 1000,
            cooldownMs: 1000,
            pingIntervalMin: 5,
          }[key] ?? 0;
          if (!Number.isFinite(value) || value < floor) {
            return { ok: false, error: 'settings_invalid', message: humanizeError('settings_invalid') };
          }
          // The ping cadence is capped at 10 minutes.
          if (key === 'pingIntervalMin' && value > 10) value = 10;
          auto[key] = value;
        }
        if (patch.auto.enabled !== undefined) auto.enabled = Boolean(patch.auto.enabled);
        allowed.auto = auto;
      }
      if (patch.webrtc && patch.webrtc.strict !== undefined) {
        allowed.webrtc = { strict: Boolean(patch.webrtc.strict) };
      }
      if (patch.offBehavior === 'direct' || patch.offBehavior === 'restore') {
        allowed.offBehavior = patch.offBehavior;
      }

      const next = await setState(allowed);
      if (allowed.auto && allowed.auto.pingIntervalMin !== undefined) {
        await armPingAlarm(next.auto.pingIntervalMin);
      }
      if (next.enabled && next.status === 'on') {
        if (allowed.webrtc) await applyWebRtcForOn(next);
        if (allowed.auto && allowed.auto.healthIntervalMin !== undefined) {
          await armHealthAlarm(next.auto.healthIntervalMin);
        }
      }
      return { ok: true, state: next };
    } finally {
      preemptRequested = false;
    }
  });
}

export function refreshServers() {
  return locked(async () => {
    const result = await fetchRemoteServers({ force: true });
    await refreshFreeServers().catch(() => {});
    const { servers: pool } = await getCandidatePool({ forceUnified: true });
    return {
      ok: pool.length > 0,
      count: pool.length,
      fromCache: Boolean(result.fromCache),
      error: pool.length === 0 ? 'no_servers' : null,
      state: await getState(),
    };
  });
}

export function importServers(text) {
  return locked(async () => {
    const raw = String(text || '').trim();
    if (!raw) {
      const next = await setState({ manualServers: [] });
      return { ok: true, count: 0, state: next };
    }
    const parsed = parseProxyPayload(raw);
    if (parsed.length === 0) {
      return { ok: false, error: 'servers_parse_empty', message: humanizeError('servers_parse_empty') };
    }
    const servers = dedupeServers(parsed, { max: 60, perSubnet: 4 });
    const next = await setState({ manualServers: servers });
    return { ok: true, count: servers.length, state: next };
  });
}

export function healthTick() {
  return locked(async () => {
    const state = await getState();
    if (!state.enabled || state.status !== 'on' || !state.current.serverId) {
      return { ok: true, skipped: true };
    }

    // If the applied proxy is no longer ours, rebuild before trusting the probe.
    const { servers: pool } = await getCandidatePool();
    const expected = expectedConfigFor(state, pool);
    if (expected) {
      const applied = await verifyApplied(expected, 800);
      if (!applied.ok) return connectLocked({ reason: 'verify_failed' });
    }

    let probe = null;
    try {
      probe = await probeRoute(probeUrlForSplit(state.split));
    } catch {
      probe = null;
    }

    const runtime = await getRuntime();
    const id = state.current.serverId;
    const strikes = runtime.strikes[id] || { fail: 0, slow: 0 };
    const decision = decideHealth({
      ok: Boolean(probe),
      pingMs: probe ? probe.pingMs : null,
      thresholdMs: state.auto.pingThresholdMs,
      failure: strikes.fail,
      slow: strikes.slow,
      failureLimit: state.auto.failureStrikes,
      slowLimit: state.auto.slowStrikes,
    });

    const now = Date.now();
    await setRuntime({
      strikes: { ...runtime.strikes, [id]: { fail: decision.failure, slow: decision.slow } },
      lastHealthAt: now,
    });

    if (probe) {
      await setState({ current: { ...state.current, pingMs: probe.pingMs } });
    }

    if (decision.action !== 'switch') {
      // A healthy tick clears a lingering "auto-switch paused" warning, so the
      // popup never keeps showing a stale problem after the route recovered.
      if (probe && state.lastError) {
        await setState({ lastError: null, lastErrorAt: null });
      }
      return { ok: true, action: decision.action, state: await getState() };
    }
    if (!state.auto.enabled) {
      return { ok: true, action: 'switch_skipped', reason: 'auto_disabled', state: await getState() };
    }

    const guard = canSwitch(runtime.switchHistory, now, state.auto.maxSwitches, state.auto.switchWindowMs);
    if (!guard.allowed) {
      await setState({
        lastError: humanizeError('switch_limit'),
        lastErrorAt: now,
      });
      return { ok: false, error: 'switch_limit', state: await getState() };
    }

    const next = selectCandidates({
      servers: pool,
      selection: { mode: 'auto', serverId: '' },
      stats: runtime.stats,
      now,
      limit: 1,
      excludeId: id,
    });
    if (next.length === 0) {
      await setState({ lastError: humanizeError('no_servers'), lastErrorAt: now });
      return { ok: false, error: 'no_servers', state: await getState() };
    }

    await setRuntime({ switchHistory: [...guard.history, now] });
    // A failed auto-switch must not turn the VPN off: keep the user's intent.
    const result = await connectLocked({
      reason: `health_${decision.reason}`,
      excludeId: id,
      autoOnly: true,
      keepEnabled: true,
    });
    return result;
  });
}

export function reconcile() {
  return locked(async () => {
    const state = await getState();
    if (state.enabled) {
      // A "connecting" status older than 90s is stuck (e.g. the worker slept
      // mid-connect): force a fresh attempt instead of waiting forever.
      if (state.status === 'connecting' && Date.now() - (state.updatedAt || 0) > 90000) {
        return connectLocked({ reason: 'stuck' });
      }
      // The auth endpoint lives in module memory and is lost on worker wake.
      await ensureAuthEndpoint();
      const alive = await probeRoute(probeUrlForSplit(state.split)).then(() => true).catch(() => false);
      if (alive) {
        await setState({ status: 'on', phase: '', lastError: null });
        await applyWebRtcForOn(state);
        await armHealthAlarm(state.auto.healthIntervalMin);
        return { ok: true, state: await getState() };
      }
      return connectLocked({ reason: 'startup' });
    }

    const details = await readProxySettings();
    if (isControlledByUs(details) && details.value && details.value.mode !== 'direct') {
      await applyDirect().catch(() => {});
    }
    await setWebRtcPolicy('default');
    await clearHealthAlarm();
    setAuthEndpoint(null);
    if (state.status !== 'off' || state.lastError) {
      await setState({
        status: 'off',
        phase: '',
        current: { serverId: null, label: null, pingMs: null, since: null },
        lastError: null,
        lastErrorAt: null,
      });
    }
    return { ok: true, state: await getState() };
  });
}

// A short, credential-free reason for a failed probe: only the network error's
// name and message, capped so it is safe to store and show.
function networkErrorText(error) {
  if (!error) return null;
  const name = error.name ? String(error.name) : 'Error';
  const message = error.message ? String(error.message) : '';
  return (message ? `${name}: ${message}` : name).slice(0, 120);
}

/**
 * Measures one server by routing the IP probe hosts through it with a temporary
 * PAC, then fetching the probe `PING_ATTEMPTS` times. Returns the median with
 * outliers dropped and a `suspicious` flag for sub-`SUSPICIOUS_MS` values (the
 * probe clearly never left the machine). The caller applies/restores the proxy.
 */
async function measureServer(server, state, pool, timeoutMs, preemptSignal) {
  const current = state.enabled
    ? pool.find(item => item.id === state.current.serverId) || null
    : null;
  const pac = buildPac({
    only: state.split.mode === 'only' ? state.split.only : [],
    exclude: state.split.mode === 'exclude' ? state.split.exclude : [],
    endpoint: state.enabled ? current : null,
    defaultProxy: state.split.mode !== 'only',
    forceProxyHosts: [],
    forceDirectHosts: [],
    extra: [{ hosts: ['api.ipify.org', 'icanhazip.com'], endpoint: server }],
  });
  const config = { mode: 'pac_script', pacScript: { mandatory: true, data: pac } };

  setAuthEndpoint(server);
  await applyProxyConfig(config);

  const samples = [];
  let ip = null;
  let ok = false;
  let lastErr = null;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = preemptSignal ? combineSignals([timeoutSignal, preemptSignal]) : timeoutSignal;
  for (let attempt = 0; attempt < PING_ATTEMPTS; attempt += 1) {
    // A preempt aborts the in-flight request; stop retrying immediately.
    if (preemptSignal && preemptSignal.aborted) break;
    const started = Date.now();
    try {
      const response = await fetch(`http://api.ipify.org/?ts=${started}-${Math.random()}`, {
        cache: 'no-store',
        signal,
      });
      const ms = Date.now() - started;
      const text = String(await response.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) ip = text;
      if (response.ok) {
        samples.push(ms);
        ok = true;
        lastErr = null;
      } else {
        lastErr = `http_${response.status}`;
        // A hard auth/HTTP failure (e.g. 407) will not improve on retry: stop
        // spending the remaining attempts on a node already known dead.
        if (/^http_4\d\d$/.test(lastErr)) break;
      }
    } catch (error) {
      // This attempt failed; remember why (no credentials, network text only).
      lastErr = classifyProbeError(error);
      // A timeout/abort means the whole measurement budget is spent; retrying
      // would just re-measure the same dead node in this sweep.
      if (lastErr === 'timeout') break;
    }
  }

  const { ms, suspicious } = summarizePing(samples, { suspiciousBelowMs: SUSPICIOUS_MS });
  // A server that answers with a private/internal exit address is not a tunnel,
  // even though the HTTP request succeeded.
  const privateExit = ok && ip !== null && !isPublicIp(ip);
  const good = ok && !privateExit;
  return {
    ms: good ? ms : null,
    ip,
    ok: good,
    suspicious,
    err: good ? null : (privateExit ? 'private_exit_ip' : lastErr),
  };
}

/**
 * Runs a ping sweep over the pool (or the given ids), writing every result to
 * state.ping.results through the shared measurement so the auto sweep and the
 * manual "Обновить сейчас" never disagree. The routing that was active before
 * the sweep is restored at the end; the user's tabs keep their route throughout
 * because only the probe hosts are wrapped through each candidate server.
 *
 * The sweep is interruptible: requestPreempt() aborts the in-flight measurement
 * and the loop stops before the next server, keeping the results already
 * gathered and returning { ok:false, aborted:true }. A preempted sweep does NOT
 * restore the previous proxy config: the user action that follows in the write
 * queue applies the config it needs, and restoring here could overwrite it.
 *
 * A wall-clock budget (PING_SWEEP_BUDGET_MS) caps one run; the round-robin
 * cursor (state.ping.cursor) records where to resume so several alarms cover the
 * whole pool instead of the same first PING_SWEEP_LIMIT servers.
 */
async function runPingSweep({ ids = null, limit = PING_SWEEP_LIMIT, timeoutMs = PING_ATTEMPT_TIMEOUT_MS } = {}) {
  const state = await getState();
  // Never sweep during a connect/disconnect transition.
  if (isTransitioning(state)) return { ok: false, error: 'busy' };
  // A user action is pending (it called requestPreempt): skip this cycle and let
  // it run; consume the flag so the next alarm can sweep normally.
  if (preemptRequested) {
    preemptRequested = false;
    return { ok: false, error: 'busy' };
  }

  // The full combined list is used to find the current server and to restore
  // the previous route. Only the unified catalog and the user's own proxies are
  // measured: pinging the legacy 80-server pool wasted minutes on dead nodes.
  const { unified, servers: pool } = await getCandidatePool();
  const manual = Array.isArray(state.manualServers) ? state.manualServers : [];
  const pingList = dedupeServers([...unified, ...manual], { max: 80, perSubnet: 6 });
  const total = ids ? 0 : pingList.length;
  const prevAt = state.ping && Number.isFinite(state.ping.at) ? state.ping.at : null;
  const prevConfig = (state.enabled && state.status === 'on')
    ? expectedConfigFor(state, pool)
    : { mode: 'direct' };

  const results = { ...(state.ping && state.ping.results ? state.ping.results : {}) };
  const now0 = Date.now();
  const startedAt = now0;
  let done = 0;
  let cursor = Number.isFinite(state.ping.cursor) ? state.ping.cursor : 0;

  // Build the ordered work list for this run. In auto mode the cursor picks the
  // start and fresh servers are skipped (but the cursor still moves past them).
  const work = [];
  if (ids) {
    const wanted = new Set(ids);
    for (const server of pool) {
      if (wanted.has(server.id)) work.push({ server, idx: null, nextCursor: null });
    }
  } else if (total > 0) {
    const start = ((cursor % total) + total) % total;
    for (let i = 0; i < total && work.length < limit; i += 1) {
      const idx = (start + i) % total;
      const server = pingList[idx];
      const rec = results[server.id];
      const fresh = rec && Number.isFinite(rec.at) && now0 - rec.at <= PING_SKIP_FRESH_MS;
      if (fresh) continue;
      work.push({ server, idx, nextCursor: (idx + 1) % total });
    }
  }

  const pingState = (running, at, cursorValue) => ({
    running, done, total: work.length, at, cursor: cursorValue, results: { ...results },
  });

  const sweepAbort = new AbortController();
  activeSweepAbort = sweepAbort;
  let preempted = false;
  await setState({ ping: pingState(true, prevAt, cursor) });

  try {
    for (const item of work) {
      // Stop before the next server if a user action asked us to.
      if (preemptRequested) { preempted = true; break; }
      // Out of time: leave the cursor on this server for the next run.
      if (!ids && Date.now() - startedAt > PING_SWEEP_BUDGET_MS) break;

      let entry;
      try {
        entry = await measureServer(item.server, state, pool, timeoutMs, sweepAbort.signal);
      } catch (error) {
        entry = { ms: null, ip: null, ok: false, suspicious: false, err: networkErrorText(error) };
      }
      // The measurement was cut short by a preempt: do not record a half result.
      if (preemptRequested) { preempted = true; break; }

      const now = Date.now();
      results[item.server.id] = {
        ms: entry.ms,
        ip: entry.ip,
        ok: entry.ok,
        suspicious: entry.suspicious,
        err: entry.err || null,
        reason: entry.ok ? null : (entry.err || 'error'),
        at: now,
      };

      // Keep runtime stats in step, but never record a suspicious sub-10ms value
      // as a real ping: it would wrongly rank the server first.
      const runtime = await getRuntime();
      const stats = entry.ok
        ? registerSuccess(runtime.stats, item.server.id, now, entry.suspicious ? null : entry.ms)
        : registerFailure(runtime.stats, item.server.id, now, state.auto.cooldownMs);
      await setRuntime({ stats });

      done += 1;
      if (!ids) cursor = item.nextCursor;
      await setState({ ping: pingState(true, prevAt, cursor) });
    }
  } finally {
    activeSweepAbort = null;
    // A preempted sweep leaves the proxy alone: the user action that follows in
    // the write queue applies the config it needs, and restoring here would race
    // with (and could overwrite) that config.
    if (!preempted) {
      let restored = false;
      if (prevConfig) {
        try {
          await applyProxyConfig(prevConfig);
          restored = (await verifyApplied(prevConfig)).ok;
        } catch {
          restored = false;
        }
      }
      if (!restored) await applyDirect().catch(() => {});
      await ensureAuthEndpoint();
      if (!restored && state.enabled) {
        await setState({
          status: 'error',
          lastError: humanizeError('proxy_readback_failed'),
          lastErrorAt: Date.now(),
        });
      }
    }
    // The preempt signal is consumed by this aborted sweep.
    if (preempted) preemptRequested = false;
  }

  const at = Date.now();
  await setState({ ping: pingState(false, at, cursor) });
  if (preempted) return { ok: false, aborted: true, at, results: { ...results } };
  return { ok: true, at, results: { ...results } };
}

/**
 * Manual "Обновить сейчас" diagnostic. Same measurement and storage as the
 * background sweep, so the UI never diverges.
 */
export function pingServers({ ids = null } = {}) {
  return withSweepLock(() => runPingSweep({ ids }));
}

/** Background sweep driven by the PING_ALARM. Survives worker sleep. */
export function autoPing() {
  return withSweepLock(() => runPingSweep({}));
}

/**
 * Pure: the route a URL would take under the given split, matching the PAC
 * (private/local hosts always direct). Returns 'direct' | 'proxy' | 'unknown'.
 */
export function routeForUrl(url, split) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return 'unknown';
  }
  if (!host) return 'unknown';
  if (isPrivateHost(host)) return 'direct';

  const mode = split && split.mode ? split.mode : 'all';
  if (mode === 'exclude') {
    const list = Array.isArray(split.exclude) ? split.exclude : [];
    return list.some(domain => hostMatchesDomain(host, domain)) ? 'direct' : 'proxy';
  }
  if (mode === 'only') {
    const list = Array.isArray(split.only) ? split.only : [];
    return list.some(domain => hostMatchesDomain(host, domain)) ? 'proxy' : 'direct';
  }
  return 'proxy';
}

/**
 * Checks whether a site answers through the current route: a short no-store GET
 * to the site origin. Returns { ok, status, error } and never throws.
 */
export async function siteHealth(url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return { ok: false, status: 0, error: 'bad_url' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(origin, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      status: response.status,
      error: response.ok ? null : `http_${response.status}`,
    };
  } catch (error) {
    return { ok: false, status: 0, error: error && error.message ? error.message : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export async function diagnostics() {
  const state = await readUnlocked(() => getState());
  const runtime = await readUnlocked(() => getRuntime());
  const details = await readProxySettings();
  const pool = await readUnlocked(() => getServerPool());
  const stats = {};
  for (const [id, value] of Object.entries(runtime.stats || {})) {
    stats[pool.find(server => server.id === id)?.label || id] = {
      ping: value.pingMs ? `${Math.round(value.pingMs)} мс` : null,
      okAt: value.lastOkAt || null,
      pausedUntil: value.failUntil || null,
    };
  }

  // Honest proof: the address the outside world sees right now, compared with
  // the direct address captured before the tunnel went up. On demand only, so
  // the extra request never slows the popup.
  // In "only" mode, externalIp goes through the proxy (IP_URLS), while
  // directIp was captured via DIRECT_IP_URLS — the comparison is valid.
  let externalIp = null;
  try {
    externalIp = await fetchPublicIp({
      direct: false,
      exclude: state.split.mode === 'exclude' ? state.split.exclude : [],
    });
  } catch {
    externalIp = null;
  }
  const directIp = state.directIp || null;
  const ipChanged = externalIp && directIp ? !sameIp(directIp, externalIp) : null;
  const pingAt = state.ping && Number.isFinite(state.ping.at) ? state.ping.at : null;
  const stale = !pingAt || Date.now() - pingAt > PING_FRESH_MS;

  return {
    state,
    runtime: {
      lastHealthAt: runtime.lastHealthAt,
      switchHistory: runtime.switchHistory,
      stats,
    },
    proxy: details,
    poolSize: pool.length,
    webrtc: state.webrtc,
    externalIp,
    directIp,
    ipChanged,
    pingAt,
    stale,
  };
}
