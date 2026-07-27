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
const errs=[]; page.on('pageerror',e=>errs.push(e.message)); page.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
const alerts=[]; page.on('dialog',async d=>{alerts.push(d.message());await d.accept();});

await page.goto(base+'/',{waitUntil:'networkidle'});

// The reported bug: click a specific risk in "Open risks".
const riskBlock = page.locator('.attnBlock').filter({ hasText: 'Open risks' });
const firstRisk = riskBlock.locator('.attnRow').first();
const riskId = (await firstRisk.locator('.attnId').innerText()).trim();
const riskHref = await firstRisk.getAttribute('href');
console.log(`clicking risk ${riskId} -> href ${riskHref}`);
await firstRisk.click();
await page.waitForTimeout(700);
console.log('  risk dialog open :', await page.locator('#riskDlg[open]').count()===1);
console.log('  dialog title     :', JSON.stringify(await page.locator('#riskDlgTitle').innerText()));
console.log('  risk field filled:', JSON.stringify((await page.locator('#riskForm [name=risk]').inputValue()).slice(0,52)));
console.log('  url cleaned to   :', new URL(page.url()).pathname + new URL(page.url()).search);

// Escape, then the same for a task from "Blocked".
await page.keyboard.press('Escape'); await page.waitForTimeout(200);
await page.goto(base+'/',{waitUntil:'networkidle'});
const blocked = page.locator('.attnBlock').filter({ hasText: 'Blocked' }).locator('.attnRow').first();
const taskId = (await blocked.locator('.attnId').innerText()).trim();
await blocked.click(); await page.waitForTimeout(700);
console.log(`clicking blocked task ${taskId}`);
console.log('  task dialog open :', await page.locator('#taskDlg[open]').count()===1);
console.log('  dialog title     :', JSON.stringify(await page.locator('#taskDlgTitle').innerText()));

// A stale link must not break the page.
await page.keyboard.press('Escape'); await page.waitForTimeout(200);
await page.goto(base+'/p/afcea-mission-ready-ai?risk=R9999',{waitUntil:'networkidle'});
await page.waitForTimeout(500);
console.log('stale link alert   :', JSON.stringify(alerts[alerts.length-1] || '(none)'));
console.log('  page still usable:', await page.locator('#taskRows tr').count() > 0);

console.log(errs.length?('JS ERRORS: '+errs.join(' | ')):'no JS errors');
await b.close(); c.kill('SIGKILL');
