// Evaluates a generated PAC script in Node with minimal PAC helpers.
// Test scaffolding only: not shipped with the extension.

export function createResolver(pac) {
  const dnsDomainIs = (host, domain) => {
    const h = String(host || '').toLowerCase();
    const d = String(domain || '').toLowerCase().replace(/^\./, '');
    if (!d) return false;
    return h === d || h.endsWith(`.${d}`);
  };
  const isPlainHostName = host => !String(host || '').includes('.');
  const shExpMatch = (value, pattern) => {
    const escaped = String(pattern || '')
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`).test(String(value || ''));
  };

  // The PAC file declares FindProxyForURL at top level; append a return so the
  // Function body yields the function itself.
  const factory = new Function(
    'dnsDomainIs',
    'isPlainHostName',
    'shExpMatch',
    `${pac}\nreturn FindProxyForURL;`,
  );
  const find = factory(dnsDomainIs, isPlainHostName, shExpMatch);

  return function resolve(url) {
    const host = new URL(url).hostname.toLowerCase();
    return find(url, host);
  };
}

export function resolve(pac, url) {
  return createResolver(pac)(url);
}