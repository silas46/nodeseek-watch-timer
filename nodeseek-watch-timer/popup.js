'use strict';

const $ = (id) => document.getElementById(id);

const ui = {
  date: $('date'),
  time: $('time'),
  status: $('status'),
  statusText: $('statusText'),
  chart: $('chart'),
  weekTotal: $('weekTotal'),
  bgToggle: $('bgToggle'),
  theme: $('theme'),
  mainView: $('mainView'),
  overviewView: $('overviewView'),
  overviewBtn: $('overviewBtn'),
  backBtn: $('backBtn'),
  ovSub: $('ovSub'),
  ovTotal: $('ovTotal'),
  ovMeta: $('ovMeta'),
  ovList: $('ovList'),
  ovEmpty: $('ovEmpty')
};

/* ------------------------------ 日间 / 夜间模式 ------------------------------ */

const THEME_AUTO = 'auto';
const THEME_LIGHT = 'light';
const THEME_DARK = 'dark';

let savedTheme = THEME_AUTO; // 用户设置：auto / light / dark
let activeTheme = ''; // 当前实际生效的主题
let themeLockUntil = 0; // 刚手动切换后，短时间内忽略后台的旧值

function systemTheme() {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? THEME_LIGHT : THEME_DARK;
  } catch (e) {
    return THEME_DARK;
  }
}

function readCachedTheme() {
  try {
    return localStorage.getItem('nsTheme') || THEME_AUTO;
  } catch (e) {
    return THEME_AUTO;
  }
}

function cacheTheme(theme) {
  try {
    localStorage.setItem('nsTheme', theme);
  } catch (e) {}
}

function applyTheme(theme) {
  const value = theme === THEME_LIGHT || theme === THEME_DARK ? theme : systemTheme();
  if (value === activeTheme) return;

  activeTheme = value;
  document.documentElement.dataset.theme = value;

  if (ui.theme) {
    const label = value === THEME_LIGHT ? '切换到夜间模式' : '切换到日间模式';
    ui.theme.title = label;
    ui.theme.setAttribute('aria-label', label);
  }
}

function useTheme(theme) {
  savedTheme = theme === THEME_LIGHT || theme === THEME_DARK ? theme : THEME_AUTO;
  cacheTheme(savedTheme);
  applyTheme(savedTheme);
}

async function pickTheme(theme) {
  useTheme(theme);
  themeLockUntil = Date.now() + 1500;
  if (stats && stats.settings) stats.settings.theme = theme;
  try {
    await chrome.runtime.sendMessage({ type: 'NS_SET_SETTINGS', settings: { theme } });
  } catch (e) {}
}

if (ui.theme) {
  ui.theme.addEventListener('click', () => {
    pickTheme(activeTheme === THEME_LIGHT ? THEME_DARK : THEME_LIGHT);
  });
}

try {
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  mq.addEventListener('change', () => {
    if (savedTheme === THEME_AUTO) applyTheme(THEME_AUTO);
  });
} catch (e) {}

// 先用同步缓存里的主题渲染，避免打开弹窗时闪一下
useTheme(readCachedTheme());

const WEEK_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

const TICK_MS = 250; // 本地时钟刷新间隔
const POLL_MS = 1000; // 与后台 / 页面同步间隔
const FETCH_TIMEOUT_MS = 2500; // 单次消息超时，避免请求卡住导致界面不动
const EXTRA_CAP_MS = 6000; // 最多领先后台一个上报周期

let stats = null; // 后台最近一次返回的数据
let anchor = { ms: 0, at: 0, counting: false }; // 已确认时长 + 采样时刻，用于本地走秒
let shownMs = 0; // 当前显示值（只增不减，避免闪烁）
let shownDate = null;
let lastText = '';
let chartSig = '';
let overviewOpen = false;
let overviewLoaded = false;
let overviewTimer = null;

