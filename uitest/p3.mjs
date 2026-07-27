import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();

// P3.9 — runway tap targets on a phone
const m=await (await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true})).newPage();
await m.goto(base+'/',{waitUntil:'networkidle'});
console.log('runway marks (phone):', JSON.stringify(await m.evaluate(()=>{
  const marks=[...document.querySelectorAll('.runwayMark')];
  if(!marks.length) return 'none rendered';
  const r=marks[0].getBoundingClientRect();
  return { count:marks.length, w:Math.round(r.width), h:Math.round(r.height),
           meets44:(r.width>=44&&r.height>=44), meets24:(r.width>=24&&r.height>=24) };
})));

// P3.7/8 — clickability + action weight on desktop
const d=await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
await d.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
console.log('rows:', JSON.stringify(await d.evaluate(()=>{
  const cls=(sel)=>{const e=document.querySelector(sel);return e?e.className:'(none)';};
  const edit=document.querySelector('#taskRows .linkish');
  const del=[...document.querySelectorAll('#taskRows .linkish')].find(b=>b.textContent==='Delete');
  const gs=e=>e?getComputedStyle(e):null;
  return { wsRow:cls('#wsRows tr'), msRow:cls('#msRows tr'), riskRow:cls('#riskRows tr'),
           editSize:gs(edit)?.fontSize, delSize:gs(del)?.fontSize,
           editColor:gs(edit)?.color, delColor:gs(del)?.color };
}, null), null, 1));
await b.close(); c.kill('SIGKILL');
