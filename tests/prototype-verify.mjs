// 原型实际打开验证：只操作本次非照片改动屏，不打开或测试照片屏。
// 每个断言都检查真实条件，任一失败退出非零。
// 运行：node tests/prototype-verify.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = pathToFileURL(path.join(root, 'deliverables/小事打卡-原型.html')).href + '?all=1';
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

const browser = findBrowser();
if (!browser) {
  console.log('FAIL  未找到 Edge/Chrome 可执行文件（可用 EDGE_PATH 指定）');
  console.log('\nTotal 1 checks, 1 failures');
  process.exit(1);
}

const port = await freePort();
fs.mkdirSync(TMP_ROOT, { recursive: true });
const profile = fs.mkdtempSync(path.join(TMP_ROOT, 'campus-prototype-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore'] });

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

let ws;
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
  const c = cdp(ws);
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });
  const loaded = c.once('Page.loadEventFired');
  await c.send('Page.navigate', { url: PAGE });
  await loaded;
  await sleep(1500);

  const result = await c.send('Runtime.evaluate', {
    expression: `(() => {
      const q = (s, r = document) => r.querySelector(s);
      const screen = (name) => q('[data-screen="' + name + '"]');
      const out = {};
      const hub = document.getElementById('changeHub');
      out.hubCount = hub ? hub.querySelectorAll('[data-jump]').length : 0;
      out.hubLabels = hub ? [...hub.querySelectorAll('[data-jump]')].map((b) => b.textContent) : [];

      const search = screen('学生团队搜索');
      const teamInput = search && q('input[aria-label="团队代号"]', search);
      const classInput = search && q('input[aria-label="班级代号"]', search);
      out.searchTeamMax = teamInput && teamInput.getAttribute('maxlength');
      out.searchTeamLen = teamInput && teamInput.value.length;
      out.searchClassMax = classInput && classInput.getAttribute('maxlength');
      out.searchClassLen = classInput && classInput.value.length;

      const teacher = screen('老师团队总览');
      const teacherSelect = teacher && q('[data-team-switch]', teacher);
      out.teacherSelect = Boolean(teacherSelect);
      out.teacherInitial = teacher ? {
        name: q('[data-team-name]', teacher).textContent,
        students: q('[data-team-stat="students"]', teacher).textContent,
        done: q('[data-team-stat="done"]', teacher).textContent,
        missing: q('[data-team-stat="missing"]', teacher).textContent,
        r1: q('[data-team-cell="r1-total"]', teacher).textContent,
        r1Done: q('[data-team-cell="r1-finished"]', teacher).textContent,
        missingTitle: q('[data-team-missing-title]', teacher).textContent,
        missingRows: teacher.querySelectorAll('[data-team-missing-list] .mrow').length
      } : null;
      if (teacherSelect) {
        teacherSelect.selectedIndex = teacherSelect.options.length - 1;
        teacherSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      out.teacher = teacher ? {
        name: q('[data-team-name]', teacher).textContent,
        students: q('[data-team-stat="students"]', teacher).textContent,
        done: q('[data-team-stat="done"]', teacher).textContent,
        rate: q('[data-team-stat="rate"]', teacher).textContent,
        missing: q('[data-team-stat="missing"]', teacher).textContent,
        code: q('[data-team-code]', teacher).textContent,
        r1: [q('[data-team-cell="r1-total"]', teacher).textContent, q('[data-team-cell="r1-finished"]', teacher).textContent, q('[data-team-cell="r1-left"]', teacher).textContent],
        r1Bar: q('[data-team-bar="r1-rate"]', teacher).style.width,
        r2: [q('[data-team-cell="r2-total"]', teacher).textContent, q('[data-team-cell="r2-finished"]', teacher).textContent, q('[data-team-cell="r2-left"]', teacher).textContent],
        r3: [q('[data-team-cell="r3-total"]', teacher).textContent, q('[data-team-cell="r3-finished"]', teacher).textContent, q('[data-team-cell="r3-left"]', teacher).textContent],
        missingTitle: q('[data-team-missing-title]', teacher).textContent,
        missingRows: teacher.querySelectorAll('[data-team-missing-list] .mrow').length,
        missingText: q('[data-team-missing-list]', teacher).textContent
      } : null;
      if (teacherSelect) {
        teacherSelect.selectedIndex = 0;
        teacherSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }

      const admin = screen('系统管理员团队统计');
      out.adminExists = Boolean(admin);
      out.adminInitial = admin ? {
        pill: Boolean(q('[data-student-pill]', admin)),
        students: q('[data-team-stat="students"]', admin).textContent,
        done: q('[data-team-stat="done"]', admin).textContent,
        rate: q('[data-team-stat="rate"]', admin).textContent,
        missing: q('[data-team-stat="missing"]', admin).textContent,
        total: q('[data-team-stat="total"]', admin).textContent,
        finished: q('[data-team-stat="finished"]', admin).textContent,
        left: q('[data-team-stat="left"]', admin).textContent
      } : null;
      const clear = admin && q('[data-act="clear-student"]', admin);
      if (clear) clear.click();
      out.adminCleared = admin ? {
        pill: Boolean(q('[data-student-pill]', admin)),
        students: q('[data-team-stat="students"]', admin).textContent,
        done: q('[data-team-stat="done"]', admin).textContent,
        rate: q('[data-team-stat="rate"]', admin).textContent,
        missing: q('[data-team-stat="missing"]', admin).textContent,
        total: q('[data-team-stat="total"]', admin).textContent,
        finished: q('[data-team-stat="finished"]', admin).textContent,
        left: q('[data-team-stat="left"]', admin).textContent
      } : null;
      const adminSelect = admin && q('[data-team-switch]', admin);
      if (adminSelect) {
        adminSelect.selectedIndex = adminSelect.options.length - 1;
        adminSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      out.admin = admin ? {
        name: q('[data-team-name]', admin).textContent,
        students: q('[data-team-stat="students"]', admin).textContent,
        done: q('[data-team-stat="done"]', admin).textContent,
        rate: q('[data-team-stat="rate"]', admin).textContent
      } : null;
      out.errorText = admin ? admin.textContent.includes('第 2 页读取失败') : false;
      out.pageText = admin ? admin.textContent.includes('12050') && admin.textContent.includes('2100') : false;

      const screensText = [...document.querySelectorAll('[data-screen]')].map((el) => el.textContent).join(' ');
      out.noHardDeleteText = !screensText.includes('永久清除由系统管理员');
      const deleteBtn = q('[data-screen="老师任务管理"] [data-act="delete-task"]');
      out.softDeleteLabel = deleteBtn ? deleteBtn.textContent : '';
      out.screens = document.querySelectorAll('[data-screen]').length;
      return out;
    })()`,
    returnByValue: true
  });
  const v = result.result.value;

  check('本次改动快捷区 5 项', v.hubCount === 5, String(v.hubCount) + ' ' + v.hubLabels.join(' / '));
  check('原型保留原有 12 屏并新增管理员团队屏', v.screens === 13, String(v.screens));
  check('团队搜索框允许 32 位且样例为 32 位', v.searchTeamMax === '32' && v.searchTeamLen === 32, `max=${v.searchTeamMax} len=${v.searchTeamLen}`);
  check('班级搜索框可定位且允许 32 位', v.searchClassMax === '32' && v.searchClassLen === 32, `max=${v.searchClassMax} len=${v.searchClassLen}`);

  check('教师初始屏为第一团队', v.teacherInitial && v.teacherInitial.name === '海棠校园团队' && v.teacherInitial.students === '42', v.teacherInitial ? v.teacherInitial.name + ' / ' + v.teacherInitial.students : 'no teacher');
  check('教师初始任务表与摘要一致', v.teacherInitial && v.teacherInitial.r1 === '168' && v.teacherInitial.r1Done === '145' && v.teacherInitial.missingTitle === '今日未打卡 · 6 人' && v.teacherInitial.missingRows === 6, v.teacherInitial ? v.teacherInitial.missingRows + ' 行' : 'no teacher');
  check('教师切换后名称同步', v.teacher && v.teacher.name === '海棠二队', v.teacher && v.teacher.name);
  check('教师切换后四张摘要卡同步', v.teacher && v.teacher.students === '30' && v.teacher.done === '27 / 30' && v.teacher.rate === '90.0%' && v.teacher.missing === '3', v.teacher ? [v.teacher.students, v.teacher.done, v.teacher.rate, v.teacher.missing].join(' | ') : 'no teacher');
  check('教师切换后团队代号同步', v.teacher && /^B2C3/.test(v.teacher.code || ''), v.teacher && v.teacher.code);
  check('教师切换后任务表三行同步', v.teacher && v.teacher.r1.join('/') === '120/108/12' && v.teacher.r2.join('/') === '30/27/3' && v.teacher.r3.join('/') === '8/7/1', v.teacher ? [v.teacher.r1.join('/'), v.teacher.r2.join('/'), v.teacher.r3.join('/')].join(' ') : 'no teacher');
  check('教师切换后进度条同步', v.teacher && v.teacher.r1Bar === '90%', v.teacher && v.teacher.r1Bar);
  check('教师切换后未打卡人数与名单同步', v.teacher && v.teacher.missingTitle === '今日未打卡 · 3 人' && v.teacher.missingRows === 3 && v.teacher.missingText.includes('赵同学') && !v.teacher.missingText.includes('李同学'), v.teacher ? v.teacher.missingTitle + ' / ' + v.teacher.missingRows + ' 行' : 'no teacher');

  check('管理员团队统计屏存在', v.adminExists);
  check('管理员初始标签与统计一致', v.adminInitial && v.adminInitial.pill && v.adminInitial.students === '1' && v.adminInitial.done === '1 / 1' && v.adminInitial.rate === '100.0%' && v.adminInitial.missing === '0', v.adminInitial ? v.adminInitial.students + ' / ' + v.adminInitial.done : 'no admin');
  check('管理员初始表格与筛选一致', v.adminInitial && v.adminInitial.total === '1' && v.adminInitial.finished === '1' && v.adminInitial.left === '0');
  check('清除筛选恢复全团队统计', v.adminCleared && !v.adminCleared.pill && v.adminCleared.students === '2' && v.adminCleared.done === '1 / 2' && v.adminCleared.rate === '50.0%' && v.adminCleared.missing === '1', v.adminCleared ? v.adminCleared.students + ' / ' + v.adminCleared.done : 'no admin');
  check('清除筛选同步表格', v.adminCleared && v.adminCleared.total === '2' && v.adminCleared.finished === '1' && v.adminCleared.left === '1');
  check('管理员切换团队后统计同步', v.admin && v.admin.name === '海棠二队' && v.admin.students === '1' && v.admin.done === '0 / 1' && v.admin.rate === '0.0%', v.admin ? v.admin.name + ' / ' + v.admin.students : 'no admin');
  check('取数错误态可见', v.errorText);
  check('完整分页数量文案可见', v.pageText);
  check('永久删除文案已关闭', v.noHardDeleteText && v.softDeleteLabel.includes('隐藏'), `text=${v.noHardDeleteText} btn=${v.softDeleteLabel}`);

  // 5 项快捷跳转逐个真实点击并确认目标进入视口
  const jumps = await c.send('Runtime.evaluate', {
    expression: `[...document.querySelectorAll('#changeHub [data-jump]')].map((b) => b.dataset.jump)`,
    returnByValue: true
  });
  const targets = jumps.result.value || [];
  check('快捷区目标数量为 5', targets.length === 5, targets.join(' / '));
  for (let i = 0; i < targets.length; i += 1) {
    const name = targets[i];
    const clicked = await c.send('Runtime.evaluate', {
      expression: `(() => { const b = document.querySelectorAll('#changeHub [data-jump]')[${i}]; if (!b) return false; b.click(); return true; })()`,
      returnByValue: true
    });
    await sleep(400);
    let rect = null;
    for (let n = 0; n < 30; n += 1) {
      await sleep(120);
      const pos = await c.send('Runtime.evaluate', {
        expression: `(() => { const el = document.querySelector('[data-screen="' + ${JSON.stringify(name)} + '"]'); if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, screen: true, h: window.innerHeight }; })()`,
        returnByValue: true
      });
      rect = pos.result.value;
      if (rect && rect.bottom > 80 && rect.top < rect.h - 80) break;
    }
    check('快捷跳转到达：' + name, Boolean(clicked.result.value) && Boolean(rect) && rect.top < rect.h && rect.bottom > 0, rect ? `top=${Math.round(rect.top)} bottom=${Math.round(rect.bottom)} h=${rect.h}` : 'no target');
  }

  // 原型管理员屏的真实交互：空团队、错误、确认/取消、学生转负责人待生效。
  await c.send('Runtime.evaluate', {
    expression: `(() => {
      const root = document.querySelector('[data-screen="系统管理员校园团队管理"]');
      root.querySelector('[data-proto-team-name]').value = '原型空团队';
      root.querySelector('[data-act="proto-create-team"]').click();
    })()`,
    returnByValue: true
  });
  const protoEmpty = await c.send('Runtime.evaluate', {
    expression: `(() => { const r = document.querySelector('[data-screen="系统管理员校园团队管理"]'); return { rows: r.querySelector('[data-proto-team-rows]').textContent, pending: r.querySelector('[data-proto-stat="pending"]').textContent }; })()`,
    returnByValue: true
  });
  check('原型可新建空团队并显示待指定负责人', /原型空团队/.test(protoEmpty.result.value.rows) && /待指定负责人/.test(protoEmpty.result.value.rows), protoEmpty.result.value.rows.slice(0, 60));

  await c.send('Runtime.evaluate', {
    expression: `(() => {
      const root = document.querySelector('[data-screen="系统管理员校园团队管理"]');
      root.querySelector('[data-proto-team-name]').value = '原型错误团队';
      root.querySelector('[data-proto-first-leader]').value = 'nobody@example.cn';
      root.querySelector('[data-act="proto-create-team"]').click();
    })()`,
    returnByValue: true
  });
  const protoError = await c.send('Runtime.evaluate', {
    expression: `(() => { const r = document.querySelector('[data-screen="系统管理员校园团队管理"]'); return { error: r.querySelector('[data-proto-create-error]').textContent, rows: r.querySelector('[data-proto-team-rows]').textContent }; })()`,
    returnByValue: true
  });
  check('原型账号不存在显示错误且不创建团队', protoError.result.value.error.includes('未找到该账号') && !protoError.result.value.rows.includes('原型错误团队'), protoError.result.value.error);

  await c.send('Runtime.evaluate', {
    expression: `(() => {
      const root = document.querySelector('[data-screen="系统管理员校园团队管理"]');
      root.querySelector('[data-proto-team-name]').value = '原型确认团队';
      root.querySelector('[data-proto-first-leader]').value = 'zhou@example.cn';
      root.querySelector('[data-act="proto-create-team"]').click();
    })()`,
    returnByValue: true
  });
  const protoConfirm = await c.send('Runtime.evaluate', {
    expression: `(() => { const r = document.querySelector('[data-screen="系统管理员校园团队管理"]'); return { hidden: r.querySelector('[data-proto-confirm]').hidden, text: r.querySelector('[data-proto-confirm-summary]').textContent, rows: r.querySelector('[data-proto-team-rows]').textContent }; })()`,
    returnByValue: true
  });
  check('原型确认页展示团队、账号、身份变化、次日生效和重新核对提示', !protoConfirm.result.value.hidden && protoConfirm.result.value.text.includes('原型确认团队') && protoConfirm.result.value.text.includes('周同学') && protoConfirm.result.value.text.includes('次日') && protoConfirm.result.value.text.includes('账号、关系或团队资料变化后需重新核对') && !protoConfirm.result.value.text.includes('确认版本') && !protoConfirm.result.value.rows.includes('原型确认团队'), protoConfirm.result.value.text.slice(0, 80));

  await c.send('Runtime.evaluate', {
    expression: `document.querySelector('[data-act="proto-cancel-grant"]').click()`,
    returnByValue: true
  });
  const protoCancelled = await c.send('Runtime.evaluate', {
    expression: `(() => { const r = document.querySelector('[data-screen="系统管理员校园团队管理"]'); return { hidden: r.querySelector('[data-proto-confirm]').hidden, rows: r.querySelector('[data-proto-team-rows]').textContent }; })()`,
    returnByValue: true
  });
  check('原型取消不写入团队', protoCancelled.result.value.hidden && !protoCancelled.result.value.rows.includes('原型确认团队'));

  await c.send('Runtime.evaluate', {
    expression: `(() => {
      const root = document.querySelector('[data-screen="系统管理员校园团队管理"]');
      root.querySelector('[data-act="proto-create-team"]').click();
      root.querySelector('[data-act="proto-confirm-grant"]').click();
    })()`,
    returnByValue: true
  });
  const protoSuccess = await c.send('Runtime.evaluate', {
    expression: `(() => { const r = document.querySelector('[data-screen="系统管理员校园团队管理"]'); return { rows: r.querySelector('[data-proto-team-rows]').textContent, toast: r.querySelector('[data-proto-toast]').textContent }; })()`,
    returnByValue: true
  });
  check('原型确认后写入并显示学生负责人次日生效', protoSuccess.result.value.rows.includes('原型确认团队') && protoSuccess.result.value.rows.includes('次日生效') && protoSuccess.result.value.toast.includes('已授权'), protoSuccess.result.value.rows.slice(0, 80) + ' / ' + protoSuccess.result.value.toast);
} catch (error) {
  check('原型验证进程', false, String(error.message || error));
} finally {
  try { if (ws) ws.close(); } catch (_) { /* ignore */ }
  child.kill();
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
  removeRunDir(profile);
}

const failures = results.filter((line) => line.startsWith('FAIL')).length;
console.log(results.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
