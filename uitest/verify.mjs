import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path'; import fs from 'node:fs';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
fs.rmSync('/tmp/vfy',{recursive:true,force:true}); fs.cpSync('/tmp/uishot','/tmp/vfy',{recursive:true});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/vfy/data',EXPORTS_DIR:'/tmp/vfy/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch(); const errs=[];

// board empty state
const d=await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
d.on('pageerror',e=>errs.push(e.message)); d.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
d.on('dialog', async x=>{ console.log('  [confirm]', x.message().slice(0,60)); await x.dismiss(); });
await d.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
await d.fill('#search','zzzznope'); await d.click('.viewBtn[data-view="board"]'); await d.waitForTimeout(250);
console.log('board empty state :', JSON.stringify((await d.locator('#boardView').innerText()).trim()));
await d.click('.viewBtn[data-view="list"]'); await d.fill('#search',''); await d.waitForTimeout(200);

// milestone row -> dialog, and the jump to filtered tasks
// Pick a milestone that actually has tasks; the first one may legitimately
// have none, in which case the jump button is correctly disabled.
const msIdx = await d.evaluate(() => {
  const rows=[...document.querySelectorAll('#msRows tr')];
  return rows.findIndex(r => !/^0\/0$/.test(r.lastElementChild.textContent.trim()));
});
console.log('milestone row with tasks: index', msIdx);
await d.locator('#msRows tr').nth(Math.max(0,msIdx)).click(); await d.waitForTimeout(300);
console.log('milestone dialog  :', await d.locator('#msDlg[open]').count()===1,
            '| title:', JSON.stringify(await d.locator('#msDlgTitle').innerText()),
            '| stats:', JSON.stringify((await d.locator('#msStats').innerText()).replace(/\n/g,' ')));
await d.screenshot({path:'shots/ms-dialog.png'});
const goLabel = await d.locator('#msGoTasks').innerText();
await d.click('#msGoTasks'); await d.waitForTimeout(500);
console.log('go-to-tasks       :', JSON.stringify(goLabel), '-> filterMilestone =',
            JSON.stringify(await d.locator('#filterMilestone').inputValue()),
            '| rows now', await d.locator('#taskRows tr').count());

// runway tap target on a phone
const m=await (await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true})).newPage();
await m.goto(base+'/',{waitUntil:'networkidle'});
console.log('runway hit area   :', JSON.stringify(await m.evaluate(()=>{
  const mk=document.querySelector('.runwayMark'); if(!mk) return 'none';
  const r=mk.getBoundingClientRect(); const cs=getComputedStyle(mk,'::after');
  const inset=(v)=>Math.abs(parseFloat(v)||0);
  return { visual:`${Math.round(r.width)}x${Math.round(r.height)}`,
           hit:`${Math.round(r.width+inset(cs.left)+inset(cs.right))}x${Math.round(r.height+inset(cs.top)+inset(cs.bottom))}` };
})));
console.log(errs.length?('JS ERRORS: '+errs.join(' | ')):'no JS errors');
await b.close(); c.kill('SIGKILL');
