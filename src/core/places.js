// Groups the server pool into places ("места") for the popup.
// A place is a (location, short) pair; the cheapest live node represents it.

const SHORT_BY_SOURCE = {
  bunny: 'BN',
  censor: 'CT',
  dp: 'DP',
  rusvpn: 'RV',
  anonvpn: 'AV',
  browsec: 'BR',
};
const SOURCE_PRIORITY = {
  bunny: 0,
  censor: 1,
  dp: 2,
  rusvpn: 3,
  anonvpn: 4,
  browsec: 5,
  unified: 6,
};
const SHORT_CODES = new Set(Object.values(SHORT_BY_SOURCE));

function placeName(server) {
  if (typeof server.place === 'string' && server.place.trim()) return server.place.trim();
  if (typeof server.label === 'string') {
    const first = server.label.split('·')[0].trim();
    if (first) return first;
  }
  return 'Другое';
}

function sourceRank(source) {
  const rank = SOURCE_PRIORITY[source];
  return Number.isInteger(rank) ? rank : 6;
}

function providerFrom(server, source) {
  if (SHORT_BY_SOURCE[source]) return source;
  const key = typeof server.key === 'string' ? server.key : '';
  return key.split(':').find(part => SHORT_BY_SOURCE[part]) || source;
}

function shortName(server, source) {
  if (typeof server.short === 'string' && server.short.trim()) return server.short.trim();
  const parts = typeof server.label === 'string'
    ? server.label.split('·').map(part => part.trim())
    : [];
  if (SHORT_CODES.has(parts[1])) return parts[1];
  const provider = providerFrom(server, source);
  return SHORT_BY_SOURCE[provider] || (source ? source.slice(0, 2).toUpperCase() : '??');
}

function endpointKey(server) {
  const host = typeof server.host === 'string' ? server.host.trim().toLowerCase() : '';
  const port = Number(server.port);
  return host && Number.isInteger(port) ? `${host}:${port}` : null;
}

function isAlive(server) {
  return Number.isFinite(server.pingMs);
}

export function buildPlaces(servers) {
  const groups = new Map();
  for (const server of Array.isArray(servers) ? servers : []) {
    if (!server || typeof server !== 'object') continue;
    const place = placeName(server);
    const source = typeof server.source === 'string' && server.source ? server.source : 'unified';
    const short = shortName(server, source);
    const key = `${place}|${short}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: key,
        name: `${place} · ${short}`,
        place,
        short,
        sources: [],
        servers: [],
        byEndpoint: new Map(),
      };
      groups.set(key, group);
    }
    if (!group.sources.includes(source)) group.sources.push(source);

    const endpoint = endpointKey(server);
    if (!endpoint) {
      group.servers.push(server);
      continue;
    }
    const current = group.byEndpoint.get(endpoint);
    if (!current) {
      group.servers.push(server);
      group.byEndpoint.set(endpoint, server);
    } else if (sourceRank(source) < sourceRank(current.source)) {
      group.servers[group.servers.indexOf(current)] = server;
      group.byEndpoint.set(endpoint, server);
    }
  }

  const places = [];
  for (const group of groups.values()) {
    const alive = group.servers.filter(isAlive).sort((a, b) => a.pingMs - b.pingMs);
    const best = alive.length > 0 ? alive[0] : null;
    places.push({
      id: group.id,
      name: group.name,
      place: group.place,
      short: group.short,
      sources: group.sources,
      servers: group.servers,
      best,
      pingMs: best ? best.pingMs : null,
      aliveCount: alive.length,
      total: group.servers.length,
    });
  }

  places.sort((a, b) => {
    if (a.best && b.best) return a.pingMs - b.pingMs;
    if (a.best) return -1;
    if (b.best) return 1;
    return a.name.localeCompare(b.name, 'ru');
  });
  return places;
}

export function pickAuto(places) {
  return (Array.isArray(places) ? places : []).find(place => place && place.best) || null;
}
