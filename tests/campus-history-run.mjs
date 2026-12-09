// 历史统计页面运行器：打开 tests/campus-history-test.html，执行基线分段、CSV 与失败阻断检查。
// 运行：node tests/campus-history-run.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = pathToFileURL(path.join(root, 'tests/campus-history-test.html')).href + '?t=' + Date.now();
const TMP_ROOT = path.join(root, '.workbuddy', 'tmp');

function removeRunDir(dir) {
  try {
    const base = path.resolve(TMP_ROOT);
    const target = path.resolve(dir);
    if (target === base || !target.startsWith(base + path.sep)) return;
    fs.rmSync(target, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}
function findBrowser() {
  const candidates = [
    process.env.EDGE_PATH, process.env.CHROME_PATH,
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) || '';
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
function cdp(ws) {
  let id = 0;
  const pending = new Map();
  const events = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      const list = events.get(msg.method) || [];
      list.splice(0).forEach((fn) => fn(msg.params));
    }
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const callId = ++id;
        pending.set(callId, { resolve, reject });
        ws.send(JSON.stringify({ id: callId, method, params }));
      });
    },
    once(method, ms = 20000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('event timeout ' + method)), ms);
        const list = events.get(method) || [];
        list.push((params) => { clearTimeout(timer); resolve(params); });
        events.set(method, list);
      });
    }
  };
}

const browser = findBrowser();
if (!browser) {
  console.log('FAIL  未找到 Edge/Chrome 可执行文件（可用 EDGE_PATH 指定）');
  process.exit(1);
}
const port = await freePort();
fs.mkdirSync(TMP_ROOT, { recursive: true });
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'campus-history-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore'] });

let fail = 1;
try {
  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      target = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl) || null;
    } catch (_) { /* wait */ }
    if (!target) await sleep(150);
  }
  if (!target) throw new Error('devtools not ready');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  const c = cdp(ws);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });
  const loaded = c.once('Page.loadEventFired');
  await c.send('Page.navigate', { url: PAGE });
  await loaded;
  let out = null;
  for (let i = 0; i < 240; i += 1) {
    const res = await c.send('Runtime.evaluate', { expression: `(() => ({ done: document.documentElement.dataset.testDone || '', title: document.title, out: (document.getElementById('out')||{}).textContent || '' }))()`, returnByValue: true });
    const v = res.result && res.result.value;
    if (v && v.done === '1') { out = v; break; }
    await sleep(250);
  }
  if (!out) throw new Error('页面未在时限内完成');
  console.log(out.out.trim());
  console.log('--- ' + out.title + ' ---');
  fail = /fail=0/.test(out.title) ? 0 : 1;
  ws.close();
} catch (error) {
  console.log('FAIL  ' + String(error.message || error));
} finally {
  child.kill();
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
  removeRunDir(profile);
}
process.exit(fail);
