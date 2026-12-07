// Tests the AnonVPN client: signature bytes, envelope decryption, the
// anti-scraping IP filter, and credential attachment. No real network: fetch is
// stubbed and chrome.storage.local comes from the in-memory mock.
import { installMock } from './mock-chrome.mjs';
import { attachAnonVpnCreds, signRequest, decryptEnvelope, isPublicIPv4 } from '../src/core/anonvpn.js';

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}
function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 400,
    status,
    async json() { return body; },
  };
}

// A real reply captured from the live endpoint, kept as a fixed vector.
const LIVE_UID = 'u_mxdo4ugp_9r5hrd2n';
const LIVE_ENV = {
  v: 1,
  ts: 1796672024,
  iv: 'c9970eb488af5ad4926e2f431d82d4e6',
  ct: '9c8cf9bf59b0c89a28f5b26fbedc5ea30eccadb60d307ae8735aeaf2ecb728d3f599e281ef41f6449ecea8e70a9a0446560f3c9cc338e582a29d089eba1f574b624a00b0e1f1a932c132011c69ce37af63d79b3051199704770f89a36d25182dd918c6b6dd7ef6cbc23b5ec7c1948e2f424f2b993f17dc65e8f6fb72aa2d5a7db4c7d527c7c55291622cfee8d35948f8ffdca06a062d24977df11c04230cb7c60e76db7eaf54795e60e95e50e6e5efbe2ca239eef52d38d65c67dc98b11c2d63',
  mac: '47a8bd704a818dd4f7e660bd20abad5e08ff8f7ffdb02e230936a22d3caf2424',
};

async function main() {
  // Signature vectors: both keys (the second validates the reconstructed sk2).
  const signed = await signRequest('u_fixed_0001', 1796671409, '00112233445566778899aabbccddeeff');
  eq(signed.sig, 'f0cc05e5bb80a5e3a631f5db8d5cdf34fea68342cbc8239e4b8d5830bd0a331d', 'hmac sig');
  eq(signed.sig2, '533f14aff4c0645d7c6f1c1f6d98d6c2d267ec26bfb165fad10d9f3772173d7d', 'sk2 sig');

  // The captured envelope must decrypt (MAC verified) to the expected creds.
  const payload = await decryptEnvelope(LIVE_UID, LIVE_ENV);
  ok(payload && payload.creds, 'payload has creds');
  const liveCred = payload.creds['92.243.74.143:29494'];
  ok(liveCred && typeof liveCred.username === 'string' && liveCred.username.length > 0,
    'live cred has a username');

  // Anti-scraping filter: reserved/private/loopback are rejected.
  for (const bad of ['192.0.2.5', '198.51.100.9', '203.0.113.7', '10.1.1.1', '127.0.0.1', '0.0.0.0', 'не ip']) {
    eq(isPublicIPv4(bad), false, `${bad} is not public`);
  }
  eq(isPublicIPv4('185.103.103.6'), true, 'a real public address passes');

  // Attach: creds are attached, nodes without creds are dropped, others pass.
  installMock();
  await new Promise(resolve => chrome.storage.local.set({ anonvpnUid: LIVE_UID }, resolve));
  let calls = 0;
  globalThis.fetch = async url => {
    if (String(url).includes('node_cred.php')) {
      calls++;
      return response(200, LIVE_ENV);
    }
    throw new Error(`unexpected url ${url}`);
  };

  const servers = [
    { id: '92.243.74.143:29494', host: '92.243.74.143', port: 29494, source: 'anonvpn', needsAuth: true, key: '92.243.74.143:29494' },
    { id: '1.2.3.4:9999', host: '1.2.3.4', port: 9999, source: 'anonvpn', needsAuth: true, key: '1.2.3.4:9999' },
    { id: 'dp:1.1.1.1:80', host: '1.1.1.1', port: 80, source: 'dp' },
  ];
  const out = await attachAnonVpnCreds(servers);
  ok(calls >= 1, 'credential request hit the network');
  const authed = out.find(server => server.key === '92.243.74.143:29494');
  ok(authed && authed.username && authed.password !== undefined, 'matching node got credentials');
  ok(!out.some(server => server.key === '1.2.3.4:9999'), 'node without credentials is dropped');
  ok(out.some(server => server.source === 'dp' && !server.username), 'other sources pass untouched');
  eq(out.length, 2, 'only the credentialed node and the dp node remain');

  // No anonvpn nodes: zero network requests and the list is returned as-is.
  installMock();
  let called = 0;
  globalThis.fetch = async () => { called++; throw new Error('should not fetch'); };
  const plain = [{ id: 'dp:1.1.1.1:80', host: '1.1.1.1', port: 80, source: 'dp' }];
  eq(await attachAnonVpnCreds(plain), plain, 'list without anonvpn nodes is unchanged');
  eq(called, 0, 'no network when there are no anonvpn nodes');

  console.log('All AnonVPN scenarios passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
