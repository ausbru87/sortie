import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(400);

console.log(JSON.stringify(await page.evaluate(()=>{
  const measure=(text,el)=>{const s=document.createElement('span');
    s.style.cssText='position:absolute;visibility:hidden;white-space:nowrap;font:'+getComputedStyle(el).font;
    s.textContent=text;document.body.append(s);const w=s.getBoundingClientRect().width;s.remove();return w;};
  const out={};
  for (const id of ['taskWs','taskMs']) {
    const sel=document.getElementById(id);
    const usable=sel.clientWidth-30;            // leave room for the chevron
    const over=[...sel.options].map(o=>({t:o.text,w:Math.round(measure(o.text,sel))}))
                               .filter(o=>o.w>usable);
    out[id]={ selectPx:Math.round(sel.clientWidth), usablePx:Math.round(usable),
              options:sel.options.length, truncated:over.length,
              worst:over.sort((a,b)=>b.w-a.w).slice(0,3) };
  }
  return out;
},null),null,1));

// Task-row actions
await page.keyboard.press('Escape'); await page.waitForTimeout(200);
console.log('row actions:', JSON.stringify(await page.evaluate(()=>{
  const row=document.querySelector('#taskRows tr');
  const btns=[...row.querySelectorAll('button')];
  return btns.map(x=>{const cs=getComputedStyle(x);const r=x.getBoundingClientRect();
    return {text:x.textContent,color:cs.color,fontSize:cs.fontSize,fontWeight:cs.fontWeight,
            w:Math.round(r.width),gapFromPrev:undefined};});
},null)));
await b.close(); c.kill('SIGKILL');
