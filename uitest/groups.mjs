import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path'; import fs from 'node:fs';
const ROOT=path.resolve('..');
fs.rmSync('/tmp/grp',{recursive:true,force:true}); fs.cpSync('/tmp/uishot','/tmp/grp',{recursive:true});
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/grp/data',EXPORTS_DIR:'/tmp/grp/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:1000}})).newPage();
const errs=[];page.on('pageerror',e=>errs.push(e.message));
let confirms=[];
page.on('dialog', async d => {
  confirms.push(d.message()); await d.accept();
});
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});

// 1. Create a workstream from inside the task dialog (inline field, not prompt)
await page.click('#addTask'); await page.waitForTimeout(400);
const before = await page.locator('#taskWs option').count();
await page.click('#taskWsNew'); await page.waitForTimeout(200);
await page.fill('#taskWsCreateName', 'Brand New Stream');
await page.click('#taskWsCreateOk'); await page.waitForTimeout(900);
const after = await page.locator('#taskWs option').count();
console.log(`  inline create: panel -> Create`);
console.log(`    options ${before} -> ${after} | auto-selected: ${JSON.stringify(await page.locator('#taskWs').inputValue())}`);
const selText = await page.locator('#taskWs option:checked').innerText();
console.log(`    selected label: ${JSON.stringify(selText)}`);
await page.keyboard.press('Escape'); await page.waitForTimeout(300);

// 2. Complete a workstream that still has open tasks
confirms=[];
await page.locator('#wsRows tr').filter({hasText:'WS2'}).first().click();
await page.waitForTimeout(400);
console.log(`  ws dialog stats: ${JSON.stringify((await page.locator('#wsStats').innerText()).replace(/\n/g,' '))}`);
console.log(`  button label   : ${JSON.stringify(await page.locator('#wsComplete').innerText())}`);
await page.click('#wsComplete'); await page.waitForTimeout(1200);
console.log('  confirm:');
confirms[0].split('\n').filter(Boolean).forEach(l=>console.log('    | '+l));
console.log('  result :', JSON.stringify(confirms[1]?.replace(/\n+/g,' ').slice(0,90)));

// 3. Reopen
await page.locator('#wsRows tr').filter({hasText:'WS2'}).first().click();
await page.waitForTimeout(400);
console.log(`  after completing, button reads: ${JSON.stringify(await page.locator('#wsComplete').innerText())}`);
console.log(`  status shown in stats: ${(await page.locator('#wsStats').innerText()).includes('complete')}`);
console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
