import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path'; import fs from 'node:fs';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
fs.rmSync('/tmp/e2e',{recursive:true,force:true});
fs.cpSync('/tmp/uishot','/tmp/e2e',{recursive:true});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/e2e/data',EXPORTS_DIR:'/tmp/e2e/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:900}})).newPage();
const errs=[]; page.on('pageerror',e=>errs.push(e.message)); page.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
page.on('dialog', async d => { console.log('  [dialog]', d.message().split('\n')[0].slice(0,90)); await d.accept(); });

await page.goto(`${base}/p/afcea-mission-ready-ai`,{waitUntil:'networkidle'});
const before = await page.locator('#taskRows tr').count();

// Open a task and use the move control exactly as a user would.
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(300);
await page.screenshot({ path:'shots/desktop-dialog-move.png' });
const targets = await page.locator('#taskMoveTarget option').allTextContents();
console.log('  move targets offered:', targets);
await page.selectOption('#taskMoveTarget', { index: 0 });
await page.click('#taskCopyBtn');
await page.waitForTimeout(700);
const after = await page.locator('#taskRows tr').count();
console.log(`  source rows before=${before} after=${after} (copy must not remove it)`);

// Backdrop dismissal, as asked for earlier.
await page.getByText('Repo skeleton',{exact:false}).first().click();
await page.waitForTimeout(250);
await page.mouse.click(60, 450);
await page.waitForTimeout(250);
console.log('  backdrop click closed dialog:', await page.locator('dialog[open]').count()===0);

// Workstream row opens its dialog.
await page.locator('#wsRows tr').first().click();
await page.waitForTimeout(250);
console.log('  workstream dialog opened:', await page.locator('#wsDlg[open]').count()===1);
await page.screenshot({ path:'shots/desktop-ws-dialog.png' });

console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
