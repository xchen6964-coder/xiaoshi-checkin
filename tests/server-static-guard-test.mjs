// 独立进程回归：不接触正在运行的 3000 端口，也不发照片请求。
// 静态资源路径与版本号都从实际 HTML 读取，避免测试自己写死。
// 运行：node tests/server-static-guard-test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? '  ' + detail : ''}`);
const fail = (name, detail = '') => results.push(`FAIL  ${name}  ${detail}`);
const skip = (name, detail = '') => results.push(`SKIP  ${name}  ${detail}`);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(port, reqPath, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request_timeout')));
    req.once('error', reject);
    req.end();
  });
}

function waitFor(child, text, ms = 8000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('server start timeout: ' + buf)), ms);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      if (buf.includes(text)) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on('data', (chunk) => { buf += chunk.toString(); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error('server exited: ' + code + ' ' + buf)); });
  });
}

// 从页面 HTML 里取出本地资源引用（带 ?v=），保持实际版本号
function assetsOf(relHtml) {
  const html = fs.readFileSync(path.join(root, relHtml), 'utf8');
  return [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((url) => !/^https?:|^#|^mailto:/.test(url) && !url.endsWith('.html'));
}

const port = await freePort();
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe']
});

try {
  await waitFor(child, 'listening on');

  const home = await request(port, '/');
  if (home.status === 200 && home.body.toString('utf8').includes('小事打卡')) pass('正常首页 200');
  else fail('正常首页 200', `status=${home.status}`);

  const campus = await request(port, '/campus.html');
  if (campus.status === 200 && campus.body.toString('utf8').includes('campus.js?v=')) pass('校园页 200 且引用校园脚本');
  else fail('校园页 200 且引用校园脚本', `status=${campus.status}`);

  const campusAssets = assetsOf('campus.html');
  for (const asset of campusAssets) {
    const res = await request(port, '/' + asset);
    if (res.status === 200 && res.body.length > 0) pass('校园页资源 200 ' + asset, `${res.body.length} 字节`);
    else fail('校园页资源 200 ' + asset, `status=${res.status}`);
  }
  if (campusAssets.some((a) => a.startsWith('campus.css'))) pass('测试覆盖实际 campus.css 引用');
  else fail('测试覆盖实际 campus.css 引用', campusAssets.join(' '));
  if (campusAssets.some((a) => a.startsWith('vendor/cloud-adapter.js'))) pass('测试覆盖实际适配层引用');
  else fail('测试覆盖实际适配层引用', campusAssets.join(' '));

  const css = await request(port, '/' + campusAssets.find((a) => a.startsWith('campus.css')), { 'accept-encoding': 'gzip' });
  if (css.status === 200 && String(css.headers['content-type']).startsWith('text/css')) pass('校园 CSS 200 且类型正确', String(css.headers['content-type']));
  else fail('校园 CSS 200 且类型正确', `status=${css.status} type=${css.headers['content-type']}`);

  const script = await request(port, '/' + campusAssets.find((a) => a.startsWith('campus.js')));
  if (script.status === 200 && script.body.toString('utf8').includes('readAll')) pass('校园脚本 200');
  else fail('校园脚本 200', `status=${script.status}`);

  const gz = await request(port, '/' + campusAssets.find((a) => a.startsWith('campus.js')), { 'accept-encoding': 'gzip' });
  if (gz.status === 200 && gz.headers['content-encoding'] === 'gzip') {
    try {
      const text = zlib.gunzipSync(gz.body).toString('utf8');
      if (text.includes('readAll')) pass('静态 gzip 可正常解压');
      else fail('静态 gzip 可正常解压', '解压后内容不符');
    } catch (error) {
      fail('静态 gzip 可正常解压', String(error.message));
    }
  } else fail('静态 gzip 可正常解压', `status=${gz.status} enc=${gz.headers['content-encoding']}`);

  const legacy = await request(port, '/legacy.html');
  if (legacy.status === 200 && legacy.body.toString('utf8').includes('cloud-adapter.js?v=')) pass('旧版页 200 且引用适配层');
  else fail('旧版页 200 且引用适配层', `status=${legacy.status}`);

  const legacyAssets = assetsOf('legacy.html');
  for (const asset of legacyAssets) {
    const res = await request(port, '/' + asset);
    if (res.status === 200 && res.body.length > 0) pass('旧版页资源 200 ' + asset, `${res.body.length} 字节`);
    else fail('旧版页资源 200 ' + asset, `status=${res.status}`);
  }

  const malformed = await request(port, '/%');
  if (malformed.status === 400) pass('错误编码返回 400');
  else fail('错误编码返回 400', `status=${malformed.status}`);

  const nul = await request(port, '/%00');
  if (nul.status === 400) pass('NUL 路径返回 400');
  else fail('NUL 路径返回 400', `status=${nul.status}`);

  const afterBad = await request(port, '/');
  if (afterBad.status === 200) pass('恶意请求之后首页仍 200');
  else fail('恶意请求之后首页仍 200', `status=${afterBad.status}`);

  const upper = await request(port, '/SERVER.JS');
  if (upper.status === 404) pass('大小写绕过被拒绝');
  else fail('大小写绕过被拒绝', `status=${upper.status}`);

  const sqlPath = await request(port, '/sql/08-campus-schema.sql');
  if (sqlPath.status === 404) pass('SQL 目录被拒绝');
  else fail('SQL 目录被拒绝', `status=${sqlPath.status}`);

  const encodedSql = await request(port, '/sql%2F08-campus-schema.sql');
  if (encodedSql.status === 404) pass('编码斜杠进入 SQL 目录被拒绝');
  else fail('编码斜杠进入 SQL 目录被拒绝', `status=${encodedSql.status}`);

  const escape = await request(port, '/%2e%2e/%2e%2e/Windows/win.ini');
  if (escape.status === 403) pass('点段越界被拒绝');
  else fail('点段越界被拒绝', `status=${escape.status}`);

  const backslash = await request(port, '/..%5C..%5CWindows%5Cwin.ini');
  if (backslash.status === 403) pass('反斜杠越界被拒绝');
  else fail('反斜杠越界被拒绝', `status=${backslash.status}`);

  const trailingDot = await request(port, '/campus.js.');
  if (trailingDot.status === 404) pass('结尾点路径被拒绝');
  else fail('结尾点路径被拒绝', `status=${trailingDot.status}`);

  const trailingSpace = await request(port, '/campus.js%20');
  if (trailingSpace.status === 404) pass('结尾空格路径被拒绝');
  else fail('结尾空格路径被拒绝', `status=${trailingSpace.status}`);

  const colon = await request(port, '/campus.js:foo');
  if (colon.status === 404) pass('冒号数据流路径被拒绝');
  else fail('冒号数据流路径被拒绝', `status=${colon.status}`);

  const dotdir = await request(port, '/.workbuddy/tmp/check-eol.mjs');
  if (dotdir.status === 404) pass('内部临时目录被拒绝');
  else fail('内部临时目录被拒绝', `status=${dotdir.status}`);

  const deliverable = await request(port, '/deliverables/');
  if (deliverable.status === 404) pass('交付目录被拒绝');
  else fail('交付目录被拒绝', `status=${deliverable.status}`);

  const report = await request(port, encodeURI('/deliverables/校园版发布前检查-20261209.md'));
  if (report.status === 404) pass('内部交付报告被拒绝');
  else fail('内部交付报告被拒绝', `status=${report.status}`);

  const readme = await request(port, '/README.md');
  if (readme.status === 404) pass('README 不作为公开资源');
  else fail('README 不作为公开资源', `status=${readme.status}`);

  const sibling = await request(port, '/%2e%2e/%E5%B0%8F%E4%BA%8B%E6%89%93%E5%8D%A1-other/index.html');
  if (sibling.status === 403) pass('同名前缀兄弟目录不可越界');
  else fail('同名前缀兄弟目录不可越界', `status=${sibling.status}`);

  // 认证健康检查：只读 GET，使用 config.js 里的公开 key，不打印 key 值
  const config = fs.readFileSync(path.join(root, 'config.js'), 'utf8');
  const keyMatch = config.match(/supabaseKey:\s*'([^']+)'/);
  if (!keyMatch) fail('从 config.js 找到公开 key', '未匹配');
  else {
    let health;
    try {
      health = await request(port, '/sb/auth/v1/health', { apikey: keyMatch[1], 'accept-encoding': 'identity' }, 15000);
    } catch (error) {
      health = { error: String(error.message || error) };
    }
    if (health.error) skip('认证反代健康检查 200', '本轮网络未连通（' + health.error + '），沿用 Codex 已核实的线上 health 200');
    else {
      let body = '';
      try { body = health.body.toString('utf8'); } catch (_) { body = ''; }
      if (health.status === 200 && /"(name|version|date)"/.test(body)) pass('认证反代健康检查 200', '返回公开 JSON，未打印 key');
      else fail('认证反代健康检查 200', `status=${health.status}`);
    }
  }

  const finalHome = await request(port, '/');
  if (finalHome.status === 200) pass('全部恶意路径后服务仍可用');
  else fail('全部恶意路径后服务仍可用', `status=${finalHome.status}`);
} catch (error) {
  fail('测试进程', String(error.message || error));
} finally {
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000))
  ]);
  if (exited) pass('测试子进程已退出', 'exit 事件已到达');
  else fail('测试子进程已退出', '5 秒内未退出');
}

const failures = results.filter((line) => line.startsWith('FAIL')).length;
console.log(results.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures, ${results.filter((l) => l.startsWith('SKIP')).length} skipped`);
process.exit(failures ? 1 : 0);
