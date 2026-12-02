// Popup UI. It never touches chrome.proxy directly: every action goes through
// the service worker, which serializes them. No "Apply"/"Save" buttons: every
// change is persisted and applied automatically.

import { mountHare } from './hare.js';
import { normalizeDomain } from '../src/core/domains.js';

const PING_FRESH_MS = 10 * 60 * 1000;

function send(type, payload = {}) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage({ type, ...payload }, response => {
      void chrome.runtime.lastError;
      resolve(response || { ok: false, error: 'no_response' });
    });
  });
}

const $ = id => document.getElementById(id);

const el = {
  power: $('power'),
  powerLabel: $('powerLabel'),
  error: $('error'),
  siteBanner: $('siteBanner'),
  bannerText: $('bannerText'),
  bannerAdd: $('bannerAdd'),
  bannerOff: $('bannerOff'),

  chipTab: $('chipTab'),
  chipServer: $('chipServer'),
  chipPing: $('chipPing'),

  modeSeg: $('modeSeg'),
  siteList: $('siteList'),
  siteInput: $('siteInput'),
  siteAdd: $('siteAdd'),
  siteCount: $('siteCount'),

  statusLine: $('statusLine'),
  serverList: $('serverList'),
  serversHint: $('serversHint'),

  pingNow: $('pingNow'),
  openOptions: $('openOptions'),
  openOptionsLink: $('openOptionsLink'),
  footerState: $('footerState'),
};

const POWER_TEXT = {
  off: 'Выключено',
  connecting: 'Подключение…',
  disconnecting: 'Отключение…',
  on: 'Включено',
  error: 'Ошибка',
};

// Local UI state, never persisted.
let state = null;
let servers = [];
let pingAt = null;
let pingStale = false;
let poolLoaded = false;
let siteMode = 'all';
let siteInit = false;
let siteDraft = { exclude: null, only: null };
let tabUrl = '';
let tabRoute = 'unknown';
let banner = null;
let lastStatus = null;
let autoPingSent = false;

const pending = { power: false, switch: null, ping: false, apply: false };
let applyAgain = false;
let statusMsg = { text: '', kind: '' };
let statusTimer = null;
let saveTimer = null;
let powerTimer = null;
let stuckPower = false;
let uiError = '';

mountHare();

// Preview hook only: lets a screenshot harness switch the UI state.
window.addEventListener('vpnpreviewrender', () => {
  render();
});

// --- small helpers ---------------------------------------------------------

function setStatus(node, text, kind = '') {
  node.textContent = text || '';
  node.classList.remove('ok', 'err');
  if (kind) node.classList.add(kind);
}

function setChip(node, text, stateKey) {
  node.textContent = text;
  node.dataset.state = stateKey;
}

function formatPing(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  return value >= 1000 ? `${(value / 1000).toFixed(1)} с` : `${Math.round(value)} мс`;
}

