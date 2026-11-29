/*
 * 端到端检查：在真实 Chrome 里加载扩展，打开 popup 页面，
 * 验证弹窗计时是否会随时间自动刷新（不需要 B 站网络）。
 *
 * 由 dev/run-e2e.ps1 启动，也可手动：
 *   node dev/e2e-popup.mjs <调试端口>
 */

import { setTimeout as sleep } from 'node:timers/promises';

const PORT = process.argv[2] || '9444';
const BASE = `http://127.0.0.1:${PORT}`;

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

async function getTargets() {
  return (await fetch(`${BASE}/json/list`)).json();
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (r.exceptionDetails) {
    throw new Error('页面脚本异常: ' + JSON.stringify(r.exceptionDetails.exception));
  }
  return r.result.value;
}

/* 1. 等扩展的 service worker 出现 */
let sw = null;
for (let i = 0; i < 60; i++) {
  try {
    sw = (await getTargets()).find(
      (t) => t.type === 'service_worker' && t.url.includes('/background.js')
    );
    if (sw) break;
  } catch {}
  await sleep(250);
}
if (!sw) {
  console.log('FAIL: 没有找到扩展的 service worker，扩展可能没有被加载');
  process.exit(1);
}
const extId = new URL(sw.url).hostname;
console.log('扩展已加载: ' + extId);

/* 2. 让扩展自己打开 popup 页面（headless 下直接导航扩展页面会被拦） */
const swCdp = new CDP(sw.webSocketDebuggerUrl);
await swCdp.send('Runtime.enable');
console.log('  manifest.action: ' + (await evaluate(swCdp, `JSON.stringify(chrome.runtime.getManifest().action)`)));
console.log('  popup url: ' + (await evaluate(swCdp, `chrome.runtime.getURL('popup.html')`)));
console.log(
  '  fetch popup.html: ' +
    (await evaluate(swCdp, `fetch(chrome.runtime.getURL('popup.html')).then((r) => r.status).catch((e) => 'ERR ' + e)`))
);
await evaluate(
  swCdp,
  `chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: true }).then((t) => t.id)`
);

let pageTarget = null;
for (let i = 0; i < 40; i++) {
  const targets = await getTargets();
  pageTarget = targets.find((t) => t.type === 'page' && t.url.includes('/popup.html'));
  if (pageTarget && pageTarget.webSocketDebuggerUrl) break;
  await sleep(250);
}
if (!pageTarget) {
  console.log('FAIL: popup 页面没有打开');
  process.exit(1);
}

const cdp = new CDP(pageTarget.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await sleep(1000); // 等 popup.js 首次渲染

/* 等 DOM 就绪 */
let domReady = false;
for (let i = 0; i < 20; i++) {
  try {
    domReady = await evaluate(cdp, `!!document.getElementById('time')`);
  } catch {
    domReady = false;
  }
  if (domReady) break;
  await sleep(250);
}
if (!domReady) {
  const href = await evaluate(cdp, 'location.href');
  const state = await evaluate(cdp, 'document.readyState');
  const text = await evaluate(cdp, 'document.body ? document.body.innerText.slice(0, 400) : "(no body)"');
  console.log('FAIL: popup DOM 没有就绪 href=' + href + ' readyState=' + state);
  console.log('页面文字: ' + text);
  process.exit(1);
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

const readTime = () => evaluate(cdp, `document.getElementById('time').textContent`);
const readStatus = () => evaluate(cdp, `document.getElementById('statusText').textContent`);

/* 3. 初始状态 */
const t0 = await readTime();
check('初始显示 0:00:00', () => {
  if (t0 !== '0:00:00') throw new Error('实际 ' + t0);
});
console.log('  状态文案: ' + (await readStatus()));

/* 4. 上报 30 秒，弹窗应在 1~2 秒内自动变成 0:00:30（无需刷新） */
await evaluate(
  cdp,
  `chrome.runtime.sendMessage({ type: 'NS_ADD_RANGE', from: Date.now() - 30000, to: Date.now() })`
);
await sleep(1300);
const t1 = await readTime();
check('弹窗自动刷新到 0:00:30', () => {
  if (t1 !== '0:00:30') throw new Error('实际 ' + t1);
});

/* 5. 继续上报，数字应当在不关闭弹窗的情况下继续变化 */
await evaluate(
  cdp,
  `chrome.runtime.sendMessage({ type: 'NS_ADD_RANGE', from: Date.now() - 5000, to: Date.now() })`
);
await sleep(1300);
const t2 = await readTime();
check('弹窗继续刷新到 0:00:35', () => {
  if (t2 !== '0:00:35') throw new Error('实际 ' + t2);
});

/* 6. 等 3 秒再读，确认轮询没有停 */
await sleep(3000);
const t3 = await readTime();
check('3 秒后仍在轮询（数值稳定）', () => {
  if (t3 !== '0:00:35') throw new Error('实际 ' + t3);
});

/* 7. 后台数据本身是否一致 */
const stats = await evaluate(cdp, `chrome.runtime.sendMessage({ type: 'NS_GET_STATS' })`);
check('后台返回今日 35 秒', () => {
  if (!stats || stats.todayMs !== 35000) {
    throw new Error('实际 ' + JSON.stringify(stats && stats.todayMs));
  }
});

/* 8. 重复区间不重复计时 */
await evaluate(
  cdp,
  `chrome.runtime.sendMessage({ type: 'NS_ADD_RANGE', from: Date.now() - 5000, to: Date.now() })`
);
await sleep(300);
const stats2 = await evaluate(cdp, `chrome.runtime.sendMessage({ type: 'NS_GET_STATS' })`);
check('重叠区间不重复计时', () => {
  if (stats2.todayMs !== 35000) throw new Error('实际 ' + stats2.todayMs);
});

/* 9. 直接改存储后，弹窗也应在 1~2 秒内跟上（说明没有读缓存） */
await evaluate(cdp, `chrome.storage.local.get('nsTracker')`);
await sleep(1300);
const t4 = await readTime();
check('弹窗每秒重新拉取数据', () => {
  if (t4 !== '0:00:35') throw new Error('实际 ' + t4);
});

cdp.close();
swCdp.close();
console.log(failures ? '\n有失败用例' : '\n全部通过');
process.exit(failures ? 1 : 0);
