/*
 * 观看总览测试：在真实 Chrome 里打开 dev/preview.html，
 * 验证入口、总览数据渲染、返回。
 * 运行：node dev/test-overview.mjs <调试端口>
 */

import { setTimeout as sleep } from 'node:timers/promises';

const PORT = process.argv[2] || '9468';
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

const created = await (
  await fetch(`${BASE}/json/new?${PAGE}?theme=dark`, { method: 'PUT' })
).json();
const cdp = new CDP(created.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await sleep(900);

const isHidden = (id) =>
  evaluate(cdp, `document.getElementById('${id}').classList.contains('hidden')`);

/* 1. 初始：主界面可见，总览隐藏 */
const mainHidden0 = await isHidden('mainView');
check('初始显示主界面', () => {
  if (mainHidden0) throw new Error('主界面被隐藏');
});
const ovHidden0 = await isHidden('overviewView');
check('初始总览是隐藏的', () => {
  if (!ovHidden0) throw new Error('总览没有隐藏');
});

const sub = await evaluate(cdp, `document.getElementById('ovSub').textContent`);
check('入口显示累计时长', () => {
  if (!sub.includes('累计') || !sub.includes('天有记录')) throw new Error('实际: ' + sub);
});

/* 2. 点击进入总览 */
await evaluate(cdp, `document.getElementById('overviewBtn').click()`);
await sleep(600);

const mainHidden1 = await isHidden('mainView');
check('点击后主界面隐藏', () => {
  if (!mainHidden1) throw new Error('主界面仍显示');
});
const ovHidden1 = await isHidden('overviewView');
check('总览已显示', () => {
  if (ovHidden1) throw new Error('总览仍隐藏');
});

const total = await evaluate(cdp, `document.getElementById('ovTotal').textContent`);
const meta = await evaluate(cdp, `document.getElementById('ovMeta').textContent`);
check('总览显示累计时长', () => {
  if (!total || total === '—') throw new Error('总计为空');
});
check('总览显示天数与日均', () => {
  if (!meta.includes('天有记录') || !meta.includes('日均')) throw new Error('实际: ' + meta);
});

const rows = await evaluate(cdp, `document.querySelectorAll('#ovList .day-row').length`);
check('总览列出每天记录', () => {
  if (rows < 2) throw new Error('实际行数 ' + rows);
});

const hasToday = await evaluate(cdp, `!!document.querySelector('#ovList .day-row.today')`);
check('列表第一项是今天', () => {
  if (!hasToday) throw new Error('没有今天的行');
});

const barsOk = await evaluate(
  cdp,
  `Array.from(document.querySelectorAll('#ovList .day-bar')).every((el) => parseFloat(el.style.width) > 0)`
);
check('每行都有时长比例条', () => {
  if (!barsOk) throw new Error('有柱条宽度为 0');
});

/* 3. Esc 返回 */
await evaluate(cdp, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
await sleep(300);
const ovHidden2 = await isHidden('overviewView');
check('按 Esc 返回主界面', () => {
  if (!ovHidden2) throw new Error('总览没有关闭');
});

/* 4. 再次进入并用返回按钮退出 */
await evaluate(cdp, `document.getElementById('overviewBtn').click()`);
await sleep(500);
await evaluate(cdp, `document.getElementById('backBtn').click()`);
await sleep(300);
const ovHidden3 = await isHidden('overviewView');
check('返回按钮可用', () => {
  if (!ovHidden3) throw new Error('总览没有关闭');
});

cdp.close();
console.log(failures ? '\n有失败用例' : '\n全部通过');
process.exit(failures ? 1 : 0);
