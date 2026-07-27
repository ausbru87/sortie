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
const errs=[];page.on('pageerror',e=>errs.push(e.message));page.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});

// Hide done
const all = await page.locator('#taskRows tr').count();
await page.check('#hideDone'); await page.waitForTimeout(250);
const hidden = await page.locator('#taskRows tr').count();
const doneLeft = await page.locator('#taskRows tr').evaluateAll(rs =>
  rs.filter(r => r.querySelector('select')?.value === 'done').length);
console.log(`  rows all=${all} hide-done=${hidden} | done rows still shown: ${doneLeft}`);
await page.reload({waitUntil:'networkidle'}); await page.waitForTimeout(300);
console.log(`  persists across reload: ${await page.isChecked('#hideDone')}`);
await page.uncheck('#hideDone'); await page.waitForTimeout(200);

// Assignee picker
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(400);
const chips = await page.locator('#taskOwnerPicker .tagChip').allTextContents();
const on = await page.locator('#taskOwnerPicker .tagChip.isOn').allTextContents();
console.log(`  roster chips: ${chips.join(', ')}`);
console.log(`  selected    : ${on.join(', ')} | label: ${await page.locator('#ownerCount').innerText()}`);
console.log(`  free-text owner input gone: ${await page.locator('#taskForm input[name=owner]').count()===0}`);
// Add a second assignee and save
await page.locator('#taskOwnerPicker .tagChip', { hasText: 'SOSi' }).first().click();
await page.waitForTimeout(150);
console.log(`  after adding SOSi: ${(await page.locator('#taskOwnerPicker .tagChip.isOn').allTextContents()).join(', ')}`);
await page.click('#taskForm button[type=submit]');
await page.waitForTimeout(700);
const saved = await page.evaluate(async () => {
  const r = await fetch('/api/v1/projects/afcea-mission-ready-ai/tasks/T48');
  return (await r.json()).owner;
});
console.log(`  saved owner (server canonicalised): ${JSON.stringify(saved)}`);
console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
