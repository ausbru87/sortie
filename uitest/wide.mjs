import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const ctx=await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
const page=await ctx.newPage();
const probe = () => page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.right > vw + 1 && r.width > 0) {
      if (el.tagName !== 'TABLE') continue;
      const sec = el.closest('section');
      const head = sec ? (sec.querySelector('h2')?.textContent || '?') : '?';
      const cs = getComputedStyle(el);
      out.push({ sel: `TABLE in "${head}"`, right: Math.round(r.right), w: Math.round(r.width),
                 display: cs.display, overflowX: cs.overflowX, parent: el.parentElement.id || el.parentElement.className || el.parentElement.tagName });
    }
  }
  out.sort((a,b)=>b.right-a.right);
  return { vw, docW: document.documentElement.scrollWidth, worst: out.slice(0,6) };
});
for (const [label, url] of [['home','/'],['project','/p/afcea-mission-ready-ai']]) {
  await page.goto(base+url,{waitUntil:'networkidle'});
  const r = await probe();
  console.log(`${label}: viewport ${r.vw}, document ${r.docW}`);
  r.worst.forEach(w=>console.log(`    ${w.sel.padEnd(30)} w=${w.w} display=${w.display} overflowX=${w.overflowX} parent=${w.parent}`));
}
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(300);
const r = await probe();
console.log(`dialog open: viewport ${r.vw}, document ${r.docW}`);
r.worst.forEach(w=>console.log(`    ${w.sel.padEnd(30)} w=${w.w} display=${w.display} overflowX=${w.overflowX} parent=${w.parent}`));
await b.close(); c.kill('SIGKILL');
