// A small built-in pool, so the extension works the moment it is installed —
// before any remote list is fetched and even when the network blocks the
// sources. Every entry was measured for real from this machine: the country is
// the actual geolocation of the exit IP (not a guess), and the note lists the
// sites that answered through it. The remote list (servers.json) is merged on
// top of this.

export const SEED_SERVERS = Object.freeze([
  { host: '65.108.159.129', port: 8080, country: 'Финляндия', pingMs: 634, note: 'ChatGPT, OpenRouter' },
  { host: '4.144.146.21', port: 80, country: 'Сингапур', pingMs: 949, note: 'ChatGPT, OpenRouter' },
  { host: '47.243.92.199', port: 3128, country: 'Гонконг', pingMs: 1074, note: 'ChatGPT, OpenRouter' },
  { host: '42.96.12.16', port: 55555, country: 'Вьетнам', pingMs: 1349, note: 'ChatGPT, OpenRouter' },
  { host: '42.96.15.210', port: 60001, country: 'Вьетнам', pingMs: 1364, note: 'ChatGPT, OpenRouter' },
  { host: '20.98.234.24', port: 8080, country: 'США', pingMs: 1436, note: 'ChatGPT, OpenRouter' },
  { host: '216.125.18.67', port: 3128, country: 'США', pingMs: 1794, note: 'ChatGPT, OpenRouter' },
  { host: '45.155.226.177', port: 3128, country: 'Испания', pingMs: 2712, note: 'ChatGPT, OpenRouter' },
  { host: '50.238.106.26', port: 3128, country: 'США', pingMs: 4974, note: 'ChatGPT, OpenRouter' },
  { host: '201.28.86.18', port: 61804, country: 'Бразилия', pingMs: 6333, note: 'ChatGPT, OpenRouter' },
  { host: '13.233.81.236', port: 8088, pingMs: 931, note: 'ChatGPT, OpenRouter' },
  { host: '47.89.184.18', port: 3128, pingMs: 1175, note: 'ChatGPT, OpenRouter' },
  { host: '145.220.227.2', port: 3128, pingMs: 1330, note: 'ChatGPT, OpenRouter' },
  { host: '8.213.151.128', port: 3128, pingMs: 1468, note: 'ChatGPT, OpenRouter' },
  { host: '209.18.49.62', port: 8080, pingMs: 1522, note: 'ChatGPT, OpenRouter' },
]);

/** Seeds in the shape the rest of the engine expects. */
export function seedServerList() {
  return SEED_SERVERS.map(item => ({
    id: `${item.host}:${item.port}`,
    host: item.host,
    port: item.port,
    scheme: 'http',
    country: item.country || '',
    label: item.country ? `${item.country} · ${item.host}:${item.port}` : `${item.host}:${item.port}`,
    note: item.note || '',
    ...(Number.isFinite(item.pingMs) ? { pingMs: item.pingMs } : {}),
    seed: true,
  }));
}