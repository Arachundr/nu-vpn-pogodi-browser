// Options page. Reads state from the service worker, writes back through
// explicit messages so validation happens in one place (core/engine.js).

import { mountHare } from './hare.js';
import { normalizeDomain } from '../src/core/domains.js';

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
  splitMode: [...document.querySelectorAll('input[name="splitMode"]')],
  offBehavior: [...document.querySelectorAll('input[name="offBehavior"]')],
  excludeField: $('excludeField'),
  onlyField: $('onlyField'),
  excludeList: $('excludeList'),
  onlyList: $('onlyList'),
  autoEnabled: $('autoEnabled'),
  pingThresholdMs: $('pingThresholdMs'),
  slowStrikes: $('slowStrikes'),
  failureStrikes: $('failureStrikes'),
  maxAttempts: $('maxAttempts'),
  maxSwitches: $('maxSwitches'),
  healthIntervalMin: $('healthIntervalMin'),
  pingIntervalMin: $('pingIntervalMin'),
  webrtcStrict: $('webrtcStrict'),
  poolStatus: $('poolStatus'),
  manualServers: $('manualServers'),
  importNote: $('importNote'),
  saveStatus: $('saveStatus'),
  diag: $('diag'),
  refreshServers: $('refreshServers'),
  importServers: $('importServers'),
  pasteLinkField: $('pasteLinkField'),
  pasteLinkInput: $('pasteLinkInput'),
  pasteLinkBtn: $('pasteLinkBtn'),
  pasteLinkNote: $('pasteLinkNote'),
  save: $('save'),
  reset: $('reset'),
  loadDiagnostics: $('loadDiagnostics'),
  chasePresets: [...document.querySelectorAll('input[name="chasePreset"]')],
  chaseHint: $('chaseHint'),
};

const CHASE_PRESETS = {
  calm: {
    pingThresholdMs: 3500,
    slowStrikes: 3,
    failureStrikes: 2,
    maxAttempts: 4,
    maxSwitches: 2,
    switchWindowMs: 10 * 60 * 1000,
    cooldownMs: 5 * 60 * 1000,
    healthIntervalMin: 3,
    hint: 'Спокойно: терпит до трёх медленных ответов и переключается не чаще двух раз за 10 минут.',
  },
  normal: {
    pingThresholdMs: 1800,
    slowStrikes: 2,
    failureStrikes: 1,
    maxAttempts: 6,
    maxSwitches: 4,
    switchWindowMs: 10 * 60 * 1000,
    cooldownMs: 3 * 60 * 1000,
    healthIntervalMin: 2,
    hint: 'Обычно: меняет сервер, если он не отвечает или дважды подряд тормозит.',
  },
  fast: {
    pingThresholdMs: 900,
    slowStrikes: 1,
    failureStrikes: 1,
    maxAttempts: 8,
    maxSwitches: 6,
    switchWindowMs: 10 * 60 * 1000,
    cooldownMs: 2 * 60 * 1000,
    healthIntervalMin: 1,
    hint: 'Резво: ищет самый быстрый сервер, но не бесконечно — лимит смен всё равно держит.',
  },
};

function matchPreset(auto) {
  if (!auto) return null;
  for (const [name, preset] of Object.entries(CHASE_PRESETS)) {
    const keys = ['pingThresholdMs', 'slowStrikes', 'failureStrikes', 'maxAttempts', 'maxSwitches', 'healthIntervalMin'];
    if (keys.every(key => Number(auto[key]) === preset[key])) return name;
  }
  return null;
}

let state = null;

mountHare();

function applyPreset(name) {
  const preset = CHASE_PRESETS[name];
  if (!preset) return;
  el.pingThresholdMs.value = preset.pingThresholdMs;
  el.slowStrikes.value = preset.slowStrikes;
  el.failureStrikes.value = preset.failureStrikes;
  el.maxAttempts.value = preset.maxAttempts;
  el.maxSwitches.value = preset.maxSwitches;
  el.healthIntervalMin.value = preset.healthIntervalMin;
  el.autoEnabled.checked = true;
  document.getElementById('chaseHint').textContent = preset.hint;
}

function syncPresetHint() {
  const preset = CHASE_PRESETS[selectedRadio(el.chasePresets) || 'normal'];
  document.getElementById('chaseHint').textContent = preset ? preset.hint : '';
}

