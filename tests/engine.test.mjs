// End-to-end logic tests for the connection engine, using the in-memory
// chrome stub from mock-chrome.mjs. Run: node tests/engine.test.mjs

import { installMock } from './mock-chrome.mjs';
import { HEALTH_ALARM, PING_ALARM } from '../src/core/constants.js';
import * as engine from '../src/core/engine.js';
import { registerAuthListener } from '../src/core/proxy.js';
import { setState, getState } from '../src/core/storage.js';

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} expected ${b}, got ${a}`);
}

function ok(value, label = '') {
  if (!value) throw new Error(`${label} expected truthy, got ${JSON.stringify(value)}`);
}

const SERVERS = '10.0.0.1:8080\n10.9.0.2:8080\n11.0.0.3:8080\n12.0.0.4:8080';

// --- tests -----------------------------------------------------------------

async function main() {
  const mock = installMock();
  registerAuthListener();

  await engine.importServers(SERVERS);
  let result = await engine.connect();
  ok(result.ok, 'connect ok');
  eq(result.state.status, 'on');
  eq(mock.proxyValue().mode, 'fixed_servers');
  eq(mock.webrtc(), 'disable_non_proxied_udp');
  ok(mock.alarms.has(HEALTH_ALARM), 'health alarm armed');
  ok(result.state.current.serverId, 'server recorded');

  result = await engine.disconnect();
  ok(result.ok, 'disconnect ok');
  eq(mock.proxyValue(), { mode: 'direct' });
  eq(mock.webrtc(), 'default');
  eq(result.state.status, 'off');
  eq(result.state.enabled, false);
  ok(!mock.alarms.has(HEALTH_ALARM), 'health alarm cleared');
  eq(result.state.current.serverId, null);

  // --- IP unchanged -> refuse to pretend we are protected -------------------
  {
    const m = installMock({ proxiedIp: '198.51.100.7' });
    await engine.importServers(SERVERS);
    const r = await engine.connect();
    ok(!r.ok, 'connect must fail when the IP did not change');
    eq(r.error, 'proxy_ip_unchanged');
    eq(m.proxyValue(), { mode: 'direct' });
    eq(m.webrtc(), 'default');
    eq(r.message, 'Прокси не изменил внешний IP — соединение не защищено.');
  }

  // --- all servers unreachable ---------------------------------------------
  {
    const m = installMock({ reachable: false });
    await engine.importServers(SERVERS);
    const r = await engine.connect();
    ok(!r.ok, 'connect must fail');
    eq(m.proxyValue(), { mode: 'direct' }, 'proxy left direct');
    eq(r.state.status, 'error');
    eq(r.state.enabled, false);
  }

  // --- proxy controlled by another extension -------------------------------
  {
    const m = installMock({ proxyControl: 'controlled_by_other_extensions' });
    await engine.importServers(SERVERS);
    const r = await engine.connect();
    ok(!r.ok, 'connect must fail');
    eq(r.error, 'proxy_control_blocked');
    eq(r.state.status, 'error');
    eq(m.proxyValue(), { mode: 'direct' });
  }

  // --- split "only" builds a PAC -------------------------------------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    let sr = await engine.setSplit({ mode: 'only', only: [] });
    ok(!sr.ok, 'empty only list rejected');
    eq(sr.error, 'split_tunneling_empty');

    sr = await engine.setSplit({ mode: 'only', only: ['youtube.com'] });
    ok(sr.ok, 'split saved');
    const r = await engine.connect();
    ok(r.ok, 'connect with pac');
    eq(m.proxyValue().mode, 'pac_script');
    ok(m.proxyValue().pacScript.data.includes('youtube.com'), 'pac contains domain');
    await engine.disconnect();
  }

  // --- bad split domain rejected, state unchanged --------------------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    const sr = await engine.setSplit({ mode: 'exclude', exclude: ['bad host'] });
    ok(!sr.ok, 'bad domain rejected');
    eq(sr.error, 'split_domain_invalid');
    eq(m.proxyValue(), null, 'nothing applied');
  }

  // --- auto-switch, then the switch budget stops the hopping ---------------
  {
    const m = installMock({ latencyMs: 200 });
    await engine.importServers(SERVERS);
    const settings = await engine.updateSettings({
      auto: { enabled: true, pingThresholdMs: 100, slowStrikes: 2, maxSwitches: 1, switchWindowMs: 600000 },
    });
    ok(settings.ok, 'settings saved');
    eq(settings.state.auto.slowStrikes, 2);

    const connected = await engine.connect();
    ok(connected.ok, 'connected');
    const first = connected.state.current.serverId;

    let tick = await engine.healthTick();
    ok(tick.ok, 'first slow strike does not switch');
    eq(tick.state.current.serverId, first);

    tick = await engine.healthTick();
    ok(tick.ok, 'second slow strike switches');
    ok(tick.state.current.serverId && tick.state.current.serverId !== first, 'server changed');
    const second = tick.state.current.serverId;

    await engine.healthTick();
    tick = await engine.healthTick();
    ok(!tick.ok, 'third switch blocked');
    eq(tick.error, 'switch_limit');
    eq(tick.state.current.serverId, second, 'still on the same server');
    ok(tick.state.lastError.includes('бесконечно'), 'user-facing explanation');
    eq(m.writes.filter(w => w.value.mode === 'fixed_servers').length, 2, 'exactly two proxy applies');
  }

  // --- WebRTC compatibility mode while connected ---------------------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    await engine.connect();
    const r = await engine.updateSettings({ webrtc: { strict: false } });
    ok(r.ok, 'settings ok');
    eq(m.webrtc(), 'default_public_interface_only');
    await engine.disconnect();
    eq(m.webrtc(), 'default');
  }

  // --- split changes apply to a live connection ----------------------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    const r = await engine.connect();
    ok(r.ok, 'connected');
    const split = await engine.setSplit({ mode: 'exclude', exclude: ['bank.ru'] });
    ok(split.ok, 'split applied');
    ok(m.proxyValue().rules.bypassList.includes('bank.ru'), 'bypass list updated live');
    eq(m.proxyValue().mode, 'fixed_servers');
  }

  // --- OFF behaviour: restore previous proxy -------------------------------
  {
    const m = installMock();
    m.setExternalProxy({ mode: 'system' });
    await engine.importServers(SERVERS);
    await engine.updateSettings({ offBehavior: 'restore' });
    const connected = await engine.connect();
    ok(connected.ok, 'connected over existing system proxy');
    const off = await engine.disconnect();
    ok(off.ok, 'disconnect ok');
    eq(m.proxyValue(), { mode: 'system' }, 'previous proxy restored');
    eq(m.webrtc(), 'default', 'webrtc reverted');
  }

  // --- proxy credentials are handed to Chrome -----------------------------
  {
    const m = installMock();
    registerAuthListener();
    await engine.importServers('user:secret@9.9.9.9:8080');
    await engine.setSelection('9.9.9.9:8080'); // force this proxy, seeds have a baseline ping
    const r = await engine.connect();
    ok(r.ok, 'connected with auth proxy');
    const good = await m.authenticate({ isProxy: true, challenger: { host: '9.9.9.9', port: 8080 } });
    eq(good, { authCredentials: { username: 'user', password: 'secret' } });
    const wrong = await m.authenticate({ isProxy: true, challenger: { host: '7.7.7.7', port: 8080 } });
    eq(wrong, {});
    const notProxy = await m.authenticate({ isProxy: false });
    eq(notProxy, {});
    await engine.disconnect();
  }

  // --- manual selection ----------------------------------------------------
  {
    installMock();
    await engine.importServers(SERVERS);
    const bad = await engine.setSelection('6.6.6.6:80');
    ok(!bad.ok, 'unknown server rejected');
    eq(bad.error, 'server_not_found');

    const good = await engine.setSelection('11.0.0.3:8080');
    ok(good.ok, 'selection saved');
    eq(good.state.selection, { mode: 'manual', serverId: '11.0.0.3:8080' });

    const r = await engine.connect();
    ok(r.ok, 'connected to manual server');
    eq(r.state.current.serverId, '11.0.0.3:8080');
    await engine.disconnect();
  }

  // --- own server list can be cleared with an empty import -----------------
  {
    installMock();
    await engine.importServers(SERVERS);
    const r = await engine.importServers('');
    ok(r.ok, 'empty import accepted');
    eq(r.count, 0);
    eq(r.state.manualServers, []);
  }

  // --- diagnostics never throws -------------------------------------------
  {
    installMock();
    await engine.importServers(SERVERS);
    const d = await engine.diagnostics();
    ok(d && d.proxy, 'diagnostics shape');
    // 4 imported + 17 built-in seeds, the pool is never empty.
    eq(d.poolSize, 19);
    ok(Array.isArray(d.runtime.switchHistory));
  }

  // --- reads must not queue behind a slow write ---------------------------
  {
    installMock({ latencyMs: 3000 });
    await engine.importServers(SERVERS);
    const connecting = engine.connect();          // slow: several servers
    await new Promise(r => setTimeout(r, 50));
    const t0 = Date.now();
    const listed = await engine.listServers();
    const elapsed = Date.now() - t0;
    ok(listed.ok && listed.servers.length > 0, 'listServers answers during connect');
    ok(elapsed < 1500, `read must not wait for the queue (took ${elapsed} ms)`);
    await connecting;
    await engine.disconnect();
  }

  // --- the pool is never empty, even with no network at all ---------------
  {
    const m = installMock();
    m.setOffline(true);
    const listed = await engine.listServers();
    ok(listed.ok, 'listServers ok');
    ok(listed.servers.length >= 15, 'built-in servers present offline');
    ok(listed.servers.some(item => item.seed), 'seeds are marked');
  }

  // --- manual control resets the switch budget (no lingering "paused") -----
  {
    const m = installMock({ latencyMs: 200 });
    await engine.importServers(SERVERS);
    await engine.updateSettings({
      auto: { enabled: true, pingThresholdMs: 100, slowStrikes: 2, maxSwitches: 1, switchWindowMs: 600000 },
    });
    await engine.connect();
    await engine.healthTick();        // slow 1
    const switched = await engine.healthTick(); // switch to a second server
    ok(switched.ok, 'switched once');
    await engine.healthTick();        // slow 1 on the second server
    const blocked = await engine.healthTick(); // slow 2 -> budget blocks
    ok(!blocked.ok, 'budget exhausted blocks auto-switch');
    eq(blocked.error, 'switch_limit');
    ok((await engine.diagnostics()).runtime.switchHistory.length >= 1, 'history recorded');

    // User takes the wheel: a manual reconnect must clear the exhausted budget.
    const manual = await engine.connect();
    ok(manual.ok, 'manual reconnect ok');
    eq((await engine.diagnostics()).runtime.switchHistory.length, 0,
      'manual reconnect clears the switch budget');
    await engine.disconnect();
  }

  // --- a healthy tick clears a lingering warning ---------------------------
  {
    installMock({ latencyMs: 200 });
    await engine.importServers(SERVERS);
    await engine.updateSettings({
      auto: { enabled: true, pingThresholdMs: 100, slowStrikes: 2, maxSwitches: 1, switchWindowMs: 600000 },
    });
    await engine.connect();
    await engine.healthTick();
    await engine.healthTick();        // switch
    await engine.healthTick();
    const blocked = await engine.healthTick(); // switch_limit, warning set
    ok(!blocked.ok && blocked.state.lastError, 'warning is set on switch_limit');

    // Relax the threshold so the next probe is healthy; the warning must clear.
    await engine.updateSettings({ auto: { pingThresholdMs: 100000 } });
    const healthy = await engine.healthTick();
    ok(healthy.ok, 'healthy tick ok');
    eq(healthy.state.lastError, null, 'healthy tick clears the warning');
    await engine.disconnect();
  }

  // --- settings validation protects the switch-budget guard ----------------
  {
    installMock();
    await engine.importServers(SERVERS);
    const bad1 = await engine.updateSettings({ auto: { maxSwitches: 0 } });
    ok(!bad1.ok, 'maxSwitches=0 rejected');
    eq(bad1.error, 'settings_invalid');
    const bad2 = await engine.updateSettings({ auto: { switchWindowMs: 0 } });
    ok(!bad2.ok, 'switchWindowMs=0 rejected');
    const bad3 = await engine.updateSettings({ auto: { cooldownMs: 0 } });
    ok(!bad3.ok, 'cooldownMs=0 rejected');
    const good = await engine.updateSettings({ auto: { maxSwitches: 3, switchWindowMs: 5000, cooldownMs: 2000 } });
    ok(good.ok, 'sane values accepted');
  }

  // --- ping cadence is clamped to 5..10 and re-arms the ping alarm --------
  {
    const m = installMock();
    await engine.importServers(SERVERS);

    const tooLow = await engine.updateSettings({ auto: { pingIntervalMin: 2 } });
    ok(!tooLow.ok, 'pingIntervalMin below 5 rejected');
    eq(tooLow.error, 'settings_invalid');

    const tooHigh = await engine.updateSettings({ auto: { pingIntervalMin: 50 } });
    ok(tooHigh.ok, 'pingIntervalMin above 10 accepted');
    eq(tooHigh.state.auto.pingIntervalMin, 10, 'clamped to 10');
    eq(m.alarms.get(PING_ALARM).periodInMinutes, 10, 'ping alarm re-armed at 10');

    const exact = await engine.updateSettings({ auto: { pingIntervalMin: 7 } });
    ok(exact.ok, 'pingIntervalMin in range accepted');
    eq(exact.state.auto.pingIntervalMin, 7);
    eq(m.alarms.get(PING_ALARM).periodInMinutes, 7, 'ping alarm re-armed at 7');
  }

  // --- background message handler wires its helpers correctly --------------
  // This is the live-only failure mode: background.js referenced a helper it
  // never imported, so the popup's getState threw "readUnlocked is not defined".
  // Calling engine functions directly (as the tests above do) never caught it.
  {
    const m = installMock();
    await import('../src/background.js');
    const res = await m.dispatchMessage({ type: 'getState' });
    ok(res.ok, 'getState message ok');
    ok(res.state && typeof res.state.status === 'string', 'state present in reply');
    const listed = await m.dispatchMessage({ type: 'listServers' });
    ok(listed.ok && Array.isArray(listed.servers), 'listServers message ok');
  }

  // --- busy: a second transition while connecting is rejected --------------
  {
    installMock();
    await engine.importServers(SERVERS);
    await setState({ status: 'connecting' });
    const t = await engine.toggle();
    ok(!t.ok && t.error === 'busy', 'toggle rejected while connecting');
    const c = await engine.connect();
    ok(!c.ok && c.error === 'busy', 'connect rejected while connecting');
    const d = await engine.disconnect();
    ok(!d.ok && d.error === 'busy', 'disconnect rejected while connecting');
    // State is untouched by the rejected calls.
    eq((await engine.diagnostics()).state.status, 'connecting');
    await setState({ status: 'off', enabled: false });
  }

  // --- two toggles in a row: exactly one transition, second is busy ----------
  {
    installMock();
    await engine.importServers(SERVERS);
    await setState({ status: 'off', enabled: false });
    const pA = engine.toggle();
    const pB = engine.toggle(); // called synchronously, must not queue
    const [rA, rB] = await Promise.all([pA, pB]);
    ok(rA.ok, 'first toggle connects');
    eq(rA.state.status, 'on', 'exactly one transition to on');
    ok(!rB.ok && rB.error === 'busy', 'second toggle rejected with busy');
    eq((await engine.diagnostics()).state.status, 'on',
      'the second click did not turn the VPN back off');
    const after = await engine.toggle(); // the gate is free again
    ok(after.ok, 'next toggle works after the op finished');
    eq(after.state.status, 'off', 'and it turns the VPN off');
  }

  // --- routeForUrl matches the PAC for all three split modes ----------------
  {
    eq(engine.routeForUrl('https://example.com/', { mode: 'all' }), 'proxy', 'all: public proxy');
    eq(engine.routeForUrl('http://localhost:8080/', { mode: 'all' }), 'direct', 'localhost direct');
    eq(engine.routeForUrl('http://192.168.1.5/', { mode: 'all' }), 'direct', 'private direct');
    eq(engine.routeForUrl('http://10.1.2.3/', { mode: 'all' }), 'direct', '10/8 direct');

    const exclude = { mode: 'exclude', exclude: ['bank.ru'] };
    eq(engine.routeForUrl('https://bank.ru/', exclude), 'direct', 'exclude: listed direct');
    eq(engine.routeForUrl('https://sub.bank.ru/', exclude), 'direct', 'exclude: subdomain direct');
    eq(engine.routeForUrl('https://example.org/', exclude), 'proxy', 'exclude: other proxy');

    const only = { mode: 'only', only: ['youtube.com'] };
    eq(engine.routeForUrl('https://youtube.com/', only), 'proxy', 'only: listed proxy');
    eq(engine.routeForUrl('https://m.youtube.com/', only), 'proxy', 'only: subdomain proxy');
    eq(engine.routeForUrl('https://other.org/', only), 'direct', 'only: other direct');

    eq(engine.routeForUrl('not a url', { mode: 'all' }), 'unknown', 'garbage -> unknown');
  }

  // --- a manual sweep writes fresh results and restores routing ------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    const id = SERVERS.split('\n')[0];
    const r = await engine.pingServers({ ids: [id] });
    ok(r.ok, 'ping ok');
    const rec = r.results[id];
    ok(rec, 'record present');
    ok(rec.ok, 'the server answered');
    eq(rec.suspicious, false, 'a real latency is not suspicious');
    eq(rec.err, null, 'a successful probe records no error');
    ok(Number.isFinite(rec.at), 'timestamp recorded');
    ok(m.proxyValue() === null || m.proxyValue().mode === 'direct', 'routing restored after sweep');
  }

  // --- a failed probe records the network reason in err -------------------
  {
    installMock({ offline: true });
    await engine.importServers(SERVERS);
    const id = SERVERS.split('\n')[0];
    const r = await engine.pingServers({ ids: [id] });
    ok(r.ok, 'ping sweep completes even when the probe fails');
    const rec = r.results[id];
    ok(rec, 'record present');
    eq(rec.ok, false, 'the server did not answer');
    ok(typeof rec.err === 'string' && rec.err.length > 0, 'err holds the network reason');
    ok(rec.err.length <= 120, 'err is capped at 120 chars');
    await engine.disconnect();
  }

  // --- legacy storage keys migrate once, idempotently ----------------------
  {
    installMock();
    const area = chrome.storage.local;
    await new Promise(resolve => area.set({
      bunnyFreeCache: { at: 1, servers: [{ id: 'x:1' }] },
      bunnyInstallId: 'abc12345',
    }, resolve));

    // Fresh module instance so the memoised migration runs against this store.
    const fresh = await import('../src/core/storage.js?migrate-test=1');
    await fresh.migrateKeys();
    const after = await new Promise(resolve => area.get(
      ['freeCache', 'installId', 'bunnyFreeCache', 'bunnyInstallId'], resolve));
    ok(after.freeCache && after.freeCache.servers.length === 1, 'cache migrated to freeCache');
    eq(after.installId, 'abc12345', 'install id migrated');
    ok(!('bunnyFreeCache' in after), 'old cache key removed');
    ok(!('bunnyInstallId' in after), 'old id key removed');

    // Idempotent: a second run changes nothing.
    await fresh.migrateKeys();
    const again = await new Promise(resolve => area.get(['freeCache'], resolve));
    eq(again.freeCache.servers.length, 1, 'second migration is a no-op');
  }

  // --- preemption: a user action cuts the sweep short, results are kept ----
  {
    const m = installMock({ latencyMs: 50 });
    await engine.importServers(SERVERS);
    const ids = SERVERS.split('\n').slice(0, 2);
    const sweep = engine.pingServers({ ids });
    // Wait until the first server is recorded, then preempt while the second runs.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await getState()).ping.done < 1) {
      await new Promise(r => setTimeout(r, 20));
    }
    engine.requestPreempt();
    const r = await sweep;
    ok(!r.ok && r.aborted, 'preempted sweep reports aborted');
    ok(r.results[ids[0]], 'already collected result survives the preempt');
    ok(!r.results[ids[1]], 'the half-done server is not recorded');
    await engine.disconnect();
    eq(m.proxyValue(), { mode: 'direct' }, 'proxy cleaned up after the test');
  }

  // --- toggle during a sweep does not wait for the whole sweep -------------
  {
    const m = installMock();
    await engine.importServers(SERVERS);
    await engine.connect();
    m.setLatency(3000); // a single sweep would take ~9s (3 attempts × 3s)
    const id = SERVERS.split('\n')[0];
    const sweep = engine.pingServers({ ids: [id] });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await getState()).ping.running) {
      await new Promise(r => setTimeout(r, 20));
    }
    const t0 = Date.now();
    const tg = await engine.toggle();
    const elapsed = Date.now() - t0;
    ok(tg.ok, 'toggle succeeds during a sweep');
    ok(elapsed < 1500, `toggle must not wait for the sweep (took ${elapsed} ms)`);
    const sr = await sweep;
    ok(sr.aborted, 'the sweep was aborted by the toggle');
    await engine.disconnect();
  }

  // --- overlapping sweeps are rejected with busy ---------------------------
  {
    installMock();
    await engine.importServers(SERVERS);
    const first = engine.autoPing();          // claims the sweep lock synchronously
    const second = await engine.autoPing();   // must not queue behind it
    ok(!second.ok && second.error === 'busy', 'a second sweep is busy');
    await first;
    await engine.disconnect();
  }

  // --- the cursor advances and covers more than one sweep over several runs -
  {
    installMock();
    const many = [];
    for (let i = 0; i < 30; i += 1) many.push(`10.${i}.0.1:8080`);
    await engine.importServers(many.join('\n'));
    const start = Date.now();
    const seen = new Set();
    const cursors = new Set();
    for (let run = 0; run < 4; run += 1) {
      const r = await engine.pingServers();
      ok(r.ok, 'auto sweep ok');
      const st = await engine.diagnostics();
      cursors.add(st.state.ping.cursor);
      for (const [id, rec] of Object.entries(r.results)) {
        if (rec.at >= start) seen.add(id);
      }
    }
    ok(seen.size > 24, `cursor must cover more than one sweep (${seen.size} servers)`);
    ok(cursors.size > 1, 'the cursor moves between runs');
    await engine.disconnect();
  }

  // --- report --------------------------------------------------------------
  console.log('All engine scenarios passed.');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
