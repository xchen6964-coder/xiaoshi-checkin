import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const browser='C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const tmpBase=path.resolve('.workbuddy/tmp');
fs.mkdirSync(tmpBase,{recursive:true});
const root=fs.mkdtempSync(path.join(tmpBase,'campus-mobile-shell-'));
if(path.dirname(root)!==tmpBase)throw new Error('验收目录越界');
if(!fs.existsSync(browser))throw new Error('未找到 Edge');
fs.mkdirSync(root,{recursive:true});
const profile=path.join(root,'edge-profile');
const port=await new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const p=server.address().port;server.close(()=>resolve(p));});});
const proc=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--disable-extensions','--disable-background-networking','--remote-debugging-port='+port,'--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let ws;
try{
 let target;for(let i=0;i<100&&!target;i++){try{target=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page');}catch{}if(!target)await pause(100);}
 if(!target)throw new Error('DevTools 未就绪');
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
 let id=0;const pending=new Map(),errors=[];
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id&&pending.has(m.id)){const {resolve,reject}=pending.get(m.id);pending.delete(m.id);m.error?reject(new Error(m.error.message)):resolve(m.result);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push(m.params.args.map(x=>x.value||x.description||'').join(' '));});
 const send=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
 const ev=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;};
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1400,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:pathToFileURL(path.resolve('deliverables/小事打卡校园版-手机适配项目空壳-20261212.html')).href});await pause(1200);
 const checks=[];const check=(name,ok,data)=>{checks.push({name,ok,data});console.log((ok?'PASS':'FAIL')+' '+name+(data===undefined?'':' '+JSON.stringify(data)));};
 const ready=await ev(`(()=>{const f=[...document.querySelectorAll('iframe')];return {count:f.length,ready:f.filter(x=>x.contentWindow.__demoReady).length,visible:[...document.querySelectorAll('.phone')].filter(x=>getComputedStyle(x).display!=='none').map(x=>x.id)}})()`);
 check('22 个页面加载完成',ready.count===22&&ready.ready===22,ready);
 check('默认打开本次批量建号页',ready.visible.length===1&&ready.visible.includes('screen-0'),ready.visible);
 for(const width of [320,360,390,430]){
  const rows=await ev(`(async()=>{const result=[];for(const s of window.__PROJECT_SCREENS__){document.documentElement.style.setProperty('--phone-preview-width','${width}px');const p=document.getElementById(s.id),f=p.querySelector('iframe');p.style.width='${width}px';p.querySelector('.frame').style.width='${width}px';UIKit.setSingle(true,p);await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));await new Promise(r=>setTimeout(r,25));const d=f.contentDocument;result.push({title:s.title,outer:p.getBoundingClientRect().width,client:d.documentElement.clientWidth,scroll:d.documentElement.scrollWidth,ready:!!f.contentWindow.__demoReady,error:!!d.querySelector('.section-error')});}return result;})()`);
  const overflow=rows.filter(x=>x.scroll>x.client);const fail=rows.filter(x=>!x.ready||x.error);
  check(width+'px 全部页面无横向溢出',rows.length===22&&!overflow.length&&!fail.length,{count:rows.length,overflow:overflow.map(x=>x.title),failed:fail.map(x=>({title:x.title,outer:x.outer,client:x.client,scroll:x.scroll,ready:x.ready,error:x.error}))});
 }
 const controls=await ev(`(()=>{const p=document.getElementById('screen-0');p.style.width='320px';p.querySelector('.frame').style.width='320px';UIKit.setSingle(true,p);const f=p.querySelector('iframe'),d=f.contentDocument,b=d.querySelector('.accounts-preview .btn'),bs=b&&getComputedStyle(b);const rows=[];for(let n=1;n<=3;n++){const r=d.createElement('div');r.className='member-row';r.style.width='100%';for(let i=0;i<n;i++){const x=d.createElement('span');x.textContent='测试'+i;r.appendChild(x)}d.body.appendChild(r);const cs=getComputedStyle(r);rows.push({count:n,display:cs.display,justify:cs.justifyContent,columns:cs.gridTemplateColumns,items:[...r.children].map(x=>({left:x.getBoundingClientRect().left,width:x.getBoundingClientRect().width})),left:r.getBoundingClientRect().left,right:r.getBoundingClientRect().right});r.remove()}return {active:UIKit.isSingleOn(),width:d.documentElement.clientWidth,scroll:d.documentElement.scrollWidth,input:getComputedStyle(d.querySelector('#account-names')).fontSize,touch:d.querySelector('.accounts-roles button').getBoundingClientRect().height,button:b?{display:bs.display,align:bs.alignItems,justify:bs.justifyContent,height:b.getBoundingClientRect().height,padTop:bs.paddingTop,padBottom:bs.paddingBottom}:null,rows,topbar:getComputedStyle(d.querySelector('.topbar')).position,overviewOpen:d.querySelector('.accounts-overview').open,account:!!d.querySelector('.account-menu summary')}})()`);
 check('按钮对齐、单/双/三项排布、分区叠层正常',controls.width>=300&&controls.width<=324&&controls.scroll<=controls.width&&controls.input==='16px'&&controls.touch>=44&&['flex','inline-flex'].includes(controls.button?.display)&&controls.button.align==='center'&&controls.button.justify==='center'&&controls.button.padTop===controls.button.padBottom&&controls.rows[0].justify==='center'&&controls.rows[1].justify==='space-between'&&controls.rows[2].display==='grid'&&controls.rows[2].items[1].left>controls.rows[2].items[0].left&&controls.rows[2].items[1].left+controls.rows[2].items[1].width<controls.rows[2].items[2].left&&controls.topbar==='sticky'&&!controls.overviewOpen&&controls.account,controls);
 const widthControl=await ev(`(()=>{document.querySelectorAll('.phone').forEach(x=>{x.style.width='';x.querySelector('.frame').style.width=''});document.querySelector('[data-act="shell-phone-width"][data-width="320"]').click();const p=document.getElementById('screen-8');return {width:parseFloat(getComputedStyle(p.querySelector('.frame')).width),active:[...document.querySelectorAll('[data-act="shell-phone-width"].active')].map(x=>x.dataset.width),root:document.documentElement.style.getPropertyValue('--phone-preview-width'),phoneStyle:p.style.width,frameStyle:p.querySelector('.frame').style.width}})()`);
 check('屏宽按钮可切换',widthControl.width===320&&widthControl.active.length===1&&widthControl.active[0]==='320',widthControl);
 const route=await ev(`(()=>{document.querySelector('[data-act="shell-jump"][data-target="screen-8"]').click();const p=document.getElementById('screen-8');return {student:getComputedStyle(p).display,one:UIKit.isSingleOn(),width:parseFloat(getComputedStyle(p.querySelector('.frame')).width),active:[...document.querySelectorAll('[data-act="shell-phone-width"].active')].map(x=>x.dataset.width)}})()`);
 check('快速预览可切页且屏宽按钮能切换',route.one&&route.student!=='none'&&route.width===320&&route.active[0]==='320',route);
 const asyncErr=await ev(`(()=>({exception:window.__errors||[],visible:[...document.querySelectorAll('iframe')].filter(f=>getComputedStyle(f.closest('.phone')).display!=='none').map(f=>f.contentDocument.querySelector('.section-error')?.textContent||'')}))()`);
 check('无未捕获异常或数据读取错误',errors.length===0&&asyncErr.visible.every(x=>!x),{errors,...asyncErr});
 for(const [width,screen,name] of [[390,'screen-8','student-390.png'],[320,'screen-0','accounts-320.png']]){
  await ev(`(()=>{document.querySelector('[data-act="shell-phone-width"][data-width="${width}"]').click();document.querySelector('[data-act="shell-jump"][data-target="${screen}"]').click()})()`);await pause(200);
  const shot=await send('Page.captureScreenshot',{format:'png',fromSurface:true});fs.writeFileSync(path.join(root,name),Buffer.from(shot.data,'base64'));
 }
 fs.writeFileSync(path.join(tmpBase,'campus-mobile-shell-result.json'),JSON.stringify({checks,errors,finished:new Date().toISOString()},null,2));
 console.log('SHOTS '+root);console.log('RESULT '+checks.filter(x=>x.ok).length+'/'+checks.length+' PASS');
 if(checks.some(x=>!x.ok))process.exitCode=1;
}catch(e){console.error('FAIL '+(e.stack||e));process.exitCode=1;}
finally{if(ws)ws.close();proc.kill();await pause(600);
 const cleanup=path.resolve(profile);
 if(path.dirname(cleanup)!==root||path.dirname(root)!==tmpBase)throw new Error('临时配置目录越界');
 try{fs.rmSync(cleanup,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch(e){console.log('验收临时配置保留：'+e.message)}
}
