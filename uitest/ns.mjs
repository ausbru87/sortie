import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:1400}})).newPage();
const errs=[];page.on('pageerror',e=>errs.push(e.message));

await page.goto(base+'/admin',{waitUntil:'networkidle'});
await page.waitForTimeout(500);
const groups = await page.locator('#adminProjectTags tr.adminGroup .adminGroupName').allTextContents();
console.log('  admin project categories:', groups.join(' | '));
await page.locator('#adminProjectTags').screenshot({path:'shots/ns-admin.png'}).catch(()=>{});

// Tag picker grouping
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(400);
await page.click('#tagShowAll'); await page.waitForTimeout(300);
console.log('  picker groups:', (await page.locator('#taskTagPicker .tagGroupLabel').allTextContents()).join(' | '));
const chip = page.locator('#taskTagPicker .tagChip').filter({hasText:'sosi'}).first();
console.log('  chip renders prefix separately:', await chip.locator('.chipNs').count() === 1,
            '| prefix text:', JSON.stringify(await chip.locator('.chipNs').innerText()));
const box = await page.locator('#taskTagPicker').boundingBox();
await page.screenshot({path:'shots/ns-picker.png', clip:{x:box.x-8,y:box.y-30,width:box.width+16,height:box.height+40}});
console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
