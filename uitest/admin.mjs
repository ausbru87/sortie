import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const ROOT=path.resolve('..');
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const port=await fp();
const c=spawn(process.execPath,[path.join(ROOT,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
const base=`http://127.0.0.1:${port}`;
for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
const b=await chromium.launch();
const page=await (await b.newContext({viewport:{width:1440,height:1100}})).newPage();
const errs=[];page.on('pageerror',e=>errs.push(e.message));page.on('console',m=>{if(m.type()==='error')errs.push(m.text());});
const msgs=[];page.on('dialog',async d=>{msgs.push(d.message().split('\n')[0]);await d.accept(d.type()==='prompt'?'renamed-by-test':undefined);});

await page.goto(base+'/',{waitUntil:'networkidle'});
await page.click('#adminLink'); await page.waitForTimeout(600);
console.log('  route:', new URL(page.url()).pathname, '| admin visible:', await page.locator('#adminView:not(.hidden)').count()===1);
console.log('  universal tags:', await page.locator('#adminGlobalTags tr').count(),
            '| project tags:', await page.locator('#adminProjectTags tr').count(),
            '| people:', await page.locator('#adminPeople tr').count());
await page.screenshot({path:'shots/admin.png', fullPage:true});

// Delete a tag that is in use -> API must refuse and we must surface it
const inUse = page.locator('#adminGlobalTags tr').filter({hasText:'built'}).first();
await inUse.locator('button', {hasText:'Delete'}).click();
await page.waitForTimeout(700);
console.log('  refusal surfaced:', JSON.stringify(msgs[msgs.length-1]?.slice(0,72)));

// Add then delete an unused tag
await page.fill('#adminNewGlobalTag','throwaway-tag');
await page.click('#adminAddGlobalTag'); await page.waitForTimeout(600);
const added = await page.locator('#adminGlobalTags tr').filter({hasText:'throwaway-tag'}).count();
await page.locator('#adminGlobalTags tr').filter({hasText:'throwaway-tag'}).first()
          .locator('button',{hasText:'Delete'}).click();
await page.waitForTimeout(700);
const gone = await page.locator('#adminGlobalTags tr').filter({hasText:'throwaway-tag'}).count();
console.log(`  add/delete unused tag: added=${added===1} removed=${gone===0}`);

// Promote a project tag
const before = await page.locator('#adminGlobalTags tr').count();
const first = page.locator('#adminProjectTags tr').first();
const name = (await first.locator('td').first().innerText()).trim();
await first.locator('button',{hasText:'Promote'}).click(); await page.waitForTimeout(800);
const after = await page.locator('#adminGlobalTags tr').count();
console.log(`  promote "${name}": universal ${before} -> ${after}`);

console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