function hhmm(timestamp) {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function pluralDomains(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'домен';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'домена';
  return 'доменов';
}

function splitLines(text) {
  return String(text || '')
    .split(/[\n,;]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

function isServiceUrl(url) {
  return !/^https?:\/\//i.test(String(url || ''));
}

function fromState(key) {
  return state && state.split && Array.isArray(state.split[key]) ? state.split[key] : [];
}

function serverLabel(id) {
  const server = servers.find(item => item.id === id);
  if (!server) return id;
  return server.country || server.label || `${server.host}:${server.port}`;
}

function flash(text, kind = '', ms = 1500) {
  statusMsg = { text, kind };
  renderStatus();
  clearTimeout(statusTimer);
  if (ms) {
    statusTimer = setTimeout(() => {
      statusMsg = { text: '', kind: '' };
      renderStatus();
    }, ms);
  }
}

function renderStatus() {
  setStatus(el.statusLine, statusMsg.text, statusMsg.kind);
}

// --- state plumbing --------------------------------------------------------

function setState(next) {
  state = next;
  if (next && (next.status === 'on' || next.status === 'off')) uiError = '';
  render();
  const status = next && next.status;
  if (status === 'on' && lastStatus !== 'on') refreshTab().then(checkBanner);
  lastStatus = status;
}

async function refreshState() {
  const response = await send('getState');
  if (response && response.ok && response.state) {
    if (!siteInit && response.state.split) {
      siteMode = response.state.split.mode || 'all';
      siteInit = true;
    }
    setState(response.state);
  }
}

async function loadPool(force = false) {
  if (poolLoaded && !force) return;
  const response = await send('listServers');
  if (response && response.ok && Array.isArray(response.servers)) {
    servers = response.servers;
    pingAt = Number.isFinite(response.pingAt) ? response.pingAt : null;
    pingStale = Boolean(response.stale);
    poolLoaded = true;
    render();
    maybeAutoPing();
  }
}

// A stale ping silently refreshes itself once per popup opening.
function maybeAutoPing() {
  if (!pingStale || autoPingSent || pending.ping) return;
  if (state && state.ping && state.ping.running) return;
  autoPingSent = true;
  send('pingServers', { ids: null }).then(() => {
    autoPingSent = false;
    refreshState();
    loadPool(true);
  });
}

// --- render ----------------------------------------------------------------

function renderPower() {
  let key = state ? state.status : 'off';
  if (!POWER_TEXT[key]) key = 'off';
  if (pending.power && key === 'off') key = 'connecting';
  if (stuckPower) key = 'error';

  const busy = key === 'connecting' || key === 'disconnecting';
  el.power.dataset.state = key;
  el.powerLabel.textContent = POWER_TEXT[key];
  el.power.disabled = pending.power || busy;
  el.power.setAttribute('aria-pressed', String(key === 'on'));
}

function renderError() {
  const message = uiError || (state && state.lastError) || '';
  el.error.hidden = !message;
  el.error.textContent = message;
  el.error.classList.toggle('warn', Boolean(message) && Boolean(state && state.status === 'on'));
}

function renderChips() {
  let tabText = 'Эта вкладка: служебная';
  let tabState = 'off';
  if (tabUrl && !isServiceUrl(tabUrl) && tabRoute === 'proxy') {
    tabText = 'Эта вкладка: через VPN';
    tabState = 'on';
  } else if (tabUrl && !isServiceUrl(tabUrl) && tabRoute === 'direct') {
    tabText = 'Эта вкладка: напрямую';
  }
  setChip(el.chipTab, tabText, tabState);

  const currentLabel = state && state.current && state.current.label;
  const configured = state && state.selection && state.selection.mode === 'manual' && state.selection.serverId;
  const name = currentLabel || (configured ? serverLabel(configured) : 'Авто');
  setChip(el.chipServer, name || 'Авто', state && state.status === 'on' ? 'on' : 'off');

  if (Number.isFinite(pingAt)) {
    const suffix = pingStale ? ' · устарел' : '';
    setChip(el.chipPing, `Пинг обновлён: ${hhmm(pingAt)}${suffix}`, pingStale ? 'off' : 'on');
  } else {
    setChip(el.chipPing, 'Пинг обновлён: —', 'off');
  }
}

function renderMode() {
  for (const button of el.modeSeg.querySelectorAll('.seg')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === siteMode));
  }
}

function updateCount() {
  const n = splitLines(el.siteList.value).length;
  el.siteCount.textContent = `${n} ${pluralDomains(n)}`;
}

function renderSites() {
  // Never clobber what the user is typing.
  if (document.activeElement !== el.siteList) {
    const draft = siteDraft[siteMode];
    el.siteList.value = draft != null ? draft : fromState(siteMode).join('\n');
  }
  updateCount();
}

function pingInfo(server) {
  const results = state && state.ping && state.ping.results;
  const rec = results ? results[server.id] : null;
  if (rec && Number.isFinite(rec.at) && Date.now() - rec.at <= PING_FRESH_MS) {
    return { ms: rec.ms, ip: rec.ip, ok: rec.ok, suspicious: rec.suspicious, fresh: true };
  }
  return { ms: null, ip: null, ok: false, suspicious: false, fresh: false };
}

function pingBadge(info) {
  if (!info.fresh || !Number.isFinite(info.ms) || info.ms <= 0) return { cls: 'dead', text: '— мс' };
  if (info.suspicious) return { cls: 'dead', text: 'н/д' };
  if (!info.ok) return { cls: 'dead', text: 'н/д' };
  const cls = info.ms < 300 ? 'fast' : info.ms < 1000 ? 'mid' : 'slow';
  return { cls, text: formatPing(info.ms) };
}

function serverRow(server, selected, busy) {
  const switching = pending.switch === server.id;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = `server-row${selected ? ' selected' : ''}`;
  row.dataset.id = server.id;
  row.disabled = busy;
  row.setAttribute('aria-pressed', String(selected));

  const main = document.createElement('span');
  main.className = 'srv-main';

  const name = document.createElement('span');
  name.className = 'srv-name';
  name.textContent = server.country || server.label || server.id;
  if (selected) {
    const tag = document.createElement('span');
    tag.className = 'srv-active';
    tag.textContent = 'активен';
    name.append(tag);
  }

  const addr = document.createElement('span');
  addr.className = 'srv-addr';
  addr.textContent = `${server.host}:${server.port}`;

  main.append(name, addr);

  const info = pingInfo(server);
  if (info.ip) {
    const ip = document.createElement('span');
    ip.className = 'srv-ip';
    ip.textContent = `IP выхода: ${info.ip}`;
    main.append(ip);
  }

  const badge = document.createElement('span');
  if (switching) {
    badge.className = 'ping-badge switch';
    badge.textContent = 'Переключаю…';
  } else {
    const mark = pingBadge(info);
    badge.className = `ping-badge ${mark.cls}`;
    badge.textContent = mark.text;
  }

  row.append(main, badge);
  row.addEventListener('click', () => chooseServer(server.id));
  return row;
}

function renderServers() {
  const selectedId = state && state.current ? state.current.serverId : null;
  const busy = pending.switch !== null || Boolean(state && (state.status === 'connecting' || state.status === 'disconnecting'));

  el.serversHint.textContent = pingStale ? 'данные устарели' : '';
  el.serverList.innerHTML = '';
  if (!servers.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = poolLoaded
      ? 'Список серверов пуст. Обновите его в расширенных настройках.'
      : 'Загружаем список серверов…';
    el.serverList.append(empty);
    return;
  }
  for (const server of servers) {
    el.serverList.append(serverRow(server, server.id === selectedId, busy));
  }
}

function renderFooter() {
  if (!state) {
    el.footerState.textContent = 'Прокси выключен';
    return;
  }
  if (state.status === 'on') {
    const label = String((state.current && state.current.label) || 'сервер').split(' · ')[0];
    const ping = formatPing(state.current && state.current.pingMs);
    el.footerState.textContent = `Подключено: ${label || 'сервер'}${ping ? `, ${ping}` : ''}`;
  } else if (state.status === 'connecting') {
    el.footerState.textContent = 'Подключаюсь…';
  } else if (state.status === 'disconnecting') {
    el.footerState.textContent = 'Отключаюсь…';
  } else if (state.status === 'error') {
    el.footerState.textContent = 'Прокси не применён';
  } else {
    el.footerState.textContent = 'Прокси выключен';
  }
}

function renderBanner() {
  if (!banner) {
    el.siteBanner.hidden = true;
    return;
  }
  el.siteBanner.hidden = false;
  el.bannerText.textContent = banner.text;
  el.bannerAdd.hidden = false;
  el.bannerOff.hidden = banner.kind !== 'direct';
}

function render() {
  renderPower();
  renderError();
  renderChips();
  renderMode();
  renderSites();
  renderStatus();
  renderServers();
  renderFooter();
  renderBanner();
}

// --- tab + site-health banner ---------------------------------------------

async function refreshTab() {
  let url = '';
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    url = tabs && tabs[0] ? tabs[0].url || '' : '';
  } catch {
    url = '';
  }
  tabUrl = url;
  if (!url || isServiceUrl(url)) {
    tabRoute = 'unknown';
    renderChips();
    return;
  }
  const response = await send('routeForUrl', { url });
  tabRoute = response && response.ok ? response.route : 'unknown';
  renderChips();
}

