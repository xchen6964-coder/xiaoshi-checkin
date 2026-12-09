/* 小事打卡 · 单端口服务：静态文件 + 同源反代 Supabase
 *
 * 为什么需要它：Supabase 的域名在国内移动网络下经常连不上（手机报 Failed to fetch），
 * 而本站域名是通的。于是让浏览器只跟本站说话，由这台服务器去访问 Supabase。
 *
 *   /            → 静态文件（index.html、app.js、vendor/…）
 *   /sb/xxx      → 转发到 https://<项目>.supabase.co/xxx
 *
 * 部署要求：监听 PORT、绑定 0.0.0.0（平台只暴露一个端口）。
 * 不引入任何 npm 依赖，只用 Node 内置模块。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const UPSTREAM = process.env.SUPABASE_HOST || 'mtkuieogemgpdvacphhs.supabase.co';
const ROOT = __dirname;
const upstreamAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 32 });

// 文本资源 gzip 缓存：手机流量慢的时候，400KB 的脚本压到 100KB 出头差别很大
const gzCache = new Map();
const TEXT_EXT = ['.html', '.js', '.css', '.json', '.svg', '.map'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
};

function proxy(req, res) {
  const target = req.url.slice(3) || '/'; // '/sb/auth/v1/health' → '/auth/v1/health'
  const headers = Object.assign({}, req.headers);
  delete headers.host;
  delete headers['content-length'];
  // 不让上游压缩：Node 这里只是原样转发，不解压。
  // 若透传 gzip，又删掉 content-encoding，浏览器会拿到一堆乱码（PostgREST 的 JSON 会挂）。
  delete headers['accept-encoding'];
  // 平台 Edge 会改写 Authorization 头，所以前端把 token 放在自定义头里带过来，这里还原。
  if (headers['x-sb-auth']) {
    headers.authorization = headers['x-sb-auth'];
    delete headers['x-sb-auth'];
  }
  headers.host = UPSTREAM;

  const upstream = https.request(
    { host: UPSTREAM, port: 443, path: target, method: req.method, headers: headers, agent: upstreamAgent },
    (ur) => {
      const h = Object.assign({}, ur.headers);
      delete h['content-length'];
      delete h['transfer-encoding'];
      // 签名链接 1 小时有效，让浏览器自己缓存一会儿，别每次刷墙都重下一遍照片
      if (req.method === 'GET' && target.startsWith('/storage/v1/')) {
        h['cache-control'] = 'private, max-age=1800';
      }
      res.writeHead(ur.statusCode || 502, h);
      ur.pipe(res);
    }
  );

  upstream.setTimeout(30000, () => upstream.destroy(new Error('upstream timeout')));
  upstream.on('error', (err) => {
    if (res.headersSent) return res.destroy(err);
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'proxy_failed', message: err.message }));
  });

  req.pipe(upstream);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

// 站点是公开的（拿到分享链接就能访问），这些目录/文件不该被下载：
// 建表脚本与文档、测试、发布标记、.git、内部临时目录与交付报告，以及 server.js 自己。
const BLOCKED_DIRS = ['sql', 'tests', 'docs', '.git', '.workbuddy', '.github', 'node_modules', 'deliverables', '原型回传'];
const BLOCKED_FILES = ['server.js', 'package.json', 'package-lock.json', 'agents.md', 'readme.md', '.gitignore'];

function serveStatic(req, res) {
  const raw = (req.url || '/').split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    return sendText(res, 400, 'bad request');
  }
  if (decoded.indexOf('\u0000') >= 0) return sendText(res, 400, 'bad request');

  // 统一分隔符后再判断，避免反斜杠和 Windows 大小写绕过屏蔽规则。
  decoded = decoded.replace(/\\/g, '/');
  if (decoded === '' || decoded === '/') decoded = '/index.html';
  if (decoded.charAt(0) !== '/') decoded = '/' + decoded;

  const segments = decoded.split('/').filter((seg) => seg !== '');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return sendText(res, 403, 'forbidden');
    // Windows 会吞掉结尾的点和空格，也会把冒号当数据流；这类路径直接拒绝。
    if (/[. ]$/.test(seg) || seg.indexOf(':') >= 0) return sendText(res, 404, 'not found');
  }
  if (segments.some((seg) => seg.charAt(0) === '.')) return sendText(res, 404, 'not found');

  const rel = segments.join('/');
  const lower = rel.toLowerCase();
  if (BLOCKED_FILES.indexOf(lower) >= 0 ||
      BLOCKED_DIRS.some((dir) => lower === dir || lower.indexOf(dir + '/') === 0)) {
    return sendText(res, 404, 'not found');
  }

  const full = path.resolve(ROOT, rel);
  const relative = path.relative(ROOT, full);
  if (!relative || relative === '..' || relative.indexOf('..' + path.sep) === 0 || path.isAbsolute(relative)) {
    return sendText(res, 403, 'forbidden');
  }
  const served = relative.split(path.sep).join('/').toLowerCase();
  if (BLOCKED_FILES.indexOf(served) >= 0 ||
      BLOCKED_DIRS.some((dir) => served === dir || served.indexOf(dir + '/') === 0)) {
    return sendText(res, 404, 'not found');
  }
  if (relative.split(path.sep).some((seg) => /[. ]$/.test(seg) || seg.indexOf(':') >= 0)) {
    return sendText(res, 404, 'not found');
  }

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return sendText(res, 404, 'not found');
    const ext = path.extname(full).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    // 页面一律 no-store：否则拿不到新的版本号，改了也看不到（踩过：手机还在跑旧版）。
    // 带 ?v= 的脚本和样式反过来要长缓存——版本号一变 URL 就变，浏览器自然会重下。
    const hasVer = /[?&]v=/.test(req.url || '');
    let cache;
    if (ext === '.html') cache = 'no-store';
    else if (ext === '.js' || ext === '.css') cache = hasVer ? 'public, max-age=604800' : 'public, max-age=3600';
    else cache = 'public, max-age=86400';

    const wantsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    if (wantsGzip && TEXT_EXT.indexOf(ext) >= 0) {
      let hit = gzCache.get(full);
      if (!hit || hit.mtime !== st.mtimeMs) {
        hit = { mtime: st.mtimeMs, data: zlib.gzipSync(fs.readFileSync(full), { level: 6 }) };
        gzCache.set(full, hit);
      }
      res.writeHead(200, {
        'content-type': type,
        'content-encoding': 'gzip',
        'cache-control': cache,
        'content-length': hit.data.length,
        vary: 'Accept-Encoding'
      });
      return res.end(hit.data);
    }

    res.writeHead(200, { 'content-type': type, 'cache-control': cache, 'content-length': st.size });
    fs.createReadStream(full).pipe(res);
  });
}

http
  .createServer((req, res) => {
    try {
      if (req.url && req.url.startsWith('/sb/')) return proxy(req, res);
      return serveStatic(req, res);
    } catch (error) {
      console.error('[server] request failed', error);
      if (!res.headersSent) return sendText(res, 400, 'bad request');
      return res.destroy();
    }
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log('[server] listening on ' + PORT + ', upstream=' + UPSTREAM);
  });
