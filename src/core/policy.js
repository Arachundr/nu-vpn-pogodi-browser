// Pure decision helpers for server selection and health-based switching.
// Keeping these free of chrome APIs makes the tricky part unit-testable.

export function pruneHistory(history, now, windowMs) {
  return (Array.isArray(history) ? history : []).filter(at => Number.isFinite(at) && now - at < windowMs);
}

export function canSwitch(history, now, max, windowMs) {
  const pruned = pruneHistory(history, now, windowMs);
  return { allowed: pruned.length < Math.max(1, max), history: pruned };
}

export function selectCandidates({ servers, selection, stats, now, limit = 4, excludeId = null }) {
  const list = Array.isArray(servers) ? servers : [];
  if (selection && selection.mode === 'manual' && selection.serverId) {
    const exact = list.find(server => server.id === selection.serverId);
    return exact ? [exact] : [];
  }

  const failures = stats && typeof stats === 'object' ? stats : {};
  const available = list.filter(server => {
    if (excludeId && server.id === excludeId) return false;
    const stat = failures[server.id];
    return !stat || !stat.failUntil || stat.failUntil <= now;
  });

  const scored = available.map((server, index) => {
    const stat = failures[server.id] || {};
    return {
      server,
      index,
      pinned: server.pinned === true,
      ping: Number.isFinite(stat.pingMs) ? stat.pingMs : Infinity,
      okAt: stat.lastOkAt || 0,
    };
  });

  scored.sort((a, b) => {
    // Pinned free servers are always tried first.
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.ping !== b.ping) return a.ping - b.ping;
    if (a.okAt !== b.okAt) return b.okAt - a.okAt;
    return a.index - b.index;
  });

  return scored.slice(0, Math.max(1, limit)).map(item => item.server);
}

export function registerSuccess(stats, id, now, pingMs) {
  const next = { ...(stats || {}) };
  const prev = next[id] || {};
  next[id] = { ...prev, pingMs, lastOkAt: now, lastFailAt: 0, failUntil: 0 };
  return next;
}

export function registerFailure(stats, id, now, cooldownMs) {
  const next = { ...(stats || {}) };
  const prev = next[id] || {};
  next[id] = { ...prev, lastFailAt: now, failUntil: now + cooldownMs, pingMs: null };
  return next;
}

export function decideHealth({
  ok,
  pingMs,
  thresholdMs,
  failure,
  slow,
  failureLimit = 2,
  slowLimit = 3,
}) {
  let nextFailure = ok ? 0 : (failure || 0) + 1;
  let nextSlow = ok && Number.isFinite(pingMs) && pingMs > thresholdMs ? (slow || 0) + 1 : 0;

  if (!ok && nextFailure >= failureLimit) {
    return { action: 'switch', reason: 'unreachable', failure: nextFailure, slow: 0 };
  }
  if (ok && nextSlow >= slowLimit) {
    return { action: 'switch', reason: 'slow', failure: 0, slow: nextSlow };
  }
  return { action: 'none', reason: ok ? 'ok' : 'failing', failure: nextFailure, slow: nextSlow };
}

export function describeServer(server) {
  if (!server) return '';
  const country = server.country ? `${server.country} · ` : '';
  return `${country}${server.host}:${server.port}`;
}

/** Median of the finite values, or null when there are none. */
export function median(values) {
  const list = (Array.isArray(values) ? values : [])
    .filter(value => Number.isFinite(value))
    .slice()
    .sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2);
}

/**
 * Reduces raw attempt durations to one representative value. The median already
 * rejects outliers; values above `outlierFactor` × median are dropped anyway.
 * A result below `suspiciousBelowMs` is flagged: the probe clearly did not go
 * through the server (local cache / wrong route), so it must not rank first.
 */
export function summarizePing(samples, { suspiciousBelowMs = 10, outlierFactor = 5 } = {}) {
  const list = (Array.isArray(samples) ? samples : [])
    .filter(value => Number.isFinite(value) && value >= 0);
  if (!list.length) return { ms: null, suspicious: false };
  const med = median(list);
  const filtered = list.filter(value => value <= med * outlierFactor);
  const ms = median(filtered.length ? filtered : list);
  return { ms, suspicious: ms < suspiciousBelowMs };
}

/**
 * Orders servers for the UI by fresh ping: servers with a usable (fresh, ok,
 * not suspicious) measurement come first, fastest first; everything else keeps
 * its original order at the end. A server without data never overtakes one
 * with data.
 */
export function sortByPing(servers, results, now = Date.now(), freshMs = 10 * 60 * 1000) {
  const list = Array.isArray(servers) ? servers : [];
  const res = results && typeof results === 'object' ? results : {};
  return list
    .map((server, index) => {
      const rec = res[server.id];
      const fresh = Boolean(rec && Number.isFinite(rec.at) && now - rec.at <= freshMs);
      const usable = fresh && rec.ok === true && Number.isFinite(rec.ms) && rec.suspicious !== true;
      return { server, index, usable, ms: usable ? rec.ms : Infinity };
    })
    .sort((a, b) => {
      if (a.usable !== b.usable) return a.usable ? -1 : 1;
      if (a.usable && a.ms !== b.ms) return a.ms - b.ms;
      return a.index - b.index;
    })
    .map(item => item.server);
}

/**
 * Orders servers for display and selection: reachable (not cooling down) first,
 * then fastest measured ping, then most recently seen working. Never reorders
 * the pinned top group — the caller keeps those on top by id.
 */
export function sortServers(servers, stats, now = Date.now()) {
  const list = Array.isArray(servers) ? servers : [];
  const failures = stats && typeof stats === 'object' ? stats : {};
  return list
    .map((server, index) => {
      const stat = failures[server.id] || {};
      return {
        server,
        index,
        pinned: server.pinned === true,
        cooling: Boolean(stat.failUntil && stat.failUntil > now),
        // Live measurement wins; the seed's measured baseline is the fallback so
        // the list is ordered sensibly before the first real health check.
        ping: Number.isFinite(stat.pingMs) ? stat.pingMs
          : Number.isFinite(server.pingMs) ? server.pingMs
            : Infinity,
        okAt: stat.lastOkAt || 0,
      };
    })
    .sort((a, b) => {
      // Pinned free servers stay on top of the list.
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.cooling !== b.cooling) return a.cooling ? 1 : -1;
      if (a.ping !== b.ping) return a.ping - b.ping;
      if (a.okAt !== b.okAt) return b.okAt - a.okAt;
      return a.index - b.index;
    })
    .map(item => item.server);
}
