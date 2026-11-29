/*
 * content.js 逻辑自测：用假的 window/document/location 模拟 NodeSeek 页面。
 * 运行：node dev/test-content.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, '..', 'content.js'), 'utf8');

const T0 = Date.parse('2026-11-29T10:00:00+08:00');

function createInstance(opts) {
  const state = {
    host: opts.host,
    visible: opts.visible,
    now: T0
  };

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(state.now);
      else super(...args);
    }
    static now() {
      return state.now;
    }
  }

  const sent = [];
  const listeners = new Map();
  const intervals = [];
  let statusHandler = null;

  const documentMock = {
    get visibilityState() {
      return state.visible;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
  };

  const windowMock = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
  };

  const chrome = {
    storage: {
      local: {
        async get() {
          return { nsTracker: { settings: { countInBackground: opts.countInBackground } } };
        }
      },
      onChanged: { addListener: () => {} }
    },
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      sendMessage(msg, cb) {
        sent.push(msg);
        if (cb) cb({ ok: true });
      },
      onMessage: {
        addListener: (fn) => {
          statusHandler = fn;
        }
      }
    }
  };

  vm.runInNewContext(code, {
    window: windowMock,
    document: documentMock,
    location: {
      get hostname() {
        return state.host;
      },
      get pathname() {
        return '/';
      }
    },
    chrome,
    Date: FakeDate,
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    clearTimeout: () => {},
    console
  });

  return {
    sent,
    state,
    tick(seconds = 1) {
      state.now += seconds * 1000;
      for (const fn of intervals) fn();
    },
    fire(name) {
      for (const fn of listeners.get(name) || []) fn({ type: name });
    },
    status() {
      let out = null;
      statusHandler({ type: 'NS_GET_PAGE_STATUS' }, {}, (res) => (out = res));
      return out;
    }
  };
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push('  PASS  ' + name);
  } catch (e) {
    results.push('  FAIL  ' + name + ' -> ' + e.message);
    process.exitCode = 1;
  }
}

/* 1. 在 NodeSeek 页面且可见：开始累计 */
const a = createInstance({ host: 'www.nodeseek.com', visible: 'visible', countInBackground: false });
await new Promise((r) => setImmediate(r));

for (let i = 0; i < 7; i++) a.tick();
check('可见时切出 5 秒区间', () => {
  assert.ok(a.sent.length >= 1);
  assert.equal(a.sent[0].type, 'NS_ADD_RANGE');
  assert.equal(a.sent[0].to - a.sent[0].from, 5000);
});
check('状态：正在计时', () => {
  const s = a.status();
  assert.equal(s.counting, true);
  assert.equal(s.tracked, true);
  assert.ok(s.pendingMs > 0);
});

/* 2. 切到后台：默认停止计时 */
a.state.visible = 'hidden';
a.fire('visibilitychange');
const sentAfterHide = a.sent.length;
for (let i = 0; i < 5; i++) a.tick();
check('后台默认不计时', () => assert.equal(a.status().counting, false));
check('后台期间不再上报', () => assert.equal(a.sent.length, sentAfterHide));

/* 3. 回到前台：继续 */
a.state.visible = 'visible';
a.fire('visibilitychange');
for (let i = 0; i < 6; i++) a.tick();
check('回到前台继续累计', () => assert.ok(a.sent.length > sentAfterHide));

/* 4. 打开"后台也计时"：隐藏时仍然累计 */
const b = createInstance({ host: 'www.nodeseek.com', visible: 'hidden', countInBackground: true });
await new Promise((r) => setImmediate(r));
for (let i = 0; i < 7; i++) b.tick();
check('后台计时开关生效', () => {
  assert.ok(b.sent.length >= 1);
  assert.equal(b.status().counting, true);
});

/* 5. 其它网站不计时 */
const c = createInstance({ host: 'www.example.com', visible: 'visible', countInBackground: true });
await new Promise((r) => setImmediate(r));
for (let i = 0; i < 7; i++) c.tick();
check('其它网站不计时', () => {
  assert.equal(c.sent.length, 0);
  assert.equal(c.status().tracked, false);
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\n有失败用例' : '\n全部通过');
