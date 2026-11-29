/*
 * NodeSeek 计时 — service worker
 *
 * 内容脚本每 5 秒上报一段"停留在 NodeSeek 页面"的时间区间 [from, to]。
 * 这里对所有区间求并集，因此：
 *   - 多个标签页同时打开不会重复计时；
 *   - 消息重发 / 重试不会重复计时（天然幂等）。
 * 当天累计时长 = 今天所有停留区间的并集长度，日期一变就清零。
 */

'use strict';

const KEY = 'nsTracker';
const ALARM_NAME = 'ns-midnight';
const HISTORY_KEEP_DAYS = 60;
const MAX_RANGE_MS = 5 * 60 * 1000;
const DEFAULT_SETTINGS = { countInBackground: false, theme: 'auto' };

/* ------------------------------- 工具函数 ------------------------------- */

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function dayKey(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function isNum(v) {
  return typeof v === 'number' && isFinite(v);
}

/* ------------------------------- 状态读写 ------------------------------- */

function freshState() {
  return {
    version: 1,
    date: dayKey(new Date()),
    todayMs: 0,
    ranges: [],
    history: {},
    settings: Object.assign({}, DEFAULT_SETTINGS)
  };
}

function mergeRanges(list) {
  const sorted = list
    .filter((r) => Array.isArray(r) && r[1] > r[0])
    .slice()
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 800) {
      if (r[1] > last[1]) last[1] = r[1];
    } else {
      out.push([r[0], r[1]]);
    }
  }
  return out;
}

function sumRanges(list) {
  let total = 0;
  for (const r of list) total += r[1] - r[0];
  return Math.round(total);
}

function normalize(raw) {
  const s = freshState();
  if (!raw || typeof raw !== 'object') return s;

  if (typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)) s.date = raw.date;
  if (isNum(raw.todayMs) && raw.todayMs > 0) s.todayMs = Math.round(raw.todayMs);

  if (Array.isArray(raw.ranges)) {
    s.ranges = raw.ranges
      .filter((r) => Array.isArray(r) && r.length === 2 && isNum(r[0]) && isNum(r[1]) && r[1] > r[0])
      .map((r) => [Number(r[0]), Number(r[1])]);
    if (s.ranges.length) s.todayMs = sumRanges(s.ranges);
  }

  if (raw.history && typeof raw.history === 'object') {
    s.history = {};
    for (const k of Object.keys(raw.history)) {
      const v = raw.history[k];
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && isNum(v) && v > 0) s.history[k] = Math.round(v);
    }
  }

  if (raw.settings && typeof raw.settings === 'object') {
    s.settings = Object.assign({}, DEFAULT_SETTINGS, raw.settings);
  }
  return s;
}

async function loadState() {
  let raw = null;
  try {
    const got = await chrome.storage.local.get(KEY);
    raw = got ? got[KEY] : null;
  } catch (e) {
    raw = null;
  }
  return normalize(raw);
}

async function saveState(s) {
  try {
    await chrome.storage.local.set({ [KEY]: s });
  } catch (e) {
    /* 存储失败时静默，下一轮会重新累计 */
  }
}

function pruneHistory(s) {
  const keys = Object.keys(s.history).sort();
  const extra = keys.length - HISTORY_KEEP_DAYS;
  for (let i = 0; i < extra; i++) delete s.history[keys[i]];
}

/** 跨天时把昨天的结果归档，并清空当天数据 */
function rollover(s, now) {
  const k = dayKey(new Date(now));
  if (s.date === k) return false;
  if (s.date && s.todayMs > 0) {
    s.history[s.date] = Math.max(s.history[s.date] || 0, Math.round(s.todayMs));
  }
  s.date = k;
  s.todayMs = 0;
  s.ranges = [];
  pruneHistory(s);
  return true;
}

/* ------------------------------- 图标角标 ------------------------------- */

let lastBadge = null;

function badgeText(ms) {
  if (!ms || ms < 60000) return '';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return minutes + 'm';
  const hours = ms / 3600000;
  if (hours < 10) return (Math.round(hours * 10) / 10).toFixed(1) + 'h';
  return Math.floor(hours) + 'h';
}

async function updateBadge(ms) {
  const text = badgeText(ms);
  if (text === lastBadge) return;
  lastBadge = text;
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#2EB872' });
  } catch (e) {}
  try {
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
    }
  } catch (e) {}
  try {
    await chrome.action.setBadgeText({ text });
  } catch (e) {}
}

/* ------------------------------- 业务逻辑 ------------------------------- */

