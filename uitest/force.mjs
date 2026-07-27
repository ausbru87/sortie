import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path'; import fs from 'node:fs';
const ROOT=path.resolve('..');
fs.rmSync('/tmp/force',{recursive:true,force:true}); fs.cpSync('/tmp/uishot','/tmp/force',{recursive:true});
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/force/data',EXPORTS_DIR:'/tmp/force/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:1000}})).newPage();
const errs=[];page.on('pageerror',e=>errs.push(e.message));
let seen=[]; page.on('dialog',async d=>{seen.push(d.message());await d.accept();});

// Which task carries "thor" before?
const before = await (await fetch(`${base}/api/v1/projects/afcea-mission-ready-ai/tasks?tag=thor`)).json();
console.log('  before: thor on', before.total, 'task(s):', before.tasks.map(t=>t.id).join(','));

await page.goto(base+'/admin',{waitUntil:'networkidle'});
await page.waitForTimeout(500);
const row = page.locator('#adminProjectTags tr').filter({ hasText: 'thor' }).first();
await row.locator('button',{hasText:'Delete'}).click();
await page.waitForTimeout(900);
console.log('  confirm shown:');
seen[0].split('\n').filter(Boolean).forEach(l=>console.log('    | '+l));

const after = await (await fetch(`${base}/api/v1/projects/afcea-mission-ready-ai/tasks?tag=thor`)).json();
const tags = await (await fetch(`${base}/api/v1/projects/afcea-mission-ready-ai/tags`)).json();
console.log('  after : thor on', after.total, 'task(s) | tag still in vocabulary:',
            tags.tags.some(t=>t.name==='thor'));
// The task must survive, minus the tag.
const t26 = await (await fetch(`${base}/api/v1/projects/afcea-mission-ready-ai/tasks/${before.tasks[0].id}`)).json();
console.log('  task survives:', JSON.stringify(t26.title.slice(0,40)), '| tags now:', JSON.stringify(t26.tags));
console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
