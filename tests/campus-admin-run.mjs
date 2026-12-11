// 校园管理员页面实际浏览器验收：加载真实 campus.js + 假后端，驱动建团队、查账号、确认/取消、授权与邀请码校验。
// 运行：node tests/campus-admin-run.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = pathToFileURL(path.join(root, 'tests/campus-admin-test.html')).href + '?t=' + Date.now();
const TMP_ROOT = path.join(root, '.workbuddy', 'tmp');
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
fs.mkdirSync(TMP_ROOT, { recursive: true });
const port = await freePort();
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'campus-admin-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore'] });

let ws;
let c;
let fail = 1;
const screenshots = [];
async function ev(expression) {
  const result = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate failed');
  return result.result.value;
}
async function waitFor(expression, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const value = typeof expression === 'function' ? await expression() : await ev(expression);
      if (value) return true;
    } catch (_) { /* retry */ }
    await sleep(80);
  }
  return false;
}
async function click(sel) {
  return ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
}
async function setInput(sel, value) {
  return ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
}
async function setSelect(sel, value) {
  return ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
}
async function submit(form) {
  return ev(`(() => { const el = document.querySelector('form[data-form="${form}"]'); if (!el) return false; el.requestSubmit(); return true; })()`);
}
async function text() {
  return ev(`document.getElementById('campus-app').textContent`);
}
async function calls() {
  return ev(`window.__campusMock.calls()`);
}
async function shot(name) {
  const res = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(TMP_ROOT, name + '.png');
  fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
  screenshots.push(file);
}
async function hideToast() {
  await ev(`(() => { const t = document.getElementById('campus-toast'); if (t) t.hidden = true; })()`);
}
async function scrollTo(sel) {
  await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.scrollIntoView({ block: 'center' }); })()`);
  await sleep(120);
}
async function viewport(width, height) {
  await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
}

try {
  let page = null;
  for (let i = 0; i < 80 && !page; i += 1) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl) || null;
    } catch (_) { /* wait */ }
    if (!page) await sleep(150);
  }
  if (!page) throw new Error('devtools not ready');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  c = cdp(ws);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });
  const loaded = c.once('Page.loadEventFired');
  await c.send('Page.navigate', { url: PAGE });
  await loaded;
  await sleep(800);
  await viewport(390, 844);

  check('管理员页面启动到邀请码页', await waitFor(() => ev(`document.querySelector('.app-shell') && document.body.textContent.includes('邀请码管理')`)));

  // 无团队教师码：前端提示、清空隐藏值、不调后端。
  await setSelect('#invite_type', 'teacher');
  const teacherState = await ev(`(() => {
    const f = document.querySelector('.invite-team-field');
    const boxes = [...f.querySelectorAll('input[name="team_ids"]')];
    const w = document.querySelector('[data-invite-team-warning]');
    return { fieldHidden: f.classList.contains('hidden'), boxes: boxes.length, allEnabled: boxes.every(b => !b.disabled),
      warning: w ? !w.hidden : false, warningText: w ? w.textContent : '' };
  })()`);
  check('教师码显示团队多选区域，空团队时没有可选项', !teacherState.fieldHidden && teacherState.boxes === 0 && teacherState.allEnabled, JSON.stringify(teacherState));
  check('0 团队时显示新建团队引导', teacherState.warning && teacherState.warningText.includes('当前没有在用校园团队'), teacherState.warningText.slice(0, 60));
  await scrollTo('[data-invite-team-warning]');
  await shot('campus-admin-390-teacher-no-team');
  await submit('issue-invite');
  check('无团队提交被前端拦截并给中文提示', await waitFor(() => ev(`(document.querySelector('[data-invite-error]')||{}).textContent.includes('当前没有在用校园团队')`)));
  check('无团队提交没有调用后端', (await calls()).every((x) => x.name !== 'campus_issue_invite'));
  check('无团队报错保留教师选择', await ev(`document.getElementById('invite_type').value === 'teacher' && !document.querySelector('.invite-team-field').classList.contains('hidden')`));

  await setSelect('#invite_type', 'student');
  const studentState = await ev(`(() => {
    const f = document.querySelector('.invite-team-field');
    const boxes = [...f.querySelectorAll('input[name="team_ids"]')];
    return { hidden: f.classList.contains('hidden'), allDisabled: boxes.every(b => b.disabled), checked: boxes.filter(b => b.checked).length };
  })()`);
  check('切回学生码隐藏并清空团队多选', studentState.hidden && studentState.allDisabled && studentState.checked === 0, JSON.stringify(studentState));

  // 新建空团队。
  await click('[data-view="teams"]');
  check('进入校园团队管理页', await waitFor(() => ev(`document.body.textContent.includes('校园团队管理')`)));
  check('0 团队时显示待指定负责人和新建引导', (await text()).includes('待指定负责人') && (await text()).includes('还没有校园团队'));
  await shot('campus-admin-390-empty');

  await setInput('#admin_team_name', '空团队甲');
  await submit('admin-create-team');
  check('管理员可新建空团队并显示待指定负责人', await waitFor(() => ev(`document.body.textContent.includes('空团队甲') && document.body.textContent.includes('待指定负责人')`)));
  let c1 = await calls();
  const createEmpty = c1.filter((x) => x.name === 'campus_admin_create_team').pop();
  check('空团队创建请求负责人为空', Boolean(createEmpty) && createEmpty.params.p_leader_email === null, JSON.stringify(createEmpty && createEmpty.params));

  // 创建带学生负责人：先确认，再取消，不能写。
  await setInput('#admin_team_name', '转换团队');
  await setInput('#admin_first_leader', 'student@example.cn');
  await submit('admin-create-team');
  check('创建带负责人先进入确认页', await waitFor(() => ev(`!document.getElementById('admin-confirm').hidden && document.body.textContent.includes('确认新建团队并授权')`)));
  const confirmText = await text();
  check('确认页展示账号、团队、范围、身份变化、生效日期和重新核对提示', confirmText.includes('转换团队') && confirmText.includes('学生甲 · student@example.cn') && confirmText.includes('当前身份') && confirmText.includes('学生') && confirmText.includes('00:00 生效') && confirmText.includes('原团队和班级关系') && confirmText.includes('管理该团队的任务、班级、成员与统计') && confirmText.includes('账号、关系或团队资料变化后需重新核对') && !confirmText.includes('确认版本'), confirmText.slice(0, 160));
  check('确认前不写团队', (await calls()).filter((x) => x.name === 'campus_admin_create_team').length === 1);
  await hideToast();
  await scrollTo('#admin-confirm');
  await shot('campus-admin-390-confirm');
  await viewport(1280, 900);
  await scrollTo('#admin-confirm');
  await shot('campus-admin-desktop-confirm');
  await viewport(390, 844);
  await click('[data-act="admin-cancel-grant"]');
  check('取消后确认页关闭且不写', await waitFor(() => ev(`!document.getElementById('admin-confirm') || document.getElementById('admin-confirm').hidden`)) && (await calls()).filter((x) => x.name === 'campus_admin_create_team').length === 1);
  check('取消后保留草稿', await ev(`document.getElementById('admin_team_name').value === '转换团队' && document.getElementById('admin_first_leader').value === 'student@example.cn'`));
  await hideToast();
  await scrollTo('#admin-create-team');
  await shot('campus-admin-390-cancelled');

  // 再确认创建带学生负责人，次日生效。
  await submit('admin-create-team');
  await waitFor(() => ev(`!document.getElementById('admin-confirm').hidden`));
  await click('[data-act="admin-confirm-grant"]');
  check('确认后创建带负责人团队并显示次日生效', await waitFor(() => ev(`document.body.textContent.includes('转换团队') && document.body.textContent.includes('次日生效')`)));
  c1 = await calls();
  const createWithLeader = c1.filter((x) => x.name === 'campus_admin_create_team').pop();
  check('确认创建请求带负责人邮箱', Boolean(createWithLeader) && createWithLeader.params.p_leader_email === 'student@example.cn', JSON.stringify(createWithLeader && createWithLeader.params));
  check('确认创建请求带稳定 UID、profile 与确认指纹', Boolean(createWithLeader) && Boolean(createWithLeader.params.p_expected_auth_uid) && createWithLeader.params.p_expected_profile_id === 'p-s' && Boolean(createWithLeader.params.p_confirm_fingerprint), JSON.stringify(createWithLeader && createWithLeader.params));
  check('创建成功清空草稿', await ev(`document.getElementById('admin_team_name').value === '' && document.getElementById('admin_first_leader').value === ''`));
  await hideToast();
  await scrollTo('#admin-team-list');
  await shot('campus-admin-390-success-pending');

  // 已有空团队授权纯注册账号：确认前不写，确认后次日生效。
  await click('[data-act="admin-grant-team"]');
  await setSelect('#admin_grant_team', await ev(`document.querySelector('#admin_grant_team option[value]:not([value=""])').value`));
  await setInput('#admin_leader_account', 'pure@example.cn');
  await submit('admin-lookup-leader');
  check('已有团队授权先进入确认页', await waitFor(() => ev(`!document.getElementById('admin-confirm').hidden && document.body.textContent.includes('确认负责人授权')`)));
  const grantText = await text();
  check('授权确认页展示未登记身份和次日生效', grantText.includes('pure@example.cn') && grantText.includes('未登记校园身份') && grantText.includes('00:00 生效'), grantText.slice(0, 140));
  check('授权确认前不写', !(await calls()).some((x) => x.name === 'campus_admin_authorize_leader'));
  await click('[data-act="admin-confirm-grant"]');
  check('确认后写入授权并显示次日生效', await waitFor(() => ev(`document.body.textContent.includes('pure') && document.body.textContent.includes('次日生效')`)));
  check('授权请求带稳定 uid、预期 profile 与确认指纹', await ev(`(() => { const c = window.__campusMock.calls().filter(x => x.name === 'campus_admin_authorize_leader').pop(); return Boolean(c && c.params.p_expected_auth_uid && c.params.p_expected_profile_id === null && c.params.p_confirm_fingerprint); })()`));

  // 查不到账号：保留草稿，不写。
  await setSelect('#admin_grant_team', await ev(`document.querySelector('#admin_grant_team option[value]:not([value=""])').value`));
  await setInput('#admin_leader_account', 'unknown@example.cn');
  await submit('admin-lookup-leader');
  check('账号不存在给出明确提示', await waitFor(() => ev(`(document.querySelector('#admin-authorize-leader .error')||{}).textContent.includes('没有找到这个已注册账号')`)));
  check('账号不存在保留输入草稿', await ev(`document.getElementById('admin_leader_account').value === 'unknown@example.cn'`));
  check('账号不存在不写授权', !(await calls()).some((x) => x.name === 'campus_admin_authorize_leader' && x.params.p_email === 'unknown@example.cn'));
  await hideToast();
  await scrollTo('#admin-authorize-leader');
  await shot('campus-admin-390-error');

  // 已有其他在用团队：明确阻止。
  await setInput('#admin_leader_account', 'busy@example.cn');
  await submit('admin-lookup-leader');
  check('负责人已在其他团队时明确阻止', await waitFor(() => ev(`(document.querySelector('#admin-authorize-leader .error')||{}).textContent.includes('正在负责其他在用团队')`)));
  check('冲突时保留邮箱草稿', await ev(`document.getElementById('admin_leader_account').value === 'busy@example.cn'`));

  // 邀请码：教师码带团队，学生码 team_id 为空。
  await click('[data-view="invites"]');
  await waitFor(() => ev(`document.body.textContent.includes('创建邀请码')`));
  await setSelect('#invite_type', 'teacher');
  const firstTeam = await ev(`document.querySelector('[data-invite-teams] input[name="team_ids"]').value`);
  await click('[data-invite-teams] input[name="team_ids"]');
  await submit('issue-invite');
  check('教师邀请码成功生成', await waitFor(() => ev(`document.getElementById('campus-toast').textContent.includes('邀请码已生成')`)));
  let issue = (await calls()).filter((x) => x.name === 'campus_issue_invite').pop();
  check('教师码提交绑定团队数组', Boolean(issue) && issue.params.p_type === 'teacher' && issue.params.p_team_id === null && issue.params.p_team_ids?.length === 1 && issue.params.p_team_ids[0] === firstTeam, JSON.stringify(issue && issue.params));
  await setSelect('#invite_type', 'student');
  await submit('issue-invite');
  await waitFor(() => ev(`document.getElementById('campus-toast').textContent.includes('邀请码已生成')`));
  issue = (await calls()).filter((x) => x.name === 'campus_issue_invite').pop();
  check('学生码提交 team_id 为 null', Boolean(issue) && issue.params.p_type === 'student' && issue.params.p_team_id === null, JSON.stringify(issue && issue.params));

  // 390 布局与桌面布局实际检查。
  await click('[data-view="teams"]');
  await waitFor(() => ev(`document.body.textContent.includes('校园团队管理')`));
  const mobileLayout = await ev(`(() => {
    const grid = document.querySelector('.admin-grid');
    const app = document.getElementById('campus-app');
    return { cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length, scroll: document.documentElement.scrollWidth, inner: window.innerWidth,
      appScroll: app.scrollWidth, appClient: app.clientWidth, visible: Boolean(document.querySelector('#admin-create-team') && document.querySelector('#admin-authorize-leader')) };
  })()`);
  check('390 宽管理员页单列且无横向溢出', mobileLayout.cols === 1 && mobileLayout.scroll <= mobileLayout.inner + 1 && mobileLayout.visible, JSON.stringify(mobileLayout));
  await hideToast();
  await scrollTo('#admin-team-list');
  await shot('campus-admin-390-final');
  await viewport(1280, 900);
  await scrollTo('#admin-team-list');
  const desktopLayout = await ev(`(() => {
    const grid = document.querySelector('.admin-grid');
    const app = document.getElementById('campus-app');
    return { cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length, scroll: document.documentElement.scrollWidth, inner: window.innerWidth,
      visible: Boolean(document.querySelector('#admin-create-team') && document.querySelector('#admin-authorize-leader')) };
  })()`);
  check('桌面宽管理员页双列且无横向溢出', desktopLayout.cols === 2 && desktopLayout.scroll <= desktopLayout.inner + 1 && desktopLayout.visible, JSON.stringify(desktopLayout));
  await shot('campus-admin-desktop-final');
  fail = 0;
} catch (error) {
  check('浏览器验收进程', false, String(error && error.stack || error));
} finally {
  try { if (ws) ws.close(); } catch (_) { /* ignore */ }
  child.kill();
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
  try {
    const base = path.resolve(TMP_ROOT);
    const target = path.resolve(profile);
    if (target !== base && target.startsWith(base + path.sep)) fs.rmSync(target, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}

const failures = results.filter((x) => x.startsWith('FAIL')).length;
console.log(results.join('\n'));
if (screenshots.length) console.log('\nScreenshots:\n' + screenshots.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
