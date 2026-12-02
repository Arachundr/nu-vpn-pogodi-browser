// Service worker entry point. Small on purpose: all logic lives in core/.

import { HEALTH_ALARM, PING_ALARM } from './core/constants.js';
import { registerAuthListener } from './core/proxy.js';
import { getState, resetAll, migrateKeys } from './core/storage.js';
import { getServerPool } from './core/server-source.js';
import { refreshFreeServers } from './core/free-servers.js';
import {
  connect,
  disconnect,
  toggle,
  setSplit,
  setSelection,
  updateSettings,
  refreshServers,
  importServers,
  healthTick,
  healthCheckNow,
  reconcile,
  diagnostics,
  humanizeError,
  listServers,
  setChasePreset,
  readUnlocked,
  pingServers,
  autoPing,
  applySplitNow,
  siteHealth,
  routeForUrl,
  ensureAuthEndpoint,
  enforceRoute,
} from './core/engine.js';

registerAuthListener();

// One-time key migration, before anything reads storage.
migrateKeys().catch(() => {});

chrome.runtime.onInstalled.addListener(() => {
  reconcile().catch(() => {});
  refreshServers().catch(() => {});
  refreshFreeServers().catch(() => {});
  getState()
    .then(state => autoPingAlarm(state))
    .catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  reconcile().catch(() => {});
  refreshFreeServers().catch(() => {});
  getState()
    .then(state => autoPingAlarm(state))
    .catch(() => {});
});

// Arms the background ping sweep from the stored cadence.
function autoPingAlarm(state) {
  const minutes = state && state.auto ? state.auto.pingIntervalMin : 5;
  try {
    chrome.alarms.create(PING_ALARM, {
      periodInMinutes: Math.min(10, Math.max(5, Number(minutes) || 5)),
    });
  } catch {
    // ignore
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (!alarm) return;
  if (alarm.name === HEALTH_ALARM) healthTick().catch(() => {});
  else if (alarm.name === PING_ALARM) autoPing().catch(() => {});
});

// Someone else (or the user) may replace the proxy. Debounce, then let the
// engine re-apply our config; enforceRoute ignores our own writes.
let enforceTimer = null;
chrome.proxy.settings.onChange.addListener(() => {
  if (enforceTimer) clearTimeout(enforceTimer);
  enforceTimer = setTimeout(() => {
    enforceTimer = null;
    enforceRoute().catch(() => {});
  }, 800);
});

function safeState(state) {
  if (!state) return null;
  return state;
}

async function handleMessage(message) {
  const action = message && message.type;
  switch (action) {
    case 'getState': {
      // The worker may have just woken: restore Basic-auth for the live server.
      await ensureAuthEndpoint();
      const state = await readUnlocked(() => getState());
      const pool = await readUnlocked(() => getServerPool());
      return { ok: true, state: { ...state, poolSize: pool.length } };
    }
    case 'toggle':
      return toggle();
    case 'connect':
      return connect({ reason: 'manual', serverId: message.serverId || null });
    case 'disconnect':
      return disconnect();
    case 'setSplit':
      return setSplit(message.split || {});
    case 'applySplitNow':
      return applySplitNow();
    case 'siteHealth':
      return { ok: true, health: await siteHealth(message.url || '') };
    case 'routeForUrl': {
      const state = await readUnlocked(() => getState());
      return { ok: true, route: routeForUrl(message.url || '', state.split) };
    }
    case 'setSelection':
      return setSelection(message.serverId || 'auto');
    case 'setChasePreset':
      return setChasePreset(message.preset);
    case 'updateSettings':
      return updateSettings(message.patch || {});
    case 'refreshServers':
      return refreshServers();
    case 'importServers':
      return importServers(message.text || '');
    case 'healthNow':
      return healthCheckNow();
    case 'diagnostics':
      return { ok: true, diagnostics: await diagnostics() };
    case 'listServers':
      return listServers();
    case 'pingServers':
      return pingServers({ ids: message.ids || null });
    case 'reset':
      await resetAll();
      await reconcile();
      return { ok: true, state: await getState() };
    case 'errorText':
      return { ok: true, text: humanizeError(message.code) };
    default:
      return { ok: false, error: 'unknown_action' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'unauthorized' });
    return false;
  }
  handleMessage(message)
    .then(result => sendResponse(result))
    .catch(error => sendResponse({ ok: false, error: error.message || 'internal_error' }));
  return true;
});

function updateBadge(state) {
  try {
    const on = Boolean(state && state.enabled && state.status === 'on');
    const busy = Boolean(state && (state.status === 'connecting' || state.status === 'disconnecting'));
    const failed = Boolean(state && state.status === 'error');
    chrome.action.setBadgeText({ text: busy ? '…' : on ? 'ON' : failed ? '!' : '' });
    chrome.action.setBadgeBackgroundColor({ color: on ? '#1f8f5f' : failed ? '#d64541' : '#8a7f86' });
    chrome.action.setTitle({
      title: on
        ? `Заяц включён: ${state.current && state.current.label ? state.current.label : ''}`.trim()
        : failed
          ? 'Заяц не смог подключиться'
          : 'Заяц выключен',
    });
  } catch {
    // Badge is cosmetic.
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.state && changes.state.newValue) {
    updateBadge(safeState(changes.state.newValue));
  }
});

getState().then(updateBadge).catch(() => {});
