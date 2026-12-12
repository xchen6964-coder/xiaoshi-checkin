import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const browser='C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const html=pathToFileURL(process.cwd()+'/deliverables/小事打卡校园版-手机适配项目空壳-20261212.html').href;
const tmpBase=path.resolve('.workbuddy/tmp');
fs.mkdirSync(tmpBase,{recursive:true});
const profile=fs.mkdtempSync(path.join(tmpBase,'campus-editor-check-'));
if(path.dirname(profile)!==tmpBase)throw new Error('验收临时目录越界');
if(!fs.existsSync(browser)||!fs.existsSync(profile))throw new Error('Edge 或既有隔离配置目录不存在');
const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const proc=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--disable-extensions','--disable-background-networking','--remote-debugging-port='+port,'--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let ws;
try{
 let target;
 for(let i=0;i<100&&!target;i++){
  try{target=(await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page');}catch{}
  if(!target)await sleep(100);
 }
 if(!target)throw new Error('DevTools 未就绪');
 ws=new WebSocket(target.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
 let id=0;const pending=new Map(),errors=[];
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push(m.params.args.map(x=>x.value||x.description||'').join(' '));});
 const send=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});ws.send(JSON.stringify({id:n,method,params}));});
 const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;};
 const clickAt=async expression=>{const p=await evaluate(expression);if(!p||!Number.isFinite(p.x)||!Number.isFinite(p.y))throw new Error('没有找到可点击坐标：'+expression);await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x,y:p.y});await send('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x,y:p.y,button:'left',clickCount:1});};
 const key=async(code,keyName,modifiers)=>{await send('Input.dispatchKeyEvent',{type:'keyDown',key:keyName,code,windowsVirtualKeyCode:code==='KeyZ'?90:code==='KeyY'?89:0,modifiers:modifiers||0});await send('Input.dispatchKeyEvent',{type:'keyUp',key:keyName,code,windowsVirtualKeyCode:code==='KeyZ'?90:code==='KeyY'?89:0,modifiers:modifiers||0});};
 const checks=[];
 const check=(name,ok,detail)=>{checks.push({name,ok,detail});console.log((ok?'PASS ':'FAIL ')+name+(detail===undefined?'':' '+JSON.stringify(detail)))};
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});
 await send('Page.navigate',{url:html});await sleep(2300);
 const ready=await evaluate(`(()=>({ready:[...document.querySelectorAll('iframe')].filter(f=>f.contentWindow.__demoReady).length,count:document.querySelectorAll('iframe').length,editing:window.__shell?.editing(),single:UIKit?.isSingleOn()}))()`);
 check('22 个页面和交互样例均加载',ready.count===22&&ready.ready===22&&ready.editing===false,ready);
 const before=await evaluate(`(()=>{const p=document.getElementById('screen-0'),w=p.querySelector('iframe').contentWindow;return {view:w.__DEMO_APP__?.state.view,role:w.__DEMO_APP__?.state.accountsRole,action:w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]')?.dataset.act,caption:w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]')?.textContent.trim()}})()`);
 check('批量建号页存在角色切换按钮',before.view==='accounts'&&before.action==='accounts-role',before);
 await evaluate(`UIKit.setSingle(true,document.getElementById('screen-0'))`);
 await clickAt(`(()=>{const r=document.getElementById('btnEdit').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
 await sleep(3000);
 const editOn=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow;return {editing:window.__shell.editing(),editable:w.document.querySelector('.campus-app').getAttribute('contenteditable'),rootEditable:w.document.querySelector('.campus-app').isContentEditable}})()`);
 check('改文字模式已进入手机页面编辑上下文',editOn.editing&&editOn.editable==='true'&&editOn.rootEditable,editOn);
 const editClickProbe=await evaluate(`(()=>{const f=document.querySelector('#screen-0 iframe'),w=f.contentWindow,b=f.contentDocument.querySelector('[data-act="accounts-role"][data-role="teacher"]'),ir=f.getBoundingClientRect(),br=b.getBoundingClientRect(),sx=ir.width/f.clientWidth,sy=ir.height/f.clientHeight,x=ir.left+(br.left+br.width/2)*sx,y=ir.top+(br.top+br.height/2)*sy;w.addEventListener('click',e=>w.__lastFrameClick=e.target?.textContent||e.target?.tagName,true);return {x,y,button:{left:br.left,top:br.top,width:br.width,height:br.height},iframe:{left:ir.left,top:ir.top,width:ir.width,height:ir.height},hit:document.elementFromPoint(x,y)?.outerHTML?.slice(0,180),screen:UIKit.currentScreen()?.id}})()`);
 await clickAt(`(${JSON.stringify(editClickProbe)})`);
 const blocked=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow,b=w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]');return {role:w.__DEMO_APP__.state.accountsRole,pressed:b?.getAttribute('aria-pressed'),teacherButtonStillThere:!!b,lastClick:w.__lastFrameClick}})()`);
 check('实际点按角色按钮只进入文字编辑，不触发页面操作',blocked.pressed==='false'&&blocked.teacherButtonStillThere&&String(blocked.lastClick||'').includes('教师'),{editClickProbe,...blocked});
 const editText=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow,b=w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]');return {old:b.textContent,pressed:b.getAttribute('aria-pressed')}})()`);
 await send('Input.insertText',{text:'X'});await sleep(500);
 const typed=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow,b=w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]');return {text:b.textContent,pressed:b.getAttribute('aria-pressed'),role:w.__DEMO_APP__.state.accountsRole}})()`);
 await key('KeyZ','z',2);await sleep(50);
 const undone=await evaluate(`document.querySelector('#screen-0 iframe').contentDocument.querySelector('[data-act="accounts-role"][data-role="teacher"]').textContent`);
 await key('KeyY','y',2);await sleep(50);
 const redone=await evaluate(`document.querySelector('#screen-0 iframe').contentDocument.querySelector('[data-act="accounts-role"][data-role="teacher"]').textContent`);
 const undo={old:editText.old,edited:typed.text,undone,redone,pressed:typed.pressed,role:typed.role};
 check('编辑态文字支持撤销与重做',undo.edited==='教X师'&&undo.undone===undo.old&&undo.redone===undo.edited&&undo.pressed==='false',undo);
 await clickAt(`(()=>{const r=document.getElementById('btnEdit').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
 const editOff=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow;return {editing:window.__shell.editing(),editable:w.document.querySelector('.campus-app').getAttribute('contenteditable')}})()`);
 check('退出改文字模式恢复原界面状态',!editOff.editing&&editOff.editable===null,editOff);
 await sleep(3000);
 await clickAt(`(()=>{const f=document.querySelector('#screen-0 iframe'),b=f.contentDocument.querySelector('[data-act="accounts-role"][data-role="teacher"]'),ir=f.getBoundingClientRect(),br=b.getBoundingClientRect(),sx=ir.width/f.clientWidth,sy=ir.height/f.clientHeight;return {x:ir.left+(br.left+br.width/2)*sx,y:ir.top+(br.top+br.height/2)*sy}})()`);
 const after=await evaluate(`(()=>{const w=document.querySelector('#screen-0 iframe').contentWindow,b=w.document.querySelector('[data-act="accounts-role"][data-role="teacher"]');return {role:w.__DEMO_APP__.state.accountsRole,pressed:b?.getAttribute('aria-pressed'),lastClick:w.__lastFrameClick}})()`);
 check('退出后按钮恢复正常交互',after.pressed==='true'&&after.lastClick!==undefined,after);
 check('控制台无异常',errors.length===0,errors.slice(0,5));
 fs.writeFileSync(path.join(tmpBase,'campus-editor-result.json'),JSON.stringify({checks,errors,finished:new Date().toISOString()},null,2));
 console.log('RESULT '+checks.filter(x=>x.ok).length+'/'+checks.length+' PASS');
 if(errors.length||checks.some(x=>!x.ok))process.exitCode=1;
}catch(e){console.error('FAIL '+(e.stack||e));process.exitCode=1;}
finally{if(ws)ws.close();proc.kill();await sleep(600);
 const cleanup=path.resolve(profile);
 if(path.dirname(cleanup)!==tmpBase)throw new Error('验收临时目录越界');
 try{fs.rmSync(cleanup,{recursive:true,force:true,maxRetries:5,retryDelay:200})}catch(e){console.log('验收临时配置保留：'+e.message)}
}
