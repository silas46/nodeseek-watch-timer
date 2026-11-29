/*
 * 主题切换测试：在真实 Chrome 里打开 dev/preview.html，
 * 验证默认主题、点击切换、以及切换后不会被后台旧值覆盖。
 * 运行：node dev/test-theme.mjs <调试端口>
 */

import { setTimeout as sleep } from 'node:timers/promises';

const PORT = process.argv[2] || '9465';
const BASE = `http://127.0.0.1:${PORT}`;
const PAGE = 'file:///D:/Deepseek%20Workspace/nodeseek-watch-timer/dev/preview.html';

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('websocket error')));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return p;
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (r.exceptionDetails) throw new Error('页面脚本异常: ' + JSON.stringify(r.exceptionDetails.exception));
  return r.result.value;
}

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log('  PASS  ' + name);
  } catch (e) {
    console.log('  FAIL  ' + name + ' -> ' + e.message);
    failures++;
  }
}

async function openPage(search) {
  const created = await (
    await fetch(`${BASE}/json/new?${PAGE}${search}`, { method: 'PUT' })
  ).json();
  const cdp = new CDP(created.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await sleep(900);
  return cdp;
}

const themeOf = (cdp) => evaluate(cdp, `document.documentElement.dataset.theme`);
const iconVisible = (cdp) =>
  evaluate(cdp, `getComputedStyle(document.querySelector('.icon-sun')).display`);

/* 1. 打开日间模式页面 */
let cdp = await openPage('?theme=light');
const t0 = await themeOf(cdp);
check('data-theme = light', () => {
  if (t0 !== 'light') throw new Error('实际 ' + t0);
});
const sunDisplay = await iconVisible(cdp);
check('日间模式显示月亮图标', () => {
  if (sunDisplay !== 'none') throw new Error('太阳图标仍然显示');
});

/* 2. 点击切换 */
await evaluate(cdp, `document.getElementById('theme').click()`);
await sleep(300);
const t1 = await themeOf(cdp);
check('点击后切到夜间模式', () => {
  if (t1 !== 'dark') throw new Error('实际 ' + t1);
});
const cached = await evaluate(cdp, `localStorage.getItem('nsTheme')`);
check('主题写入本地缓存', () => {
  if (cached !== 'dark') throw new Error('实际 ' + cached);
});

/* 3. 等过后台的 1 秒轮询，不能被旧值覆盖 */
await sleep(2000);
const t2 = await themeOf(cdp);
check('2 秒后仍是夜间模式（没有被旧值覆盖）', () => {
  if (t2 !== 'dark') throw new Error('实际 ' + t2);
});

/* 4. 再点一次切回日间 */
await evaluate(cdp, `document.getElementById('theme').click()`);
await sleep(1600);
const t3 = await themeOf(cdp);
check('再次点击切回日间模式', () => {
  if (t3 !== 'light') throw new Error('实际 ' + t3);
});

const bg = await evaluate(cdp, `getComputedStyle(document.body).backgroundColor`);
check('日间背景是浅色', () => {
  if (bg !== 'rgb(244, 245, 249)') throw new Error('实际 ' + bg);
});

cdp.close();

/* 5. 夜间模式默认值 */
cdp = await openPage('?theme=dark');
const d0 = await themeOf(cdp);
const dbg = await evaluate(cdp, `getComputedStyle(document.body).backgroundColor`);
check('夜间模式 data-theme = dark', () => {
  if (d0 !== 'dark') throw new Error('实际 ' + d0);
});
check('夜间背景是深色', () => {
  if (dbg !== 'rgb(22, 23, 27)') throw new Error('实际 ' + dbg);
});
cdp.close();

console.log(failures ? '\n有失败用例' : '\n全部通过');
process.exit(failures ? 1 : 0);