async function checkBanner() {
  banner = null;
  if (!state || !state.enabled || state.status !== 'on' || !tabUrl || isServiceUrl(tabUrl)) {
    renderBanner();
    return;
  }
  if (tabRoute !== 'direct' && tabRoute !== 'proxy') {
    renderBanner();
    return;
  }
  const response = await send('siteHealth', { url: tabUrl });
  const healthy = response && response.ok && response.health && response.health.ok;
  if (healthy) {
    renderBanner();
    return;
  }
  banner = tabRoute === 'direct'
    ? { kind: 'direct', text: 'Сайт не работает через VPN' }
    : { kind: 'proxy', text: 'Сайт не отвечает через VPN' };
  renderBanner();
}

// --- actions ---------------------------------------------------------------

function armPowerTimeout() {
  clearTimeout(powerTimer);
  powerTimer = setTimeout(() => {
    if (!pending.power) return;
    pending.power = false;
    stuckPower = true;
    uiError = 'Сервер не ответил за 10 секунд.';
    render();
  }, 10000);
}

async function toggle() {
  if (pending.power) return;
  if (state && (state.status === 'connecting' || state.status === 'disconnecting')) {
    flash('Идёт переключение, подождите.', '');
    return;
  }
  pending.power = true;
  stuckPower = false;
  uiError = '';
  renderPower();
  armPowerTimeout();
  try {
    const response = await send('toggle');
    if (response && response.state) setState(response.state);
    else await refreshState();
    if (response && response.ok === false && response.message) uiError = response.message;
  } catch {
    uiError = 'Не удалось связаться с фоном.';
  } finally {
    clearTimeout(powerTimer);
    pending.power = false;
    stuckPower = false;
    render();
    if (state && state.enabled) loadPool(true);
  }
}

