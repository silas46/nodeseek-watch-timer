/*
 * 弹窗实时性测试：在真实 Chrome 里打开 dev/preview-live.html，
 * 模拟"后台每 5 秒提交一次"的节奏，验证秒数是否每秒都在走。
 * 运行：node dev/test-popup-live.mjs <调试端口>
 */

import { setTimeout as sleep } from 'node:timers/promises';

const PORT = process.argv[2] || '9460';
const BASE = `http://127.0.0.1:${PORT}`;
const PAGE = 'file:///D:/Deepseek%20Workspace/nodeseek-watch-timer/dev/preview-live.html';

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

const created = await (await fetch(`${BASE}/json/new?${PAGE}`, { method: 'PUT' })).json();
if (!created.webSocketDebuggerUrl) {
  console.log('FAIL: 无法打开预览页面');
  process.exit(1);
}

const cdp = new CDP(created.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await sleep(800);

const read = () => evaluate(cdp, `document.getElementById('time').textContent`);

const toSec = (text) => {
  const [h, m, s] = text.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};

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

/* 1. 秒针应该自己走 */
const t0 = await read();
await sleep(2200);
const t1 = await read();
await sleep(2200);
const t2 = await read();
console.log('  采样: ' + [t0, t1, t2].join('  ->  '));

check('无需刷新，2 秒后数字变大', () => {
  if (!(toSec(t1) > toSec(t0))) throw new Error(t1 + ' 没有大于 ' + t0);
});
check('继续变大（不是只动一次）', () => {
  if (!(toSec(t2) > toSec(t1))) throw new Error(t2 + ' 没有大于 ' + t1);
});
check('增长幅度接近真实时间', () => {
  const delta = toSec(t2) - toSec(t0);
  if (delta < 3 || delta > 7) throw new Error('4.4 秒内增长了 ' + delta + ' 秒');
});

/* 2. 后台/页面消息全部卡死时，不能瞬间停摆，也不能无限跑 */
await evaluate(
  cdp,
  `(() => {
     chrome.runtime.sendMessage = () => new Promise(() => {});
     chrome.tabs.query = () => new Promise(() => {});
     return true;
   })()`
);
await sleep(1200);
const t3 = await read();
check('消息卡住后，本地仍继续走秒', () => {
  if (!(toSec(t3) >= toSec(t2))) throw new Error(t3 + ' 小于 ' + t2);
});

await sleep(7000);
const t4 = await read();
check('消息长期卡住时不会无限增长', () => {
  if (toSec(t4) - toSec(t2) > 12) throw new Error('7 秒内多跑了 ' + (toSec(t4) - toSec(t2)) + ' 秒');
});

cdp.close();
console.log(failures ? '\n有失败用例' : '\n全部通过');
process.exit(failures ? 1 : 0);
