/*
 * 截图工具：用 CDP 按内容实际高度裁剪，避免底部留白。
 * 用法：node dev/capture-shots.mjs <调试端口>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = here;
const PORT = process.argv[2] || '9470';
const BASE = `http://127.0.0.1:${PORT}`;
const WIDTH = 340;

const PAGE = 'file:///D:/Deepseek%20Workspace/nodeseek-watch-timer/dev/preview.html';

const shots = [
  { file: 'preview.png', url: `${PAGE}?theme=dark` },
  { file: 'preview-light.png', url: `${PAGE}?theme=light` },
  { file: 'preview-overview.png', url: `${PAGE}?view=overview` }
];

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

for (const shot of shots) {
  const created = await (await fetch(`${BASE}/json/new?${shot.url}`, { method: 'PUT' })).json();
  const cdp = new CDP(created.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await sleep(900);

  const height = await evaluate(cdp, 'Math.ceil(document.body.getBoundingClientRect().height)');
  const png = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: WIDTH, height, scale: 2 }
  });

  fs.writeFileSync(path.join(outDir, shot.file), Buffer.from(png.data, 'base64'));
  console.log(`${shot.file}  ${WIDTH}x${height} @2x  ${Math.round(png.data.length * 0.75 / 1024)} KB`);

  cdp.close();
  await fetch(`${BASE}/json/close/${created.id}`).catch(() => {});
}
