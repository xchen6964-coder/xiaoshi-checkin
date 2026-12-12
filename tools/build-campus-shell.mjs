import fs from 'node:fs';
import path from 'node:path';
const root=process.cwd();
const skill='C:/Users/18814/.workbuddy/skills/ui-editor/assets';
const out='deliverables/小事打卡校园版-手机适配项目空壳-20261212.html';
const get=p=>fs.readFileSync(p,'utf8');
let mock=get('tests/campus-fix-test.html').match(/<script>([\s\S]*?)<\/script>/)[1];
mock=mock.replace("const scenario = new URLSearchParams(location.search).get('scenario') || 'teacher';","const scenario = 'teacher';");
let app=get('campus.js').replace(/  boot\(\);\s*\}\)\(\);\s*$/,`  window.__DEMO_APP__={state,render,resolveIdentity,setInviteRenderer(fn){const old=renderInvites;renderInvites=fn;return old;}};
  (async()=>{await resolveIdentity();state.view=window.DEMO.view;state.team=state.teams.find(t=>t.id==='t-1')||null;
    if(window.DEMO.preview){state.accountsInput='张三\\n李思远';state.accountsDraft=[{name:'张三',login:'zs001',status:'ok'},{name:'李思远',login:'lsy001',status:'ok'}];}
    if(state.view==='submit-photo'){state.checkinItemId='item-1';state.checkinDate=today();}
    if(window.DEMO.edit){state.editPlan={};state.planItems=[{title:'阅读 20 分钟',deadline_time:'20:00',weekdays:[1,2,3,4,5,6,7]}];}
    await render();window.__demoReady=true;
  })();
})();`);
if(!app.includes('window.__demoReady'))throw new Error('Demo hook missing');
const runtime={css:get('campus.css'),mock,fixture:get('tools/campus-demo-fixture.js'),adapter:get('vendor/cloud-adapter.js'),pinyin:get('vendor/pinyin-initials.js'),app};
const screens=[
 ['admin','accounts','批量建号',true],['admin','directory','账号管理'],['admin','invites','邀请码管理'],['admin','teams','校园团队管理'],['admin','reports','打卡统计'],
 ['guest','login','账号登录'],['guest','register','账号注册'],['guest','forgot','重置密码'],
 ['student','dashboard','学生团队打卡'],['student','join','学生搜索加入'],['student','photos','学生打卡图片'],['student','submit-photo','学生上传打卡'],['student','password','修改密码'],
 ['teacher','dashboard','教师团队总览'],['teacher','classes','教师班级打卡'],['teacher','tasks','教师任务管理'],['teacher','teams','教师我的团队'],['teacher','reports','教师统计导出'],
 ['leader','dashboard','负责人团队打卡'],['leader','tasks','负责人任务管理'],['leader','teams','负责人团队设置'],['leader','reports','负责人统计导出']
].map(([role,view,title,preview],i)=>({id:'screen-'+i,role,view,title:'校园版 · '+title,preview:!!preview}));
const shortcutKeys=new Set(['admin:invites','admin:teams','admin:accounts','admin:directory','student:dashboard','teacher:dashboard','leader:dashboard','teacher:reports']);
const shortcuts=screens.filter(s=>shortcutKeys.has(s.role+':'+s.view));
let shell=get(path.join(skill,'shell.html')).replace('<title>空壳 · 原型</title>','<title>小事打卡校园版 · 项目空壳</title>').replace('<span class="brand">空壳 · 原型</span>','<span class="brand">小事打卡 · 项目空壳</span>');
const safeJson=o=>JSON.stringify(o).replaceAll('<','\\u003c');
const screenHtml=`<div class="no-drag project-shortcuts"><strong>本次改动</strong>${shortcuts.map(s=>`<button data-act="shell-jump" data-target="${s.id}">${s.title.replace('校园版 · ','')}</button>`).join('')}<span class="preview-label">屏宽</span><div class="preview-sizes" role="group" aria-label="手机预览宽度"><button data-act="shell-phone-width" data-width="320" aria-pressed="false">320</button><button data-act="shell-phone-width" data-width="360" aria-pressed="false">360</button><button data-act="shell-phone-width" data-width="390" aria-pressed="true" class="active">390</button><button data-act="shell-phone-width" data-width="430" aria-pressed="false">430</button></div><button data-act="shell-tools">收起工具</button></div>
${screens.map(s=>`<section class="phone" id="${s.id}" data-screen="${s.title}" data-group="${s.role}"><div class="phone-cap">${s.title}<button data-act="shell-open" data-target="${s.id}">打开</button></div><div class="frame"><iframe title="${s.title}" data-demo="${s.id}"></iframe></div></section>`).join('\n')}
<!-- @screens-manifest:begin --><script id="ue-screens">window.__SCREENS__=${safeJson(screens.map(s=>({title:s.title,group:s.role})))};</script><!-- @screens-manifest:end -->
<style>.project-shortcuts{width:100%;display:flex;flex-wrap:wrap;gap:6px;align-items:center}.project-shortcuts button,.phone-cap button{border:1px solid #dce4e9;background:#fff;border-radius:8px;padding:6px 9px;cursor:pointer;font:inherit}.project-shortcuts .preview-sizes{display:inline-flex;gap:3px}.project-shortcuts .preview-sizes button{padding:4px 7px;font-size:12px}.project-shortcuts .preview-sizes button.active{background:#e8f6f2;border-color:#83bfb4}.preview-label{font-size:12px}.phone{width:var(--phone-preview-width,390px)}.frame{width:var(--phone-preview-width,390px);height:760px}.frame iframe{width:100%;height:100%;border:0;background:#f4f6f8}.phone-cap{justify-content:space-between}.phone-cap button{padding:4px 8px;font-size:12px}.stage{padding-top:104px;gap:24px}.project-shortcuts{position:absolute;left:26px;right:26px;top:18px;width:calc(100% - 52px)}.toolbar.tools-hidden{display:none}.ue-one-on .phone .frame{height:calc(100vh - 150px);min-height:600px}.ue-one-on .project-shortcuts{position:fixed;z-index:9200;top:58px;left:16px;right:16px;width:auto;background:#f5f7fb;padding:8px;border-radius:10px}.ue-one-on .phone{margin-top:80px}</style>
<script>
(function(){const runtime=${safeJson(runtime)},screens=${safeJson(screens)};
function tag(code){return '<scr'+'ipt>'+code+'</scr'+'ipt>';}
function html(s){return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="connect-src &#39;none&#39;; img-src data: blob:; font-src &#39;none&#39;;"><style>'+runtime.css+'</style></head><body><main id="campus-app" class="campus-app"></main><div id="campus-toast" class="toast" role="status" hidden></div>'+tag('window.DEMO='+JSON.stringify(s)+';')+tag(runtime.mock)+tag(runtime.fixture)+tag('window.APP_CONFIG={supabaseUrl:"https://example.invalid",supabaseKey:"demo"};')+tag(runtime.adapter)+tag(runtime.pinyin)+tag(runtime.app)+'</body></html>';}
function mount(s){const f=document.querySelector('[data-demo="'+s.id+'"]');if(!f.srcdoc)f.srcdoc=html(s);}
window.__PROJECT_SCREENS__=screens;
window.__PROJECT_MOUNT__=mount;
screens.forEach(mount);
document.addEventListener('click',e=>{const b=e.target.closest('[data-act]');if(!b)return;const a=b.dataset.act;
if(a==='shell-jump'||a==='shell-open'){const s=screens.find(x=>x.id===b.dataset.target);mount(s);if(window.UIKit)UIKit.setSingle(true,document.getElementById(s.id));}
if(a==='shell-phone-width'){const width=Number(b.dataset.width);if([320,360,390,430].includes(width)){document.documentElement.style.setProperty('--phone-preview-width',width+'px');document.querySelectorAll('[data-act="shell-phone-width"]').forEach(x=>{const on=Number(x.dataset.width)===width;x.classList.toggle('active',on);x.setAttribute('aria-pressed',String(on));});}}
if(a==='shell-tools'){document.querySelector('.toolbar').classList.toggle('tools-hidden');b.textContent=document.querySelector('.tools-hidden')?'展开工具':'收起工具';}
});
window.addEventListener('load',()=>{let tries=0;const openFirst=()=>{if(window.UIKit){UIKit.setSingle(true,document.getElementById(screens[0].id));return;}if(++tries<40)setTimeout(openFirst,50);};openFirst();});
})();</script>`;
shell=shell.replace(/<!-- @screens:begin -->[\s\S]*?<!-- @screens:end -->/,'<!-- @screens:begin -->\n'+screenHtml+'\n<!-- @screens:end -->');
fs.writeFileSync(out,shell);
fs.mkdirSync('.workbuddy/tmp/ui-20261211',{recursive:true});
fs.writeFileSync('.workbuddy/tmp/ui-20261211/shell-manifest.json',JSON.stringify(screens,null,2));
console.log(JSON.stringify({file:out,screens:screens.length,bytes:Buffer.byteLength(shell),source:'current campus.js + campus.css; isolated in-memory data'}));
