// A small in-memory chrome.* stub, enough to run the real engine in Node.
// This is test scaffolding, not shipped with the extension.

import { createResolver } from './pac-eval.mjs';

export function installMock(options = {}) {
  const areaObject = { __isStorageArea: true };
  const assertArea = self => {
    if (!self || self.__isStorageArea !== true) {
      throw new TypeError('Illegal invocation: Function must be called on an object of type StorageArea');
    }
  };
  const settings = {
    proxyControl: options.proxyControl || 'controllable_by_this_extension',
    reachable: options.reachable !== false,
    proxiedIp: options.proxiedIp || '203.0.113.9',
    directIp: options.directIp || '198.51.100.7',
    latencyMs: Number.isFinite(options.latencyMs) ? options.latencyMs : 12,
    probeFails: false,
    offline: Boolean(options.offline),
  };

  const store = {};
  const listeners = [];
  let proxyValue = null;
  let writtenByUs = false;
  let webrtc = 'default';
  const alarms = new Map();
  const writes = [];
  const authListeners = [];
  const proxyChangeListeners = [];
  const badge = { text: '', color: '', title: '' };

  const runtime = { id: 'mock-extension', lastError: undefined };
  const messageListeners = [];

  function emit(changes) {
    for (const listener of listeners) {
      try { listener(changes, 'local'); } catch { /* ignore */ }
    }
  }

  function readKeys(keys) {
    const out = {};
    const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : keys && typeof keys === 'object' ? Object.keys(keys) : [];
    for (const key of list) {
      if (key in store) out[key] = JSON.parse(JSON.stringify(store[key]));
    }
    return out;
  }

  const chrome = {
    runtime: Object.assign(runtime, {
      getURL: path => `chrome-extension://mock/${path}`,
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
    }),
    storage: {
      local: Object.assign(areaObject, {
        // Regular functions + a `this` check, so a detached call such as
        // `const get = chrome.storage.local.get; get(...)` fails the same way
        // Chrome fails it ("Illegal invocation").
        get(keys, cb) {
          assertArea(this);
          setTimeout(() => cb(readKeys(keys)), 0);
        },
        set(items, cb) {
          assertArea(this);
          const changes = {};
          for (const [key, value] of Object.entries(items)) {
            changes[key] = { oldValue: store[key], newValue: JSON.parse(JSON.stringify(value)) };
            store[key] = JSON.parse(JSON.stringify(value));
          }
          setTimeout(() => {
            if (cb) cb();
            emit(changes);
          }, 0);
        },
        remove(keys, cb) {
          assertArea(this);
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete store[key];
          setTimeout(() => { if (cb) cb(); }, 0);
        },
      }),
      onChanged: {
        addListener(fn) { listeners.push(fn); },
      },
    },
    proxy: {
      settings: {
        get({ incognito }, cb) {
          setTimeout(() => {
            cb({
              value: proxyValue ? JSON.parse(JSON.stringify(proxyValue)) : null,
              levelOfControl: writtenByUs ? 'controlled_by_this_extension' : settings.proxyControl,
            });
          }, 0);
        },
        set({ value, scope }, cb) {
          writes.push({ value: JSON.parse(JSON.stringify(value)), scope });
          if (settings.proxyControl === 'not_controllable') {
            chrome.runtime.lastError = { message: 'not controllable by this extension' };
            setTimeout(() => { cb(); chrome.runtime.lastError = undefined; }, 0);
            return;
          }
          proxyValue = JSON.parse(JSON.stringify(value));
          writtenByUs = true;
          setTimeout(() => {
            if (cb) cb();
            for (const listener of proxyChangeListeners) {
              try { listener(); } catch { /* ignore */ }
            }
          }, 0);
        },
        onChange: {
          addListener(fn) { proxyChangeListeners.push(fn); },
        },
      },
    },
    privacy: {
      network: {
        webRTCIPHandlingPolicy: {
          set({ value }, cb) {
            webrtc = value;
            setTimeout(() => cb(), 0);
          },
        },
      },
    },
    alarms: {
      create(name, info) { alarms.set(name, info); },
      clear(name, cb) { alarms.delete(name); if (cb) setTimeout(cb, 0); },
      onAlarm: { addListener() {} },
    },
    action: {
      setBadgeText({ text }) { badge.text = text; },
      setBadgeBackgroundColor({ color }) { badge.color = color; },
      setTitle({ title }) { badge.title = title; },
    },
    webRequest: {
      onAuthRequired: { addListener(fn) { authListeners.push(fn); } },
    },
  };

  globalThis.chrome = chrome;

  function respond(status, body) {
    return {
      ok: status >= 200 && status < 400,
      status,
      async text() { return body; },
      async json() { return JSON.parse(body); },
    };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error('aborted'));
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  globalThis.fetch = async (url, init = {}) => {
    const text = String(url);
    const signal = init && init.signal;

    if (text.includes('servers.json')) {
      return respond(200, JSON.stringify({ refreshAfterMs: 1000, maxServers: 10, perSubnet: 3, sources: [] }));
    }
    // Free-server session endpoint: answer fast and empty so the engine tests
    // stay quick and the pool size is unchanged (free-servers has its own test).
    if (text.includes('bal.clause.su')) {
      return respond(200, JSON.stringify({ success: false }));
    }

    await sleep(settings.latencyMs, signal);

    if (text.includes('generate_204') || text.includes('favicon.ico')) {
      if (settings.offline || settings.probeFails || !settings.reachable) throw new TypeError('Failed to fetch');
      return respond(204, '');
    }
    if (text.includes('ipify') || text.includes('ifconfig.me') || text.includes('icanhazip')) {
      if (settings.offline) throw new TypeError('Failed to fetch');
      // With a PAC config, actually evaluate it so only-listed hosts count as
      // proxied; everything else follows the generated rules.
      let proxied;
      if (proxyValue && proxyValue.mode === 'pac_script') {
        const route = createResolver(proxyValue.pacScript.data)(text);
        proxied = route.startsWith('PROXY');
      } else {
        proxied = Boolean(proxyValue && proxyValue.mode !== 'direct' && proxyValue.mode !== 'system');
      }
      return respond(200, JSON.stringify({ ip: proxied ? settings.proxiedIp : settings.directIp }));
    }
    if (settings.offline && !text.includes('servers.json')) throw new TypeError('Failed to fetch');
    throw new TypeError(`unexpected url ${text}`);
  };

  return {
    chrome,
    settings,
    writes,
    alarms,
    authListeners,
    badge,
    store,
    proxyValue: () => (proxyValue ? JSON.parse(JSON.stringify(proxyValue)) : null),
    webrtc: () => webrtc,
    setExternalProxy(value) {
      proxyValue = value ? JSON.parse(JSON.stringify(value)) : null;
      writtenByUs = false;
    },
    setReachable(value) { settings.reachable = Boolean(value); },
    setProbeFails(value) { settings.probeFails = Boolean(value); },
    setOffline(value) { settings.offline = Boolean(value); },
    setLatency(ms) { settings.latencyMs = ms; },
    async authenticate(details) {
      const listener = authListeners[0];
      if (!listener) throw new Error('no auth listener registered');
      return await new Promise(resolve => listener(details, resolve));
    },
    // Invoke the real onMessage listener from background.js and resolve with
    // whatever it passes to sendResponse. Catches "helper is not defined" bugs
    // that unit tests calling engine functions directly never hit.
    dispatchMessage(message, sender = { id: 'mock-extension' }) {
      const listener = messageListeners[0];
      if (!listener) throw new Error('no message listener registered');
      return new Promise(resolve => {
        const keep = listener(message, sender, resolve);
        // The listener returns true to keep the channel open; ignore it.
        void keep;
      });
    },
    emitState() {
      emit({ state: { oldValue: null, newValue: store.state } });
    },
  };
}
