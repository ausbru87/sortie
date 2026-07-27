import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:390,height:844},isMobile:true})).newPage();
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
console.log(JSON.stringify(await page.evaluate(()=>{
  // Real culprits: elements that overflow their own box AND do not clip it.
  const bad=[];
  for (const el of document.querySelectorAll('body *')) {
    const cs=getComputedStyle(el);
    if (cs.overflowX !== 'visible') continue;
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
      bad.push({ id: el.id || el.className || el.tagName, cw: el.clientWidth, sw: el.scrollWidth,
                 display: cs.display, tag: el.tagName });
    }
  }
  bad.sort((a,b)=>(b.sw-b.cw)-(a.sw-a.cw));
  return { doc: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth, bad: bad.slice(0,8) };
},null),null,1));
await b.close(); c.kill('SIGKILL');
