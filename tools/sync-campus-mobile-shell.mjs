// 将当前业务源码同步进已确认的手机空壳，保留原有编辑器与历史修改档案。
// 若用户又保存了新的页面改动，先回读落地，脚本不会静默丢掉改动。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'deliverables/小事打卡校园版-手机适配项目空壳-20261212.html');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const old = fs.readFileSync(file, 'utf8');
const begin = old.indexOf('(function(){const runtime=');
if (begin < 0) throw new Error('空壳运行脚本标记缺失');
const rs = old.indexOf('const runtime=', begin) + 'const runtime='.length;
const sep = old.indexOf(',screens=[', rs);
if (sep < 0) throw new Error('空壳页面清单缺失');
const runtime = JSON.parse(old.slice(rs, sep));
const ss = sep + ',screens='.length, se = old.indexOf('];', ss) + 1;
const screens = JSON.parse(old.slice(ss, se));
if (screens.length !== 22) throw new Error('页面清单应为 22 屏');
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'").replace(/&amp;/g, '&');
for (const tag of old.matchAll(/<iframe\b[^>]*\bdata-demo="[^"]+"[^>]*>/g)) {
  const attr = tag[0].match(/\bsrcdoc="([\s\S]*?)"/);
  if (!attr) continue;
  if (decode(attr[1]).includes('id="ue-frame-session"')) {
    throw new Error('空壳有新的用户保存内容，请先回读并落地这些修改，再同步源码。');
  }
}

const source = read('campus.js'), boot = /  boot\(\);\s*\}\)\(\);\s*$/;
if (!boot.test(source)) throw new Error('应用启动入口不符，停止同步');
const demoBoot = [
  '  window.__DEMO_APP__={state,render,resolveIdentity,setInviteRenderer(fn){const old=renderInvites;renderInvites=fn;return old;}};',
  "  (async()=>{await resolveIdentity();state.view=window.DEMO.view;state.team=state.teams.find(t=>t.id==='t-1')||null;",
  "    if(window.DEMO.preview){state.accountsInput='张三\\n李思远';state.accountsDraft=[{name:'张三',login:'zs001',status:'ok'},{name:'李思远',login:'lsy001',status:'ok'}];}",
  "    if(state.view==='submit-photo'){state.checkinItemId='item-1';state.checkinDate=today();}",
  "    if(window.DEMO.edit){state.editPlan={};state.planItems=[{title:'阅读 20 分钟',deadline_time:'20:00',weekdays:[1,2,3,4,5,6,7]}];}",
  '    await render();window.__demoReady=true;',
  '  })();',
  '})();'
].join('\n');
runtime.app = source.replace(boot, demoBoot);
runtime.css = read('campus.css');
runtime.fixture = read('tools/campus-demo-fixture.js');
runtime.adapter = read('vendor/cloud-adapter.js');
runtime.pinyin = read('vendor/pinyin-initials.js');
for (const name of ['app', 'mock', 'fixture', 'adapter', 'pinyin']) new vm.Script(runtime[name], { filename: name });
let next = old.slice(0, rs) + JSON.stringify(runtime).replace(/</g, '\\u003c') + old.slice(sep);
// 初始页面由当前源码生成，保存/导出时才嵌入用户修改的 iframe 快照。
let frames = 0;
next = next.replace(/<iframe\b[^>]*\bdata-demo="[^"]+"[^>]*>/g, tag => {
  frames += 1;
  return tag.replace(/\s+srcdoc="[\s\S]*?"/, '');
});
if (frames !== screens.length) throw new Error('iframe 数量与页面清单不符');
const hs = next.indexOf('function html(s){', next.indexOf('(function(){const runtime='));
const he = next.indexOf('function mount(s){', hs);
if (hs < 0 || he < 0) throw new Error('iframe 模板函数缺失');
const htmlFunction = [
  'function html(s){',
  "return '<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\"><meta http-equiv=\"Content-Security-Policy\" content=\"connect-src &#39;none&#39;; img-src data: blob:; font-src &#39;none&#39;;\"><style>'+runtime.css+'</style></head><body><main id=\"campus-app\" class=\"campus-app\"></main><div id=\"campus-toast\" class=\"toast\" role=\"status\" hidden></div>'+tag('window.DEMO='+JSON.stringify(s)+';')+tag(runtime.mock)+tag(runtime.fixture)+tag('window.APP_CONFIG={supabaseUrl:\"https://example.invalid\",supabaseKey:\"demo\"};')+tag(runtime.adapter)+tag(runtime.pinyin)+tag(runtime.app)+'</body></html>';",
  '}\n'
].join('\n');
next = next.slice(0, hs) + htmlFunction + next.slice(he);
// 交付时直接进入本次改动，完整页面仍保留在页面目录中。
const changedScreens = [
  { role: 'student', view: 'dashboard', label: '学生团队动态' },
  { role: 'student', view: 'photos', label: '学生打卡' }
].map(change => {
  const screen = screens.find(s => s.role === change.role && s.view === change.view);
  if (!screen) throw new Error('本次改动页面缺失：' + change.view);
  return { ...screen, label: change.label };
});
const shortcutRegion = /(<div class="no-drag project-shortcuts"><strong>本次改动<\/strong>)[\s\S]*?(<span class="preview-label">)/;
if (!shortcutRegion.test(next)) throw new Error('本次改动快捷区缺失');
next = next.replace(shortcutRegion, (_, start, end) => start + changedScreens.map(s =>
  `<button data-act="shell-jump" data-target="${s.id}">${s.label}</button>`
).join('') + end);
const defaultPage = /UIKit\.setSingle\(true,document\.getElementById\((?:screens\[0\]\.id|["']screen-\d+["'])\)\)/;
if (!defaultPage.test(next)) throw new Error('默认页面入口缺失');
next = next.replace(defaultPage, `UIKit.setSingle(true,document.getElementById(${JSON.stringify(changedScreens[0].id)}))`);
for (const part of next.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (!part[1].includes('application/json')) new vm.Script(part[2]);
}
for (const id of ['ue-kernel-js', 'ue-kernel-css', 'shell-js']) {
  const re = new RegExp('<(?:script|style) id="' + id + '">([\\s\\S]*?)<\\/(?:script|style)>');
  if (old.match(re)?.[1] !== next.match(re)?.[1]) throw new Error('编辑器代码意外变化：' + id);
}
const tmp = path.join(root, '.workbuddy/tmp');
fs.mkdirSync(tmp, { recursive: true });
const backup = path.join(tmp, 'campus-shell-sync-' + Date.now() + '.html');
fs.writeFileSync(backup, old, 'utf8');
fs.writeFileSync(file, next, 'utf8');
console.log(JSON.stringify({ file, frames, bytes: Buffer.byteLength(next), backup, source: 'campus.js + campus.css + in-memory demo' }));