/* ------------------------------ 格式化 ------------------------------ */

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h + ':' + pad2(m) + ':' + pad2(s);
}

function human(ms) {
  const total = Math.floor(ms / 1000);
  if (total <= 0) return '0 分钟';
  if (total < 60) return total + ' 秒';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return m > 0 ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
  return m + ' 分钟';
}

function parseDateKey(key) {
  const parts = key.split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function headerDate(key) {
  const d = parseDateKey(key);
  return d.getMonth() + 1 + '月' + d.getDate() + '日 周' + WEEK_LABELS[d.getDay()];
}

/* ------------------------------ 计时显示 ------------------------------ */

/**
 * 显示值 = 后台已确认的今日时长 + 当前这一段还没提交的时长。
 * 内容脚本每 5 秒提交一段，只靠后台数字会 5 秒跳一次；这里用
 * 同一轮拿到的 pendingMs 加上本地流逝时间，秒针就会连续走。
 */
function currentTarget() {
  if (!anchor.at) return anchor.ms;
  const extra = anchor.counting
    ? Math.min(Math.max(0, Date.now() - anchor.at), EXTRA_CAP_MS)
    : 0;
  return anchor.ms + extra;
}

function paint() {
  if (!stats) return;

  const target = currentTarget();
  // 同一天内只会增加；跨天时在 refresh() 里重置
  if (target > shownMs) shownMs = target;

  const text = clock(shownMs);
  if (text !== lastText) {
    ui.time.textContent = text;
    lastText = text;
  }
}

/* ------------------------------ 渲染 ------------------------------ */

function renderChart(s) {
  const sig = s.week.map((w) => w.ms).join('|');
  if (sig === chartSig) return;
  chartSig = sig;

  const max = Math.max(60000, ...s.week.map((w) => w.ms));
  const frag = document.createDocumentFragment();
  let total = 0;

  s.week.forEach((w, i) => {
    total += w.ms;
    const d = parseDateKey(w.date);
    const isToday = i === s.week.length - 1;

    const col = document.createElement('div');
    col.className = 'col' + (w.ms > 0 ? ' has' : '') + (isToday ? ' today' : '');
    col.title = (isToday ? '今天' : d.getMonth() + 1 + '/' + d.getDate()) + ' · ' + human(w.ms);

    const track = document.createElement('div');
    track.className = 'track';

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.height = Math.max(3, Math.round((w.ms / max) * 52)) + 'px';

    track.appendChild(bar);

    const lbl = document.createElement('div');
    lbl.className = 'lbl';
    lbl.textContent = isToday ? '今天' : WEEK_LABELS[d.getDay()];

    col.appendChild(track);
    col.appendChild(lbl);
    frag.appendChild(col);
  });

  ui.chart.replaceChildren(frag);
  ui.weekTotal.textContent = '共 ' + human(total);
}

function renderStats(s) {
  ui.date.textContent = headerDate(s.date);
  if (document.activeElement !== ui.bgToggle) {
    ui.bgToggle.checked = !!(s.settings && s.settings.countInBackground);
  }

  // 总览入口的副标题：累计时长 / 有记录的天数
  if (ui.ovSub) {
    const total = typeof s.totalMs === 'number' ? s.totalMs : 0;
    ui.ovSub.textContent =
      total > 0
        ? '累计 ' + human(total) + ' · ' + (s.activeDays || 0) + ' 天有记录'
        : '按日期查看每天的停留时长';
  }

  renderChart(s);
}

function renderStatus(page) {
  ui.status.className = 'status';

  if (!page) {
    ui.status.classList.add('off');
    ui.statusText.textContent = '当前页面不在 NodeSeek';
    return;
  }
  if (page.counting) {
    ui.status.classList.add('live');
    ui.statusText.textContent = '正在计时';
    return;
  }
  if (page.visible === false) {
    ui.status.classList.add('idle');
    ui.statusText.textContent = '页面在后台，未计时';
    return;
  }
  ui.status.classList.add('idle');
  ui.statusText.textContent = '已暂停';
}

/* ------------------------------ 通信 ------------------------------ */

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('timeout'));
      }
    }, ms);

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function fetchStats() {
  try {
    return await withTimeout(chrome.runtime.sendMessage({ type: 'NS_GET_STATS' }), FETCH_TIMEOUT_MS);
  } catch (e) {
    return null;
  }
}

