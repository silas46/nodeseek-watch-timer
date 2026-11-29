/*
 * 由 popup.html 生成开发用的预览页，保证预览和真实弹窗结构完全一致。
 * 用法：node dev/build-previews.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const bodyMatch = html.match(/<body>([\s\S]*?)<script src="popup\.js"><\/script>/);
if (!bodyMatch) {
  console.error('无法从 popup.html 里提取 body');
  process.exit(1);
}
const body = bodyMatch[1].trim();

const headStyle = `
    <link rel="stylesheet" href="../popup.css" />
    <style>
      body {
        width: 340px;
      }
      /* 截图时关掉过渡动画，避免拍到主题切换的中间态 */
      * {
        transition: none !important;
      }
    </style>`;

const staticMock = `
    <script>
      (() => {
        const pad = (n) => (n < 10 ? '0' + n : String(n));
        const key = (d) =>
          d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

        const now = new Date();
        const values = [1_920_000, 4_560_000, 0, 2_700_000, 8_100_000, 3_300_000, 5_023_000];
        const week = [];
        for (let i = 6; i >= 0; i--) {
          const d = new Date(now);
          d.setDate(d.getDate() - i);
          week.push({ date: key(d), ms: values[6 - i] });
        }

        const todayKey = week[week.length - 1].date;
        const todayMs = week[week.length - 1].ms;
        const history = {};
        for (const d of week.slice(0, -1)) if (d.ms > 0) history[d.date] = d.ms;
        const overviewDays = week
          .filter((d) => d.ms > 0)
          .slice()
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        const totalMs = overviewDays.reduce((sum, d) => sum + d.ms, 0);

        const params = new URLSearchParams(location.search);
        const wantLight = location.hash === '#light' || params.get('theme') === 'light';
        let mockTheme = wantLight ? 'light' : 'dark';

        window.chrome = {
          runtime: {
            sendMessage: async (msg) => {
              if (msg.type === 'NS_GET_STATS') {
                return {
                  ok: true,
                  date: todayKey,
                  todayMs,
                  totalMs,
                  activeDays: overviewDays.length,
                  week: week.map((w) => ({ ...w })),
                  settings: { countInBackground: false, theme: mockTheme }
                };
              }
              if (msg.type === 'NS_GET_OVERVIEW') {
                return {
                  ok: true,
                  date: todayKey,
                  todayMs,
                  days: overviewDays.map((d) => ({ ...d })),
                  totalMs,
                  activeDays: overviewDays.length
                };
              }
              if (msg.type === 'NS_SET_SETTINGS' && msg.settings && msg.settings.theme) {
                mockTheme = msg.settings.theme;
              }
              return { ok: true };
            }
          },
          storage: {
            local: {
              get: async () => ({
                nsTracker: {
                  date: todayKey,
                  todayMs,
                  history,
                  settings: { countInBackground: false, theme: mockTheme }
                }
              })
            }
          },
          tabs: {
            query: async () => [{ id: 1 }],
            sendMessage: async () => ({ ok: true, tracked: true, visible: true, counting: true, pendingMs: 0 })
          }
        };
      })();
    </script>`;

const liveMock = `
    <script>
      (() => {
        const startedAt = Date.now();
        let committedMs = 0;
        let segStart = startedAt;

        const pad = (n) => (n < 10 ? '0' + n : String(n));
        const d = new Date();
        const today = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

        const week = [];
        for (let i = 6; i >= 0; i--) {
          const x = new Date();
          x.setDate(x.getDate() - i);
          week.push({
            date: x.getFullYear() + '-' + pad(x.getMonth() + 1) + '-' + pad(x.getDate()),
            ms: 0
          });
        }

        const commit = () => {
          const now = Date.now();
          while (now - segStart >= 5000) {
            segStart += 5000;
            committedMs += 5000;
          }
          return committedMs;
        };

        window.chrome = {
          runtime: {
            lastError: undefined,
            sendMessage: async (msg) => {
              if (msg.type === 'NS_GET_STATS') {
                const ms = commit();
                week[6].ms = ms;
                return {
                  ok: true,
                  date: today,
                  todayMs: ms,
                  totalMs: ms,
                  activeDays: ms > 0 ? 1 : 0,
                  week: week.map((w) => ({ ...w })),
                  settings: { countInBackground: false, theme: 'dark' }
                };
              }
              if (msg.type === 'NS_GET_OVERVIEW') {
                const ms = commit();
                return {
                  ok: true,
                  date: today,
                  todayMs: ms,
                  days: ms > 0 ? [{ date: today, ms }] : [],
                  totalMs: ms,
                  activeDays: ms > 0 ? 1 : 0
                };
              }
              return { ok: true };
            }
          },
          storage: {
            local: {
              get: async () => ({
                nsTracker: {
                  date: today,
                  todayMs: committedMs,
                  history: {},
                  settings: { theme: 'dark' }
                }
              })
            }
          },
          tabs: {
            query: async () => [{ id: 1 }],
            sendMessage: async () => ({
              ok: true,
              tracked: true,
              visible: true,
              counting: true,
              pendingMs: Date.now() - segStart
            })
          }
        };
      })();
    </script>`;

function page(title, mock, tail = '') {
  return `<!doctype html>
<!-- 由 dev/build-previews.mjs 生成，仅用于本地预览 / 截图，不参与打包 -->
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>${headStyle}${mock}
  </head>
  <body>
${body}
    <script src="../popup.js"></script>${tail}
  </body>
</html>
`;
}

const overviewTail = `
    <script>
      if (new URLSearchParams(location.search).get('view') === 'overview') {
        document.getElementById('overviewBtn').click();
      }
    </script>`;

fs.writeFileSync(path.join(here, 'preview.html'), page('popup preview', staticMock, overviewTail));
fs.writeFileSync(path.join(here, 'preview-live.html'), page('popup live preview', liveMock));
console.log('preview.html / preview-live.html 已生成');