async function addRange(fromRaw, toRaw) {
  const now = Date.now();
  const s = await loadState();
  let changed = rollover(s, now);

  let from = Number(fromRaw);
  let to = Number(toRaw);
  if (!isFinite(from) || !isFinite(to)) return { ok: false, error: 'bad-range' };
  if (to < from) {
    const t = from;
    from = to;
    to = t;
  }

  const dayStart = startOfDay(now);
  const dayEnd = dayStart + 86400000;
  from = Math.max(from, dayStart);
  to = Math.min(to, dayEnd, now + 2000);
  if (to - from > MAX_RANGE_MS) from = to - MAX_RANGE_MS;

  if (to - from >= 200) {
    s.ranges = mergeRanges(s.ranges.concat([[from, to]]));
    s.todayMs = sumRanges(s.ranges);
    changed = true;
  }

  if (changed) {
    await saveState(s);
    await updateBadge(s.todayMs);
  }
  return { ok: true, date: s.date, todayMs: s.todayMs };
}

async function getStats() {
  const now = Date.now();
  const s = await loadState();
  if (rollover(s, now)) await saveState(s);

  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const k = dayKey(d);
    week.push({ date: k, ms: k === s.date ? s.todayMs : s.history[k] || 0 });
  }

  // 历史累计，用于弹窗上的"观看总览"入口
  let totalMs = s.todayMs;
  let activeDays = s.todayMs > 0 ? 1 : 0;
  for (const v of Object.values(s.history)) {
    if (v > 0) {
      totalMs += v;
      activeDays += 1;
    }
  }

  await updateBadge(s.todayMs);
  return {
    ok: true,
    date: s.date,
    todayMs: s.todayMs,
    week,
    settings: s.settings,
    totalMs,
    activeDays
  };
}

/** 按日期倒序返回每天（含今天）的观看时长 */
async function getOverview() {
  const now = Date.now();
  const s = await loadState();
  if (rollover(s, now)) await saveState(s);

  const map = new Map();
  for (const k of Object.keys(s.history)) {
    const v = s.history[k];
    if (v > 0) map.set(k, v);
  }
  if (s.todayMs > 0) map.set(s.date, s.todayMs);

  const days = [...map.entries()]
    .map(([date, ms]) => ({ date, ms }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  const totalMs = days.reduce((sum, d) => sum + d.ms, 0);
  return {
    ok: true,
    date: s.date,
    todayMs: s.todayMs,
    days,
    totalMs,
    activeDays: days.length
  };
}

async function setSettings(patch) {
  const s = await loadState();
  rollover(s, Date.now());
  if (patch && typeof patch === 'object') {
    s.settings = Object.assign({}, s.settings, patch);
  }
  await saveState(s);
  return { ok: true, settings: s.settings };
}

/* ------------------------------- 串行队列 ------------------------------- */

const TASK_TIMEOUT_MS = 10000;

let chain = Promise.resolve();

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('task timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * 所有读写都串行执行，避免并发覆盖。
 * 额外加超时保护：万一底层存储卡住，也不能让队列永久阻塞，
 * 否则后续消息（包括弹窗的查询）都会得不到响应。
 */
function serial(task) {
  const runTask = () => withTimeout(Promise.resolve().then(task), TASK_TIMEOUT_MS);
  const run = chain.then(runTask, runTask);
  chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

/* ------------------------------- 消息分发 ------------------------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg && msg.type;
  if (!type) return false;

  const reply = (p) =>
    p.then(sendResponse, (err) => sendResponse({ ok: false, error: String(err) }));

  if (type === 'NS_ADD_RANGE') {
    reply(serial(() => addRange(msg.from, msg.to)));
    return true;
  }
  if (type === 'NS_GET_STATS') {
    reply(serial(getStats));
    return true;
  }
  if (type === 'NS_GET_OVERVIEW') {
    reply(serial(getOverview));
    return true;
  }
  if (type === 'NS_SET_SETTINGS') {
    reply(serial(() => setSettings(msg.settings)));
    return true;
  }
  return false;
});

/* ------------------------------- 零点闹钟 ------------------------------- */

async function scheduleMidnight() {
  try {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2, 0);
    await chrome.alarms.clear(ALARM_NAME);
    chrome.alarms.create(ALARM_NAME, { when: next.getTime() });
  } catch (e) {
    /* ignore */
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== ALARM_NAME) return;
  serial(async () => {
    const s = await loadState();
    if (rollover(s, Date.now())) await saveState(s);
    await updateBadge(s.todayMs);
  }).then(scheduleMidnight, scheduleMidnight);
});

/* ------------------------------- 生命周期 ------------------------------- */

function init() {
  scheduleMidnight();
  serial(async () => {
    const s = await loadState();
    if (rollover(s, Date.now())) await saveState(s);
    await updateBadge(s.todayMs);
  });
}

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup.addListener(init);
