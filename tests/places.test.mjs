// Places: grouping by place+short, endpoint de-duplication, ping order, auto pick.
import { buildPlaces, pickAuto } from '../src/core/places.js';
import { parseUnifiedCatalog } from '../src/core/unified.js';

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}
function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}
function find(places, name) {
  const place = places.find(item => item.name === name);
  ok(place, `${name} group`);
  return place;
}

function main() {
  const places = buildPlaces([
    { id: 'b1', host: 'b1', port: 6443, source: 'bunny', label: 'Франкфурт · b1', pingMs: 800 },
    { id: 'u1', host: 'u1', port: 6444, source: 'unified', key: 'bunny:b1', label: 'Франкфурт · b1 · bunny:b1', pingMs: 300 },
    { id: 'c1', host: 'c1', port: 45678, source: 'censor', label: 'Россия · ct-1', pingMs: 120 },
    { id: 'r1', host: 'r1', port: 443, source: 'rusvpn', label: 'Франкфурт · Германия · r1' },
    { id: 'o1', host: 'o1', port: 80, source: 'browsec', label: '' },
  ]);

  eq(places.length, 4, 'one group per place+short, regardless of source');
  const de = find(places, 'Франкфурт · BN');
  eq(de.id, 'Франкфурт|BN');
  eq(de.place, 'Франкфурт');
  eq(de.short, 'BN');
  eq(de.servers.map(server => server.id), ['b1', 'u1'], 'catalog and provider share one place');
  eq(de.sources, ['bunny', 'unified'], 'sources of the group are recorded');
  eq(de.best.id, 'u1', 'fastest live node represents the whole group');
  eq(de.pingMs, 300);
  eq(de.aliveCount, 2);
  eq(de.total, 2);

  const ct = find(places, 'Россия · CT');
  eq(ct.sources, ['censor']);
  eq(ct.aliveCount, 1);

  const rv = find(places, 'Франкфурт · RV');
  eq(rv.best, null);
  eq(rv.sources, ['rusvpn']);

  const other = find(places, 'Другое · BR');
  eq(other.best, null);
  eq(other.pingMs, null);
  eq(other.aliveCount, 0);
  eq(other.total, 1);

  const labelled = buildPlaces([{
    id: 'l1', source: 'unified', label: 'Франкфурт · BN · frankfurt_backup_21', pingMs: 10,
  }])[0];
  eq(labelled.name, 'Франкфурт · BN', 'short code is read from the second label segment');
  const explicit = buildPlaces([{
    id: 'e', source: 'bunny', place: 'Франкфурт', short: 'ZZ', label: 'Игнорируем · e', pingMs: 50,
  }])[0];
  eq(explicit.name, 'Франкфурт · ZZ', 'server.short wins over label and source');

  const dupInput = [
    { id: 'ct-u', host: '82.147.75.106', port: 45678, source: 'unified', key: 'censor:ct-relay-ru-13', label: 'CT · ct-relay-ru-13 · censor:ct-relay-ru-13', pingMs: 80 },
    { id: 'ct-br', host: '82.147.75.106', port: 45678, source: 'browsec', short: 'CT', label: 'CT · ct-relay-ru-13', pingMs: 100 },
    { id: 'ct-c', host: '82.147.75.106', port: 45678, source: 'censor', label: 'CT · ct-relay-ru-13', pingMs: 900 },
    { id: 'bn-u', host: '79.137.207.196', port: 6443, source: 'unified', key: 'bunny:frankfurt_backup_21', label: 'Франкфурт · frankfurt_backup_21 · bunny:frankfurt_backup_21', pingMs: 782 },
    { id: 'bn-b', host: '79.137.207.196', port: 6443, source: 'bunny', key: 'frankfurt_backup_21', label: 'Франкфурт · frankfurt_backup_21', pingMs: 1908 },
  ];
  const duplicates = buildPlaces(dupInput);
  eq(duplicates.length, 2, 'duplicate endpoints do not create extra places');
  const ctDup = find(duplicates, 'CT · CT');
  eq(ctDup.servers.map(server => server.id), ['ct-c'], 'provider node wins over browsec and unified');
  eq(ctDup.sources, ['unified', 'browsec', 'censor']);
  eq(ctDup.best.id, 'ct-c');
  eq(ctDup.pingMs, 900);
  eq(ctDup.aliveCount, 1);
  eq(ctDup.total, 1);

  const bnDup = find(duplicates, 'Франкфурт · BN');
  eq(bnDup.servers.map(server => server.id), ['bn-b'], 'bunny outranks unified regardless of ping');
  eq(bnDup.sources, ['unified', 'bunny']);
  eq(bnDup.pingMs, 1908);
  eq(bnDup.total, 1);

  const reversed = buildPlaces([...dupInput].reverse());
  eq(reversed.map(place => place.servers.map(server => server.id)), [['ct-c'], ['bn-b']],
    'priority is independent of input order');

  const mixed = buildPlaces([
    { id: 'x', source: 'bunny', label: 'Медленно · x', pingMs: 900 },
    { id: 'y', source: 'bunny', label: 'Быстро · y', pingMs: 100 },
    { id: 'z', source: 'censor', label: 'Средне · z', pingMs: 500 },
    { id: 'dead', source: 'bunny', label: 'Мёртво · dead' },
  ]);
  eq(mixed.map(place => place.name), ['Быстро · BN', 'Средне · CT', 'Медленно · BN', 'Мёртво · BN'],
    'live places sorted by ping, dead ones last');
  eq(pickAuto(mixed).name, 'Быстро · BN', 'auto is the first live place');
  eq(pickAuto(buildPlaces([{ id: 'dead', source: 'bunny', label: '· x' }])), null,
    'no live place means no auto pick');

  const raw = [
    { id: '13b', source: 'browsec', host: '82.147.75.106', port: 45678, ping_ms: 100, status: 'ok' },
    { id: '13u', source: 'unified', host: '82.147.75.106', port: 45678, ping_ms: 80, status: 'ok' },
    { id: '13c', source: 'censor', host: '82.147.75.106', port: 45678, ping_ms: 900, status: 'ok', label: 'CT · ct-relay-ru-13' },
    { id: 'bn', source: 'unified', host: '79.137.207.196', port: 6443, ping_ms: 300, status: 'ok' },
    { id: 'bn2', source: 'bunny', host: '79.137.207.196', port: 6443, ping_ms: 800, status: 'ok', label: 'Франкфурт · bunny', place: 'Франкфурт', short: 'BN' },
  ];
  const servers = parseUnifiedCatalog({ servers: raw });
  eq(servers.filter(server => server.id === '82.147.75.106:45678').length, 1, 'one row per host:port');
  eq(servers.find(server => server.id === '82.147.75.106:45678').source, 'censor', 'censor outranks unified and browsec');
  eq(servers.find(server => server.id === '79.137.207.196:6443').source, 'bunny', 'bunny outranks unified regardless of ping');
  eq(servers.map(server => server.pingMs), [800, 900], 'ordered by ping after de-duplication');

  console.log('All places scenarios passed.');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
