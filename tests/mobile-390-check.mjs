// 390px 真实浏览器验证（CDP 驱动无头 Edge/Chrome）：加载真实 campus.css，断言失败即非零退出。
// 只打开校园修复测试页，不打开照片屏。
// 运行：node tests/mobile-390-check.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = pathToFileURL(path.join(root, 'tests/campus-fix-test.html')).href;
const TMP_ROOT = path.join(root, '.workbuddy', 'tmp');

// 只删除严格位于项目 .workbuddy/tmp 下、且不是该目录本身的本次运行子目录
function removeRunDir(dir) {
  try {
    const base = path.resolve(TMP_ROOT);
    const target = path.resolve(dir);
    if (target === base || !target.startsWith(base + path.sep)) return;
    fs.rmSync(target, { recursive: true, force: true });
  } catch (_) { /* 目录可能仍被占用 */ }
}

function findBrowser() {
  const candidates = [
    process.env.EDGE_PATH,
    process.env.CHROME_PATH,
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) || '';
}

const results = [];
const check = (name, cond, detail = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  return Boolean(cond);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

const EDGE = findBrowser();
if (!EDGE) {
  console.log('FAIL  未找到 Edge/Chrome 可执行文件（可用 EDGE_PATH 指定）');
  console.log('\nTotal 1 checks, 1 failures');
  process.exit(1);
}

const port = await freePort();
fs.mkdirSync(TMP_ROOT, { recursive: true });
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'campus-edge-390-'));
const child = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore'] });

async function listTargets() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      const list = await res.json();
      const page = list.find((x) => x.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page;
    } catch (_) { /* wait */ }
    await sleep(150);
  }
  throw new Error('devtools not ready');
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
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method) {
      const list = events.get(msg.method) || [];
      list.splice(0).forEach((fn) => fn(msg.params));
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const callId = ++id;
      pending.set(callId, { resolve, reject });
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  }
  function once(method, ms = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('event timeout ' + method)), ms);
      const list = events.get(method) || [];
      list.push((params) => { clearTimeout(timer); resolve(params); });
      events.set(method, list);
    });
  }
  return { send, once };
}

// 等页面自己的完成标记，不靠固定秒数；页面内部会自行重载（管理员用例），旧执行上下文消失后重试
async function waitDone(c, ms = 120000) {
  const start = Date.now();
  let last = '';
  while (Date.now() - start < ms) {
    try {
      const res = await c.send('Runtime.evaluate', {
        expression: `(() => ({
          done: document.documentElement.dataset.testDone || '',
          title: document.title || '',
          fail: /fail=(\\d+)/.test(document.title) ? Number(RegExp.$1) : null,
          errors: (window.__errors || []).slice(0, 3)
        }))()`,
        returnByValue: true
      });
      const v = res.result && res.result.value;
      if (v) {
        last = v.title + (v.errors && v.errors.length ? ' errors=' + v.errors.join(' | ') : '');
        if (v.done === '1' && v.fail !== null) return v;
      }
    } catch (_) { /* 页面正在重载 */ }
    await sleep(250);
  }
  throw new Error('页面未在时限内完成：' + last);
}

async function inspect(c, label) {
  const view = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const app = document.getElementById('campus-app');
      const html = document.documentElement;
      const body = document.body;
      const out = document.getElementById('out');
      const outStyle = out ? getComputedStyle(out) : null;
      return {
        title: document.title,
        innerWidth: window.innerWidth,
        htmlScroll: html.scrollWidth,
        bodyScroll: body.scrollWidth,
        appScroll: app ? app.scrollWidth : -1,
        appClient: app ? app.clientWidth : -1,
        bodyBg: getComputedStyle(body).backgroundColor,
        outPosition: outStyle ? outStyle.position : '',
        hasTeamSelect: Boolean(document.querySelector('.team-select')),
        hasReport: Boolean(document.body.textContent.includes('统计与导出')),
        errors: (window.__errors || []).slice(0, 3)
      };
    })()`,
    returnByValue: true
  });
  const v = view.result.value;
  check(label + ' 视口为 390', v.innerWidth === 390, String(v.innerWidth));
  check(label + ' 未出现脚本错误', v.errors.length === 0, v.errors.join(' | '));
  check(label + ' 加载了实际 campus.css', v.bodyBg === 'rgb(241, 244, 249)', v.bodyBg);
  check(label + ' 结果区不参与布局', v.outPosition === 'fixed', v.outPosition);
  check(label + ' 页面无横向溢出', v.htmlScroll <= 390 && v.bodyScroll <= 390 && v.appScroll <= 390,
    `html=${v.htmlScroll} body=${v.bodyScroll} app=${v.appScroll}`);
  check(label + ' 团队选择/报表可达', v.hasTeamSelect && v.hasReport, `select=${v.hasTeamSelect} report=${v.hasReport}`);
}

try {
  const pageTarget = await listTargets();
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  const c = cdp(ws);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });

  for (const scenario of ['teacher', 'admin']) {
    const loaded = c.once('Page.loadEventFired');
    await c.send('Page.navigate', { url: PAGE + '?scenario=' + scenario + '&mobile=' + Date.now() });
    await loaded;
    const done = await waitDone(c);
    check(scenario + ' 首次加载用例全部通过', done.fail === 0, done.title);
    await inspect(c, scenario + ' 首次加载');

    const reloaded = c.once('Page.loadEventFired');
    await c.send('Page.reload', { ignoreCache: true });
    await reloaded;
    const done2 = await waitDone(c);
    check(scenario + ' 忽略缓存重载用例全部通过', done2.fail === 0, done2.title);
    await inspect(c, scenario + ' 忽略缓存重载');
  }
  ws.close();
} catch (error) {
  check('390 浏览器测试进程', false, String(error.message || error));
} finally {
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(5000)
  ]);
  removeRunDir(profile);
}

const failures = results.filter((line) => line.startsWith('FAIL')).length;
console.log(results.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