async function fetchPageStatus() {
  try {
    const tabs = await withTimeout(
      chrome.tabs.query({ active: true, currentWindow: true }),
      FETCH_TIMEOUT_MS
    );
    const tab = tabs && tabs[0];
    if (!tab || !tab.id) return null;
    return await withTimeout(
      chrome.tabs.sendMessage(tab.id, { type: 'NS_GET_PAGE_STATUS' }),
      FETCH_TIMEOUT_MS
    );
  } catch (e) {
    return null;
  }
}

async function refresh() {
  // 两个请求各自独立超时，任何一个卡住都不会拖住另一个
  const [s, page] = await Promise.all([fetchStats(), fetchPageStatus()]);

  if (!s || !s.ok) {
    renderStatus(page);
    return;
  }

  // 跨天：重新从 0 开始（否则锚点会把昨天的时长带过来）
  if (s.date !== shownDate) {
    shownDate = s.date;
    shownMs = 0;
    lastText = '';
    anchor = { ms: 0, at: 0, counting: false };
  }

  stats = s;
  renderStats(s);

  // 主题以存储里的设置为准；刚手动点过就先不覆盖，避免来回闪
  if (Date.now() > themeLockUntil) {
    const t = s.settings && s.settings.theme;
    useTheme(t === THEME_LIGHT || t === THEME_DARK ? t : THEME_AUTO);
  }

  // 用同一轮的数据更新锚点：后台已确认时长 + 内容脚本尚未提交的这一段
  const counting = !!(page && page.counting);
  const pending = counting ? Math.max(0, page.pendingMs || 0) : 0;
  const base = (s.todayMs || 0) + pending;
  anchor = {
    ms: Math.max(base, anchor.ms),
    at: Date.now(),
    counting
  };
  paint();

  renderStatus(page);
}

/* ------------------------------ 时长总览 ------------------------------ */

/** 直接从本地存储拼出总览：不依赖后台是否被唤醒 / 版本是否一致 */
function buildOverviewFrom(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const history = raw.history && typeof raw.history === 'object' ? raw.history : {};
  const days = Object.keys(history)
    .filter((k) => typeof history[k] === 'number' && history[k] > 0)
    .map((k) => ({ date: k, ms: history[k] }));

  const todayKey = (stats && stats.date) || raw.date;
  const todayMs =
    stats && typeof stats.todayMs === 'number'
      ? stats.todayMs
      : typeof raw.todayMs === 'number'
        ? raw.todayMs
        : 0;

  if (todayKey) {
    const hit = days.find((d) => d.date === todayKey);
    if (hit) hit.ms = Math.max(hit.ms, todayMs);
    else if (todayMs > 0) days.push({ date: todayKey, ms: todayMs });
  }

  days.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { ok: true, date: todayKey, todayMs, days };
}

async function fetchOverview() {
  // 优先直接读 storage：后台休眠或没来得及更新时也能出数据
  try {
    const got = await withTimeout(chrome.storage.local.get('nsTracker'), FETCH_TIMEOUT_MS);
    const built = buildOverviewFrom(got && got.nsTracker);
    if (built) return built;
  } catch (e) {
    /* 读不到再走后台接口 */
  }

  try {
    return await withTimeout(
      chrome.runtime.sendMessage({ type: 'NS_GET_OVERVIEW' }),
      FETCH_TIMEOUT_MS
    );
  } catch (e) {
    return null;
  }
}

