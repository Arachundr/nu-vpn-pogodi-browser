// Central constants and default state for "ну, ВПН, погоди!".
// No promotional, account or paid-tier code lives here by design.

export const KEYS = Object.freeze({
  state: 'state',
  servers: 'serversCache',
  runtime: 'runtime',
});

export const HEALTH_ALARM = 'vpn-health-check';

// Background ping sweep: refreshes state.ping.results on a fixed cadence so the
// server list is ordered by fresh measurements even when the popup is closed.
export const PING_ALARM = 'vpn-ping-sweep';

// A ping result is "fresh" (usable for ordering) while it is no older than this.
export const PING_FRESH_MS = 10 * 60 * 1000;

// Any measured value below this is a lie (the probe never left the machine).
export const SUSPICIOUS_MS = 10;

// Attempts per server and per-attempt timeout for the HTTP ping sweep.
export const PING_ATTEMPTS = 3;
export const PING_ATTEMPT_TIMEOUT_MS = 3000;

// Upper bound on servers measured in one sweep, so a sweep cannot run forever.
export const PING_SWEEP_LIMIT = 24;

// Hard wall-clock budget for one sweep. Servers not reached in time are left for
// the next run; the cursor (state.ping.cursor) remembers where to resume.
export const PING_SWEEP_BUDGET_MS = 60 * 1000;

// A result no older than this is skipped at the start of a sweep (it is still
// fresh enough to order the list), so the cursor keeps moving to new servers.
export const PING_SKIP_FRESH_MS = 5 * 60 * 1000;

// A user-initiated connect that does not finish in time is rolled back.
export const CONNECT_TIMEOUT_MS = 10000;

// Auto-connect budget across all candidates. A single explicit server keeps the
// shorter CONNECT_TIMEOUT_MS above.
export const CONNECT_BUDGET_MS = 40000;

// Candidate probing: a few servers are probed at once, each with its own
// attempt timeout, and the first answer wins.
export const CANDIDATE_PARALLEL = 4;
export const CANDIDATE_ATTEMPT_TIMEOUT_MS = 5000;
export const MAX_CANDIDATES = 12;

// Hosts that must never leave the machine, in addition to private ranges.
// Chrome understands <local>, hostnames and CIDR entries in bypassList.
export const BASE_BYPASS = Object.freeze([
  '<local>',
  'localhost',
  '127.0.0.1',
  '[::1]',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '*.local',
  '*.lan',
  '*.internal',
]);

export const MAX_SPLIT_DOMAINS = 200;

// Host used for the proxied IP probe. The PAC always routes it through the
// proxy in every split mode, so it proves the tunnel carries traffic.
export const PROBE_HOST = 'api.ipify.org';

// Host used for the direct IP probe. The PAC and the Chrome bypass list always
// let it go DIRECT, so it reveals the real external address before the tunnel.
export const DIRECT_PROBE_HOST = 'ifconfig.me';

export const DEFAULT_STATE = Object.freeze({
  version: 1,
  enabled: false,
  status: 'off', // off | connecting | on | disconnecting | error
  phase: '',
  lastError: null,
  lastErrorAt: null,

  split: {
    mode: 'all', // all | exclude | only
    exclude: [],
    only: [],
  },

  selection: {
    mode: 'auto', // auto | manual
    serverId: '',
  },

  // Servers pasted by the user; they survive list refreshes.
  manualServers: [],

  // Legacy "pinned" list (kept for compatibility). The visible top group is
  // now the live free servers (source === 'free' && pinned).
  topServers: [],

  auto: {
    enabled: true,
    // Preset "just make it work": change the server as soon as it stops
    // answering, and after a couple of slow answers. The switch budget below
    // is what stops endless hopping.
    pingThresholdMs: 1800,
    slowStrikes: 2,
    failureStrikes: 1,
    maxAttempts: 6,
    maxSwitches: 4,
    switchWindowMs: 10 * 60 * 1000,
    cooldownMs: 3 * 60 * 1000,
    healthIntervalMin: 2,
    // Background ping sweep cadence, minutes (clamped to 5..10).
    pingIntervalMin: 5,
  },

  webrtc: {
    // When VPN is ON: true = disable non-proxied UDP.
    // false = Discord-compatible "default_public_interface_only".
    strict: true,
  },

  // direct  -> OFF always restores a direct connection (predictable)
  // restore -> OFF restores whatever proxy configuration existed before
  offBehavior: 'direct',

  current: {
    serverId: null,
    label: null,
    pingMs: null,
    since: null,
  },

  // Background/manual ping sweep state (see engine.pingServers / autoPing).
  // results: { id: { ms, ip, ok, suspicious, at } }
  ping: {
    running: false,
    done: 0,
    total: 0,
    at: null,
    // Round-robin position into the pool for the next background sweep, so
    // several alarms cover the whole list instead of the same first servers.
    cursor: 0,
    results: {},
  },

  directIp: null,
  directIpAt: null,
  updatedAt: 0,
});

export const DEFAULT_RUNTIME = Object.freeze({
  stats: {}, // serverId -> { pingMs, lastOkAt, lastFailAt, failUntil }
  strikes: {}, // serverId -> { fail, slow }
  switchHistory: [],
  lastHealthAt: null,
});

export const FETCH_TIMEOUT_MS = 7000;
export const READBACK_TIMEOUT_MS = 1200;

export const CANARY_URL = 'https://www.gstatic.com/generate_204';

// Probe used for health checks. In "only" split mode the probe must go through
// the proxy (the PAC forces PROBE_HOST through the tunnel); otherwise it uses
// the canary, which is always routed by the current proxy configuration.
export function probeUrlForSplit(split) {
  if (split && split.mode === 'only') {
    return `https://${PROBE_HOST}?format=json`;
  }
  return CANARY_URL;
}

// IP-probe URLs: they go through the current route (PAC forces them via the
// proxy in "only" mode) and report the address the outside world sees.
export const IP_URLS = [
  'https://api.ipify.org?format=json',
  'https://icanhazip.com/',
  'https://ipinfo.io/ip',
  'https://checkip.amazonaws.com/',
];

// Direct-IP probe: a host the PAC and bypass list always let go DIRECT, so it
// reports the real external address before the tunnel goes up.
export const DIRECT_IP_URLS = [
  'https://ifconfig.me/all.json',
];