// Built-in fallback for the unified catalog: the last nodes that were verified
// alive end-to-end. Used only when the catalog cannot be fetched and no cache
// exists, so a fresh install still has somewhere to connect.

export const UNIFIED_SEED = Object.freeze([
  { source: 'dp', id: 'auto', host: '45.130.130.220', port: 8000, scheme: 'http', needs_auth: true, ping: 610 },
  { source: 'bunny', id: 'frankfurt_backup_23', host: '79.137.207.123', port: 6443, scheme: 'http', needs_auth: true, ping: 619 },
  { source: 'bunny', id: 'frankfurt_backup_9', host: '109.172.94.234', port: 6443, scheme: 'http', needs_auth: true, ping: 849 },
  { source: 'censor', id: 'ct-relay-ru-09', host: '82.147.75.124', port: 45678, scheme: 'https', needs_auth: false, ping: 949 },
  { source: 'censor', id: 'ct-relay-ru-13', host: '82.147.75.106', port: 45678, scheme: 'https', needs_auth: false, ping: 950 },
  { source: 'censor', id: 'ct-relay-ru-14', host: '82.147.75.254', port: 45678, scheme: 'https', needs_auth: false, ping: 1003 },
  { source: 'censor', id: 'ct-relay-ru-12', host: '82.147.75.95', port: 45678, scheme: 'https', needs_auth: false, ping: 1044 },
  { source: 'bunny', id: 'frankfurt_backup_21', host: '79.137.207.219', port: 6443, scheme: 'http', needs_auth: true, ping: 1751 },
  { source: 'bunny', id: 'frankfurt_backup_18', host: '79.137.207.196', port: 6443, scheme: 'http', needs_auth: true, ping: 3427 },
  { source: 'bunny', id: 'frankfurt_backup_10', host: '138.124.50.2', port: 6443, scheme: 'http', needs_auth: true, ping: 4459 },
  { source: 'bunny', id: 'netherlands_backup_9', host: '176.124.203.31', port: 6443, scheme: 'http', needs_auth: true, ping: 6645 },
]);