function setStatus(node, text, kind = '') {
  node.textContent = text;
  node.classList.remove('ok', 'err');
  if (kind) node.classList.add(kind);
}

function selectedRadio(list) {
  const hit = list.find(item => item.checked);
  return hit ? hit.value : null;
}

function checkRadio(list, value) {
  for (const item of list) item.checked = item.value === value;
}

function splitLines(text) {
  return String(text || '')
    .split(/[\n,;]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

function syncSplitVisibility() {
  const mode = selectedRadio(el.splitMode) || 'all';
  el.excludeField.style.display = mode === 'exclude' ? '' : 'none';
  el.onlyField.style.display = mode === 'only' ? '' : 'none';
}

function serverLines(servers) {
  return (servers || [])
    .map(server => {
      const auth = server.username ? `${server.username}:${server.password || ''}@` : '';
      return `${auth}${server.host}:${server.port}`;
    })
    .join('\n');
}

// Built-in servers are shown for reference, but the textarea stays about what
// the user typed: writing them back would duplicate the whole seed list.
function userServerLines(servers) {
  return (servers || [])
    .filter(server => !server.seed)
    .map(server => {
      const auth = server.username ? `${server.username}:${server.password || ''}@` : '';
      return `${auth}${server.host}:${server.port}`;
    })
    .join('\n');
}

function render(next) {
  state = next;
  const split = next.split || { mode: 'all', exclude: [], only: [] };
  checkRadio(el.splitMode, split.mode);
  el.excludeList.value = (split.exclude || []).join('\n');
  el.onlyList.value = (split.only || []).join('\n');
  syncSplitVisibility();

  const auto = next.auto || {};
  el.autoEnabled.checked = Boolean(auto.enabled);
  const preset = matchPreset(auto);
  checkRadio(el.chasePresets, preset || 'normal');
  if (preset) {
    el.pingThresholdMs.value = auto.pingThresholdMs;
    el.slowStrikes.value = auto.slowStrikes;
    el.failureStrikes.value = auto.failureStrikes;
    el.maxAttempts.value = auto.maxAttempts;
    el.maxSwitches.value = auto.maxSwitches;
    el.healthIntervalMin.value = auto.healthIntervalMin;
  } else {
    // Custom values: show them as they are, but leave the preset unselected.
    for (const item of el.chasePresets) item.checked = false;
    el.pingThresholdMs.value = auto.pingThresholdMs;
    el.slowStrikes.value = auto.slowStrikes;
    el.failureStrikes.value = auto.failureStrikes;
    el.maxAttempts.value = auto.maxAttempts;
    el.maxSwitches.value = auto.maxSwitches;
    el.healthIntervalMin.value = auto.healthIntervalMin;
  }
  el.pingIntervalMin.value = auto.pingIntervalMin;
  syncPresetHint();

  el.webrtcStrict.checked = Boolean(next.webrtc && next.webrtc.strict);
  checkRadio(el.offBehavior, next.offBehavior === 'restore' ? 'restore' : 'direct');

  el.manualServers.value = userServerLines(next.manualServers);
}

async function refreshState() {
  const response = await send('getState');
  if (response.ok && response.state) render(response.state);
  return state;
}

async function refreshPool(force = false) {
  if (force) {
    setStatus(el.poolStatus, 'Обновляем список серверов…');
    const response = await send('refreshServers');
    if (!response.ok) {
      setStatus(el.poolStatus, 'Список не обновился: остались прежние серверы.', 'err');
    }
  }
  const list = await send('listServers');
  const servers = list.ok && Array.isArray(list.servers) ? list.servers : [];
  const count = servers.length;
  const seeds = servers.filter(item => item.seed).length;
  const current = state && state.current && state.current.label ? ` Сейчас: ${state.current.label}.` : '';
  setStatus(el.poolStatus, count > 0
    ? `Доступно серверов: ${count} (из них встроенных ${seeds}).${current}`
    : 'Список пуст. Нажмите «Обновить бесплатные серверы» или добавьте свои прокси.');
}

async function save() {
  const mode = selectedRadio(el.splitMode) || 'all';
  const split = {
    mode,
    exclude: splitLines(el.excludeList.value),
    only: splitLines(el.onlyList.value),
  };
  if (mode === 'only' && split.only.length === 0) {
    setStatus(el.saveStatus, 'Для режима «только список» добавьте хотя бы один домен.', 'err');
    return;
  }

  el.save.disabled = true;
  setStatus(el.saveStatus, 'Сохраняем…');

  const splitResponse = await send('setSplit', { split });
  if (!splitResponse.ok) {
    setStatus(el.saveStatus, splitResponse.message || 'Проверьте список доменов.', 'err');
    el.save.disabled = false;
    return;
  }

  const patch = {
    auto: {
      enabled: el.autoEnabled.checked,
      pingThresholdMs: Number(el.pingThresholdMs.value),
      slowStrikes: Number(el.slowStrikes.value),
      failureStrikes: Number(el.failureStrikes.value),
      maxAttempts: Number(el.maxAttempts.value),
      maxSwitches: Number(el.maxSwitches.value),
      switchWindowMs: state && state.auto ? state.auto.switchWindowMs : 600000,
      cooldownMs: state && state.auto ? state.auto.cooldownMs : 180000,
      healthIntervalMin: Number(el.healthIntervalMin.value),
      pingIntervalMin: Math.min(10, Math.max(5, Number(el.pingIntervalMin.value) || 5)),
    },
    webrtc: { strict: el.webrtcStrict.checked },
    offBehavior: selectedRadio(el.offBehavior) || 'direct',
  };

  const settingsResponse = await send('updateSettings', { patch });
  el.save.disabled = false;

  if (!settingsResponse.ok) {
    setStatus(el.saveStatus, settingsResponse.message || 'Настройки не сохранились.', 'err');
    return;
  }
  if (settingsResponse.state) render(settingsResponse.state);
  setStatus(el.saveStatus, 'Сохранено и применено.', 'ok');
  await refreshPool(false);
}

function formatDiagnostics(diag) {
  if (!diag) return 'Диагностика недоступна.';
  const state = diag.state || {};
  const proxy = diag.proxy || {};
  const controls = {
    controlled_by_this_extension: 'управляет это расширение',
    controllable_by_this_extension: 'свободно',
    controlled_by_other_extensions: 'управляет другое расширение',
    not_controllable: 'недоступно',
  };
  const modes = { all: 'весь трафик', exclude: 'весь, кроме списка', only: 'только список' };
  const split = state.split || {};
  const counts = {
    all: 'весь трафик через прокси',
    exclude: `напрямую: ${(split.exclude || []).length}`,
    only: `через прокси: ${(split.only || []).length}`,
  };
  const routes = counts[split.mode] || '—';
  const auto = state.auto || {};
  const chase = auto.enabled === false
    ? 'выключена'
    : `включена (порог ${auto.pingThresholdMs || '—'} мс, смен не больше ${auto.maxSwitches ?? '—'} за 10 мин)`;
  const lines = [
    `Статус: ${state.status || '—'}${state.enabled ? ' (включено)' : ''}`,
    `Сервер: ${state.current && state.current.label ? state.current.label : '—'}`,
    `Пинг: ${state.current && state.current.pingMs ? `${Math.round(state.current.pingMs)} мс` : '—'}`,
    `Режим: ${modes[split.mode] || '—'}`,
    `Маршруты: ${routes}`,
    `Погоня: ${chase}`,
    split.mode === 'only'
      ? `Домены (${(split.only || []).length}): ${(split.only || []).join(', ') || '—'}`
      : `Исключения (${(split.exclude || []).length}): ${(split.exclude || []).join(', ') || '—'}`,
    `Прокси-контроль: ${controls[proxy.levelOfControl] || proxy.levelOfControl || '—'}`,
    `Наш конфиг: ${proxy.value ? proxy.value.mode : '—'}`,
    `Внешний IP сейчас: ${diag.externalIp || '—'}`,
    `IP до туннеля: ${diag.directIp || '—'}`,
    `IP сменился: ${diag.ipChanged === null ? 'неизвестно' : diag.ipChanged ? 'да' : 'НЕТ (риск утечки)'}`,
    `Серверов в пуле: ${diag.poolSize || 0}`,
    `Своих прокси: ${state.manualServers ? state.manualServers.length : 0}`,
    `WebRTC strict: ${state.webrtc && state.webrtc.strict ? 'да' : 'нет'}`,
    `Смен за окно: ${(diag.runtime && diag.runtime.switchHistory ? diag.runtime.switchHistory.length : 0)}`,
    `Последняя проверка: ${diag.runtime && diag.runtime.lastHealthAt
      ? new Date(diag.runtime.lastHealthAt).toLocaleString('ru-RU')
      : '—'}`,
    `Ошибка: ${state.lastError || '—'}`,
  ];
  return lines.join('\n');
}

async function showDiagnostics() {
  const response = await send('diagnostics');
  if (!response.ok) {
    el.diag.textContent = 'Не удалось получить диагностику.';
    return;
  }
  el.diag.textContent = formatDiagnostics(response.diagnostics);
}

el.splitMode.forEach(item => item.addEventListener('change', syncSplitVisibility));

// Quick-paste: accept any URL or bare domain, normalize, and append to the
// active split list (exclude or only, depending on the selected mode).
el.pasteLinkBtn.addEventListener('click', () => {
  const raw = el.pasteLinkInput.value.trim();
  if (!raw) {
    setStatus(el.pasteLinkNote, 'Введите ссылку или домен.', 'err');
    return;
  }
  const domain = normalizeDomain(raw);
  if (!domain) {
    setStatus(el.pasteLinkNote, `Не удалось распознать: «${raw}». Нужен домен или ссылка вида https://example.com`, 'err');
    return;
  }
  const mode = selectedRadio(el.splitMode) || 'all';
  const target = mode === 'exclude' ? el.excludeList : el.onlyList;
  const current = splitLines(target.value);
  if (current.includes(domain)) {
    setStatus(el.pasteLinkNote, `«${domain}» уже в списке.`, 'ok');
    el.pasteLinkInput.value = '';
    return;
  }
  current.push(domain);
  target.value = current.join('\n');
  el.pasteLinkInput.value = '';
  setStatus(el.pasteLinkNote, `Добавлено: ${domain}. Нажмите «Сохранить настройки».`, 'ok');
});

el.pasteLinkInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    el.pasteLinkBtn.click();
  }
});