async function setMode(next) {
  if (next === siteMode) return;
  if (pending.apply) {
    flash('Применяю предыдущее изменение…', '');
    return;
  }
  clearTimeout(saveTimer);
  if (siteMode !== 'all') siteDraft[siteMode] = el.siteList.value;
  siteMode = next;
  siteDraft[next] = null;
  renderMode();
  renderSites();
  await persistSplit();
}

async function persistSplit() {
  if (pending.apply) {
    applyAgain = true;
    return;
  }
  const mode = siteMode;
  applyAgain = false;
  const exclude = mode === 'exclude' ? splitLines(el.siteList.value) : fromState('exclude');
  const only = mode === 'only' ? splitLines(el.siteList.value) : fromState('only');

  if (mode === 'only' && only.length === 0) {
    flash('Добавьте хотя бы один домен для режима «Только список».', 'err', 0);
    return;
  }

  pending.apply = true;
  const response = await send('setSplit', { split: { mode, exclude, only } });
  pending.apply = false;

  if (response && response.state) setState(response.state);

  if (response && response.ok === false) {
    clearTimeout(saveTimer);
    flash(response.message || 'Не удалось применить список.', 'err', 0);
    await refreshState();
    rollbackSites();
    return;
  }

  siteDraft = { exclude: null, only: null };
  flash('Применено', 'ok', 1500);
  render();
  if (applyAgain) {
    applyAgain = false;
    persistSplit();
  }
}

function rollbackSites() {
  siteDraft = { exclude: null, only: null };
  el.siteList.value = fromState(siteMode).join('\n');
  updateCount();
}

function addSite() {
  const raw = el.siteInput.value.trim();
  if (!raw) {
    flash('Введите ссылку или домен.', 'err');
    return;
  }
  if (siteMode === 'all') {
    flash('Сначала выберите режим «Всё, кроме» или «Только список».', 'err');
    return;
  }
  const domain = normalizeDomain(raw);
  if (!domain) {
    flash(`Не удалось распознать: «${raw}». Нужен домен или ссылка вида https://example.com`, 'err');
    return;
  }
  const current = splitLines(el.siteList.value);
  if (current.includes(domain)) {
    flash(`«${domain}» уже в списке.`, '');
    el.siteInput.value = '';
    return;
  }
  current.push(domain);
  el.siteList.value = current.join('\n');
  siteDraft[siteMode] = el.siteList.value;
  el.siteInput.value = '';
  updateCount();
  clearTimeout(saveTimer);
  persistSplit();
}

