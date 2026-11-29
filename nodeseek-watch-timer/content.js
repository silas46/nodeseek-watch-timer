/*
 * NodeSeek 计时 — 内容脚本
 *
 * 只要停留在 NodeSeek 页面（标签页可见）就开始累计；
 * 切到别的标签、最小化浏览器时暂停（可在弹窗里打开「切到后台也计时」）。
 * 没有任何视频/操作判断，纯粹按停留时间算。
 *
 * 每 5 秒把一段 [from, to] 区间发给后台，由后台做并集累计。
 */

(() => {
  'use strict';

  if (window.__nsWatchTimerLoaded) return;
  window.__nsWatchTimerLoaded = true;

  const STORAGE_KEY = 'nsTracker';
  const TICK_MS = 1000;
  const CHUNK_MS = 5000;
  const MIN_RANGE_MS = 400;

  let settings = { countInBackground: false };

  // 正在累计的区间起点；null 表示当前没在计时
  let segStart = null;

  // 待发送区间队列，失败可重试（后台按并集计算，重试不会重复）
  const queue = [];
  let sending = false;
  let retryTimer = null;

  /* ---------------------------- 判断 ---------------------------- */

  function isNodeSeek() {
    return /(^|\.)nodeseek\.com$/i.test(location.hostname);
  }

  function isVisible() {
    return document.visibilityState === 'visible';
  }

  function shouldCount() {
    return isNodeSeek() && (settings.countInBackground || isVisible());
  }

  /* ------------------------------- 上报逻辑 ------------------------------- */

  function alive() {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  function pump() {
    if (sending || !queue.length) return;

    sending = true;
    const range = queue[0];

    const done = (ok) => {
      sending = false;
      if (ok) queue.shift();
      if (queue.length) {
        if (!alive()) {
          // 扩展被重新加载 / 卸载，旧页面的上下文已失效，放弃重试
          queue.length = 0;
          return;
        }
        clearTimeout(retryTimer);
        retryTimer = setTimeout(pump, ok ? 0 : 2500);
      }
    };

    try {
      chrome.runtime.sendMessage({ type: 'NS_ADD_RANGE', from: range[0], to: range[1] }, (res) => {
        const err = chrome.runtime.lastError;
        done(!err && !!res && res.ok === true);
      });
    } catch (e) {
      done(false);
    }
  }

  function enqueue(from, to) {
    if (!(to - from >= MIN_RANGE_MS)) return;
    if (!alive()) return;
    queue.push([from, to]);
    if (queue.length > 120) queue.splice(0, queue.length - 120);
    pump();
  }

  /** 结束当前区间（切走、关页面时调用） */
  function stopSegment(now) {
    if (segStart == null) return;
    const from = segStart;
    const to = now == null ? Date.now() : now;
    segStart = null;
    if (to - from >= MIN_RANGE_MS) enqueue(from, to);
  }

  function evaluate() {
    const now = Date.now();
    if (shouldCount()) {
      if (segStart == null) segStart = now;
    } else {
      stopSegment(now);
    }
  }

  /* ------------------------------- 主循环 ------------------------------- */

  setInterval(() => {
    const now = Date.now();

    if (!shouldCount()) {
      stopSegment(now);
      return;
    }

    if (segStart == null) {
      segStart = now;
      return;
    }

    if (now - segStart >= CHUNK_MS) {
      const from = segStart;
      segStart = now;
      enqueue(from, now);
    }
  }, TICK_MS);

  document.addEventListener('visibilitychange', evaluate);
  window.addEventListener('pageshow', evaluate);
  window.addEventListener('pagehide', () => stopSegment(Date.now()));

  /* ------------------------------- 设置同步 ------------------------------- */

  function applySettings(value) {
    if (value && typeof value === 'object') {
      const next = Object.assign({}, settings, value);
      if (next.countInBackground !== settings.countInBackground) {
        settings = next;
        evaluate();
      } else {
        settings = next;
      }
    }
  }

  (async () => {
    try {
      const got = await chrome.storage.local.get(STORAGE_KEY);
      const raw = got ? got[STORAGE_KEY] : null;
      applySettings(raw && raw.settings);
    } catch (e) {
      /* ignore */
    }
  })();

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      const next = changes[STORAGE_KEY].newValue;
      applySettings(next && next.settings);
    });
  } catch (e) {
    /* ignore */
  }

  /* ------------------------------- 弹窗查询 ------------------------------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'NS_GET_PAGE_STATUS') return false;
    const counting = shouldCount();
    sendResponse({
      ok: true,
      tracked: isNodeSeek(),
      visible: isVisible(),
      counting,
      // 当前这一段还没提交的时长，弹窗用它把秒数实时补上
      pendingMs: counting && segStart ? Math.max(0, Date.now() - segStart) : 0
    });
    return false;
  });
})();
