/*
 * background.js 逻辑自测：用假的 chrome API + 可控时钟跑一遍核心场景。
 * 运行：node dev/test-background.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, '..', 'background.js'), 'utf8');

let now = Date.parse('2026-11-23T10:00:00+08:00');

class FakeDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(now);
    else super(...args);
  }
  static now() {
    return now;
  }
}

const store = {};
let messageListener = null;
let alarmListener = null;
const badges = { text: null, color: null };

const clone = (v) => JSON.parse(JSON.stringify(v));

const chrome = {
  storage: {
    local: {
      async get(key) {
        const out = {};
        if (typeof key === 'string') {
          if (key in store) out[key] = clone(store[key]);
        } else if (key == null) {
          Object.assign(out, clone(store));
        }
        return out;
      },
      async set(obj) {
        for (const k of Object.keys(obj)) store[k] = clone(obj[k]);
      }
    }
  },
  runtime: {
    onMessage: { addListener: (fn) => (messageListener = fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} }
  },
  action: {
    async setBadgeText({ text }) {
      badges.text = text;
    },
    async setBadgeBackgroundColor({ color }) {
      badges.color = color;
    },
    async setBadgeTextColor() {}
  },
  alarms: {
    async clear() {
      return true;
    },
    create() {},
    onAlarm: { addListener: (fn) => (alarmListener = fn) }
  }
};

vm.runInNewContext(code, { chrome, Date: FakeDate, console, setTimeout, clearTimeout });

/** 给后台发消息并等待回包 */
function send(msg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout: ' + msg.type)), 3000);
    const done = (res) => {
      clearTimeout(timer);
      resolve(res);
    };
    messageListener(msg, {}, done);
  });
}

const add = (from, to) => send({ type: 'NS_ADD_RANGE', from, to });
const stats = () => send({ type: 'NS_GET_STATS' });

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

/* 1. 基础累计 */
let t = now - 10_000;
let r = await add(t, now);
check('第一段 10s 计入', () => assert.equal(r.todayMs, 10_000));

/* 2. 重叠区间不重复累计 */
r = await add(now - 6_000, now);
check('重叠区间按并集计算', () => assert.equal(r.todayMs, 10_000));

/* 3. 同样的区间重发一次（模拟重试） */
r = await add(t, now);
check('重发同一区间是幂等的', () => assert.equal(r.todayMs, 10_000));

/* 4. 连续播放：后续区间接上 */
now += 5_000;
r = await add(now - 5_000, now);
check('连续区间累加', () => assert.equal(r.todayMs, 15_000));

/* 5. 双标签页同时播放，取并集不翻倍
 *    已有覆盖 [T0-10s, T0+5s] = 15s
 *    加 [T0+7s, T0+12s]（5s）-> 20s
 *    加 [T0+10s, T0+15s]（与上一段重叠 2s）-> 23s，而不是 25s
 */
now += 10_000;
r = await add(now - 8_000, now - 3_000); // 另一个标签页
r = await add(now - 5_000, now); // 当前标签页
check('两个标签页不重复计时', () => assert.equal(r.todayMs, 23_000));

/* 6. 单段异常大的区间会被截断 */
now += 60 * 60 * 1000;
r = await add(now - 60 * 60 * 1000, now);
check('超长区间截断到 5 分钟', () => assert.equal(r.todayMs, 23_000 + 300_000));

/* 7. 角标：不足 1 小时显示分钟 */
check('角标显示分钟', () => assert.equal(badges.text, '5m'));

/* 8. 跨天清零 + 归档 */
const yesterdayKey = new Date(now).toISOString().slice(0, 10);
const before = (await stats()).todayMs;
now = Date.parse('2026-11-24T00:00:05+08:00');
r = await add(now - 4_000, now);
check('0 点后当天从 0 重新计时', () => assert.equal(r.todayMs, 4_000));

const s2 = await stats();
check('昨天的数据归档到 history', () => {
  const key = Object.keys(store.nsTracker.history)[0];
  assert.equal(store.nsTracker.history[key], before);
  assert.equal(key, yesterdayKey);
});
check('图表返回 7 天', () => assert.equal(s2.week.length, 7));
check('图表最后一天是今天', () => assert.equal(s2.week[6].date, '2026-11-24'));

/* 9. 设置读写 */
const s4 = await send({ type: 'NS_SET_SETTINGS', settings: { countInBackground: true } });
check('后台计时开关写入', () => assert.equal(s4.settings.countInBackground, true));
check('设置写入存储', () => assert.equal(store.nsTracker.settings.countInBackground, true));

/* 10. 主题设置：默认跟随系统，切换后持久化，且不影响其它设置 */
check('主题默认 auto', () => assert.equal(store.nsTracker.settings.theme, 'auto'));
const s5 = await send({ type: 'NS_SET_SETTINGS', settings: { theme: 'light' } });
check('主题切换写入', () => assert.equal(s5.settings.theme, 'light'));
check('主题写入存储', () => assert.equal(store.nsTracker.settings.theme, 'light'));
check('切换主题不影响其它设置', () => assert.equal(s5.settings.countInBackground, true));

/* 11. 总览：按日期倒序、含今天和历史、累计正确 */
const ov = await send({ type: 'NS_GET_OVERVIEW' });
check('总览返回历史记录', () => assert.ok(ov.days.length >= 2));
check('总览按日期倒序', () => {
  for (let i = 1; i < ov.days.length; i++) {
    assert.ok(ov.days[i - 1].date > ov.days[i].date, '日期没有倒序');
  }
});
check('总览包含今天', () => assert.equal(ov.days[0].date, '2026-11-24'));
check('总览累计时长正确', () => assert.equal(ov.totalMs, 327_000));
check('总览天数正确', () => assert.equal(ov.activeDays, ov.days.length));

const st = await stats();
check('getStats 带上累计字段', () => {
  assert.equal(st.totalMs, 327_000);
  assert.equal(st.activeDays, 2);
});

/* 12. 垃圾数据不应崩溃 */
now += 1000;
r = await add('abc', null);
check('非法区间被拒绝', () => assert.equal(r.ok, false));

console.log(results.join('\n'));
console.log(process.exitCode ? '\n有失败用例' : '\n全部通过');