async function chooseServer(serverId) {
  if (pending.switch) {
    flash('Идёт переключение…', '');
    return;
  }
  if (state && state.current && state.current.serverId === serverId) {
    flash('Этот сервер уже активен.', '');
    return;
  }
  pending.switch = serverId;
  flash('Переключаю…', '', 0);
  renderServers();
  const response = await send('setSelection', { serverId });
  if (response && response.state) setState(response.state);
  pending.switch = null;
  if (response && response.ok === false) {
    flash(response.message || 'Не удалось переключиться.', 'err', 0);
  } else {
    flash('Сервер переключён.', 'ok', 1500);
  }
  render();
  if (state && state.enabled) loadPool(true);
}

async function pingNow() {
  if (pending.ping || (state && state.ping && state.ping.running)) {
    flash('Пинг уже обновляется.', '');
    return;
  }
  pending.ping = true;
  flash('Обновляю пинг…', '', 0);
  renderServers();
  const response = await send('pingServers', { ids: null });
  pending.ping = false;
  if (response && response.ok === false && response.error === 'busy') {
    flash('Пинг уже выполняется.', '');
  } else {
    flash('Пинг обновлён.', 'ok', 1500);
  }
  await refreshState();
  await loadPool(true);
  render();
}

function openOptions() {
  if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
  else window.open(chrome.runtime.getURL('ui/options.html'));
}

// --- events ----------------------------------------------------------------

el.power.addEventListener('click', toggle);
el.openOptions.addEventListener('click', openOptions);
el.openOptionsLink.addEventListener('click', event => {
  event.preventDefault();
  openOptions();
});

el.modeSeg.addEventListener('click', event => {
  const button = event.target.closest('.seg');
  if (!button) return;
  setMode(button.dataset.mode);
});

el.siteList.addEventListener('input', () => {
  siteDraft[siteMode] = el.siteList.value;
  updateCount();
  clearTimeout(saveTimer);
  if (siteMode !== 'all') {
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persistSplit();
    }, 300);
  }
});

el.siteList.addEventListener('paste', () => {
  clearTimeout(saveTimer);
  setTimeout(() => {
    siteDraft[siteMode] = el.siteList.value;
    updateCount();
    persistSplit();
  }, 0);
});

el.siteAdd.addEventListener('click', addSite);
el.siteInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    addSite();
  }
});

el.pingNow.addEventListener('click', event => {
  event.preventDefault();
  pingNow();
});

el.bannerOff.addEventListener('click', () => {
  banner = null;
  renderBanner();
  toggle();
});

el.bannerAdd.addEventListener('click', async () => {
  const domain = normalizeDomain(tabUrl);
  if (!domain) {
    flash('Не удалось определить домен вкладки.', 'err');
    return;
  }
  const exclude = fromState('exclude').slice();
  if (!exclude.includes(domain)) exclude.push(domain);
  const nextMode = state && state.split && state.split.mode === 'all' ? 'exclude' : (state && state.split ? state.split.mode : 'exclude');
  const only = fromState('only');

  const response = await send('setSplit', { split: { mode: nextMode, exclude, only } });
  if (response && response.state) setState(response.state);
  if (response && response.ok === false) {
    flash(response.message || 'Не удалось добавить сайт.', 'err');
    return;
  }
  siteMode = nextMode;
  siteDraft = { exclude: null, only: null };
  banner = null;
  render();
  flash('Сайт добавлен в исключения.', 'ok', 1500);
  await refreshTab();
  await checkBanner();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.state) return;
  const next = changes.state.newValue;
  if (next) setState(next);
});

// --- boot ------------------------------------------------------------------

(async () => {
  await refreshState();
  await loadPool();
  await refreshTab();
  await checkBanner();
  // Re-apply the stored configuration on open, without resetting the list.
  const response = await send('applySplitNow');
  if (response && response.state) setState(response.state);
})();