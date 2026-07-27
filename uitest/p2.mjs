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

// (a) filter to nothing, list view
await page.fill('#search','zzzzzznomatch');
await page.waitForTimeout(250);
console.log('LIST empty state  :', JSON.stringify((await page.locator('#taskRows').innerText()).trim().slice(0,80)));
await page.screenshot({path:'shots/empty-list.png', clip:{x:140,y:420,width:1160,height:180}});

// (b) same filter, board view
await page.click('.viewBtn[data-view="board"]');
await page.waitForTimeout(250);
const boardTxt = (await page.locator('#boardView').innerText()).replace(/\n+/g,' | ').slice(0,140);
console.log('BOARD empty state :', JSON.stringify(boardTxt));
await page.screenshot({path:'shots/empty-board.png', clip:{x:140,y:400,width:1160,height:240}});
await page.click('.viewBtn[data-view="list"]');
await page.fill('#search','');
await page.waitForTimeout(200);

// (c) select truncation in the dialog side column
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(350);
console.log(JSON.stringify(await page.evaluate(()=>{
  const out={};
  for (const id of ['taskWs','taskMs']) {
    const s=document.getElementById(id);
    const opt=s.options[s.selectedIndex];
    // Measure the option text against the select's usable width.
    const probe=document.createElement('span');
    probe.style.cssText='position:absolute;visibility:hidden;white-space:nowrap;'+
      'font:'+getComputedStyle(s).font;
    probe.textContent=opt.text; document.body.append(probe);
    out[id]={ text:opt.text, textPx:Math.round(probe.getBoundingClientRect().width),
              selectPx:Math.round(s.clientWidth), truncated: probe.getBoundingClientRect().width > s.clientWidth-28 };
    probe.remove();
  }
  return out;
},null),null,1));
await b.close(); c.kill('SIGKILL');