function dayRow(day, maxMs, todayKey) {
  const row = document.createElement('div');
  row.className = 'day-row' + (day.date === todayKey ? ' today' : '');

  const top = document.createElement('div');
  top.className = 'day-top';

  const date = document.createElement('span');
  date.className = 'day-date';
  date.textContent = day.date === todayKey ? '今天' : headerDate(day.date);

  const time = document.createElement('span');
  time.className = 'day-time';
  time.textContent = clock(day.ms);

  top.appendChild(date);
  top.appendChild(time);

  const track = document.createElement('div');
  track.className = 'day-track';
  const bar = document.createElement('div');
  bar.className = 'day-bar';
  bar.style.width = Math.max(2, Math.round((day.ms / maxMs) * 100)) + '%';
  track.appendChild(bar);

  row.appendChild(top);
  row.appendChild(track);
  return row;
}

function renderOverview(data) {
  if (!data || !data.ok) {
    if (!overviewLoaded) {
      ui.ovTotal.textContent = '读取失败';
      ui.ovMeta.textContent = '关闭弹窗后再打开试试';
    }
    return;
  }
  overviewLoaded = true;

  const today = data.date;
  const liveMs = stats && stats.date === today ? shownMs : data.todayMs || 0;

  const days = (data.days || [])
    .map((d) => ({ date: d.date, ms: d.date === today ? Math.max(d.ms, liveMs) : d.ms }))
    .filter((d) => d.ms > 0);

  if (liveMs > 0 && !days.some((d) => d.date === today)) {
    days.unshift({ date: today, ms: liveMs });
  }

  if (!days.length) {
    ui.ovTotal.textContent = '0 分钟';
    ui.ovMeta.textContent = '还没有记录';
    ui.ovList.replaceChildren();
    ui.ovList.classList.add('hidden');
    ui.ovEmpty.classList.remove('hidden');
    return;
  }

  const total = days.reduce((sum, d) => sum + d.ms, 0);
  const max = Math.max(1, ...days.map((d) => d.ms));

  ui.ovTotal.textContent = human(total);
  ui.ovMeta.textContent = days.length + ' 天有记录 · 日均 ' + human(Math.round(total / days.length));
  ui.ovEmpty.classList.add('hidden');
  ui.ovList.classList.remove('hidden');
  ui.ovList.replaceChildren(...days.map((d) => dayRow(d, max, today)));
}

async function loadOverview() {
  renderOverview(await fetchOverview());
}

function showOverview() {
  if (!ui.mainView || !ui.overviewView) return;
  overviewOpen = true;
  overviewLoaded = false;
  ui.mainView.classList.add('hidden');
  ui.overviewView.classList.remove('hidden');
  ui.ovTotal.textContent = '—';
  ui.ovMeta.textContent = '—';
  loadOverview();
  clearInterval(overviewTimer);
  overviewTimer = setInterval(loadOverview, 2000);
}

function hideOverview() {
  overviewOpen = false;
  clearInterval(overviewTimer);
  overviewTimer = null;
  if (ui.overviewView) ui.overviewView.classList.add('hidden');
  if (ui.mainView) ui.mainView.classList.remove('hidden');
}

if (ui.overviewBtn) ui.overviewBtn.addEventListener('click', showOverview);
if (ui.backBtn) ui.backBtn.addEventListener('click', hideOverview);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && overviewOpen) hideOverview();
});

/* ------------------------------ 其它交互 ------------------------------ */

ui.bgToggle.addEventListener('change', async () => {
  const countInBackground = !!ui.bgToggle.checked;
  try {
    await chrome.runtime.sendMessage({
      type: 'NS_SET_SETTINGS',
      settings: { countInBackground }
    });
  } catch (e) {}
  refresh();
});

/* ------------------------------ 启动 ------------------------------ */

setInterval(paint, TICK_MS);
setInterval(refresh, POLL_MS);
refresh();
