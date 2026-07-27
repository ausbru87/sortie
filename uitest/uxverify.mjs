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
await page.goto(base+'/p/afcea-mission-ready-ai',{waitUntil:'networkidle'});

// Delete is quiet at rest, red on hover.
const del = page.locator('#taskRows tr').first().locator('button', { hasText: 'Delete' });
const rest = await del.evaluate(e=>getComputedStyle(e).color);
await del.hover(); await page.waitForTimeout(150);
const hov = await del.evaluate(e=>getComputedStyle(e).color);
const edit = await page.locator('#taskRows tr').first().locator('button',{hasText:'Edit'}).evaluate(e=>getComputedStyle(e).color);
console.log(`  Edit            ${edit}`);
console.log(`  Delete at rest  ${rest}`);
console.log(`  Delete hovered  ${hov}`);
console.log(`  changes on hover: ${rest!==hov}`);
const gap = await page.locator('#taskRows tr').first().evaluate(r=>{
  const [a,bn]=[...r.querySelectorAll('button')];
  return Math.round(bn.getBoundingClientRect().left - a.getBoundingClientRect().right);});
console.log(`  gap between them: ${gap}px`);

// Filter select carries the full label.
console.log(`  filter select title: ${JSON.stringify(await page.locator('#filterWs').getAttribute('title'))}`);
await page.selectOption('#filterWs', { index: 9 });
await page.waitForTimeout(150);
console.log(`  after choosing WS9 : ${JSON.stringify(await page.locator('#filterWs').getAttribute('title'))}`);

// Dialog select carries the full label for the truncating option.
await page.selectOption('#filterWs', { index: 0 });
await page.getByText('Event lifecycle runbook',{exact:false}).first().click();
await page.waitForTimeout(350);
console.log(`  dialog ws title    : ${JSON.stringify(await page.locator('#taskWs').getAttribute('title'))}`);
await page.selectOption('#taskWs', { label: 'WS9 · Cloud compute capacity (static for event, autoscaling after)' });
await page.waitForTimeout(150);
console.log(`  after picking WS9  : ${JSON.stringify(await page.locator('#taskWs').getAttribute('title'))}`);
console.log(errs.length?('  JS ERRORS: '+errs.join(' | ')):'  no JS errors');
await b.close(); c.kill('SIGKILL');