el.chasePresets.forEach(item => item.addEventListener('change', async () => {
  if (!item.checked) return;
  applyPreset(item.value);
  syncPresetHint();
  // Apply immediately: the point of a preset is that it just works.
  const response = await send('setChasePreset', { preset: item.value });
  if (response.ok && response.state) {
    state = response.state;
    setStatus(el.saveStatus, `Погоня: «${item.value === 'calm' ? 'спокойно' : item.value === 'fast' ? 'резво' : 'обычно'}» — уже применяется.`, 'ok');
  }
}));

// Typing a number means the user wants that exact value: drop the preset
// highlight so "Сохранить" does not silently snap it back.
['pingThresholdMs', 'slowStrikes', 'failureStrikes', 'maxAttempts', 'maxSwitches', 'healthIntervalMin']
  .forEach(key => el[key].addEventListener('input', () => {
    for (const item of el.chasePresets) item.checked = false;
    el.chaseHint.textContent = 'Свои значения — заяц будет слушаться именно их.';
  }));

el.save.addEventListener('click', save);

el.refreshServers.addEventListener('click', async () => {
  el.refreshServers.disabled = true;
  await refreshPool(true);
  el.refreshServers.disabled = false;
});

el.importServers.addEventListener('click', async () => {
  const text = el.manualServers.value.trim();
  if (!text) {
    el.importNote.textContent = 'Поле пустое — свои прокси не заданы.';
    const response = await send('importServers', { text: '' });
    if (response.ok) {
      el.importNote.textContent = 'Свои прокси удалены.';
      await refreshState();
      await refreshPool(false);
    }
    return;
  }
  const response = await send('importServers', { text });
  if (!response.ok) {
    el.importNote.textContent = 'Не удалось разобрать ни одного адреса. Формат: host:port.';
    return;
  }
  el.importNote.textContent = `Добавлено своих прокси: ${response.count}.`;
  await refreshState();
  await refreshPool(false);
});

el.loadDiagnostics.addEventListener('click', showDiagnostics);

el.reset.addEventListener('click', async () => {
  const okay = window.confirm('Сбросить настройки, свои прокси и статистику серверов?');
  if (!okay) return;
  await send('reset');
  await refreshState();
  await refreshPool(false);
  setStatus(el.saveStatus, 'Сброшено.', 'ok');
  el.diag.textContent = 'Нажмите «Показать диагностику».';
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.state || !changes.state.newValue) return;
  const next = changes.state.newValue;
  // Do not overwrite fields the user is editing right now.
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('.section')) {
    state = next;
    return;
  }
  render(next);
});

(async () => {
  await refreshState();
  await refreshPool(false);
  await showDiagnostics();
})();
