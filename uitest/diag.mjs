import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import net from 'node:net'; import path from 'node:path';
const ROOT = path.resolve('..');
const freePort = () => new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port = await freePort();
const child = spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:['ignore','ignore','ignore']});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const browser = await chromium.launch();
const page = await (await browser.newContext({viewport:{width:1440,height:900}})).newPage();
await page.goto(`${base}/p/afcea-mission-ready-ai`,{waitUntil:'networkidle'});
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(300);
console.log(JSON.stringify(await page.evaluate(() => {
  const g = (el,p) => getComputedStyle(el)[p];
  const dlg = document.querySelector('dialog[open]');
  const body = dlg.querySelector('.dlg-body');
  const row2 = dlg.querySelector('.field.row2');
  const head = dlg.querySelector('.subtaskHead');
  const txt  = dlg.querySelector('.subtaskText');
  return {
    dialogW: dlg.clientWidth,
    body:  { display:g(body,'display'), cols:g(body,'gridTemplateColumns'), minW:g(body,'minWidth'), scrollW:body.scrollWidth, clientW:body.clientWidth },
    row2:  row2 ? { cols:g(row2,'gridTemplateColumns'), scrollW:row2.scrollWidth, clientW:row2.clientWidth, h:row2.clientHeight } : null,
    head:  head ? { display:g(head,'display'), minW:g(head,'minWidth'), scrollW:head.scrollWidth, clientW:head.clientWidth } : null,
    text:  txt ? { flex:g(txt,'flex'), minW:g(txt,'minWidth'), w:txt.clientWidth, scrollW:txt.scrollWidth } : null,
  };
}, null), null, 1));
await browser.close(); child.kill('SIGKILL');
