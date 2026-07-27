// Render one mark against another in the real header, dark and light, at the
// size it is actually seen. Marks were being judged on a 512px tile, which is
// not where they live -- `threshold` looked strong at 512 and reads as a pencil
// at 26px in the header, which only showed up here.
//
//   node cmpshot.mjs            (expects a scratch app copy at /tmp/thr)
//
// Compose the crops with base64 data URIs, not file:// -- Chromium refuses to
// load local files into a setContent page and you get four broken-image icons.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process'; import net from 'node:net'; import path from 'node:path';
const fp=()=>new Promise(r=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));});});
const b=await chromium.launch();
const shots=[];
for (const [label, root] of [['gatecut','/home/abruhn/project-tracker/extracted-app'],['threshold','/tmp/thr']]) {
  const port=await fp();
  const c=spawn(process.execPath,[path.join(root,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DATA_DIR:'/tmp/uishot/data',EXPORTS_DIR:'/tmp/uishot/exports',LOG_REQUESTS:'0'},stdio:'ignore'});
  const base=`http://127.0.0.1:${port}`;
  for(let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
  for (const theme of ['dark','light']) {
    const page=await (await b.newContext({viewport:{width:1000,height:150}})).newPage();
    await page.goto(base+'/',{waitUntil:'networkidle'});
    await page.evaluate(t=>{localStorage.setItem('tracker.theme',t);document.documentElement.setAttribute('data-theme',t);},theme);
    await page.waitForTimeout(300);
    await page.screenshot({path:`shots/hdr-${label}-${theme}.png`, clip:{x:0,y:0,width:1000,height:92}});
    await page.close();
  }
  c.kill('SIGKILL');
  shots.push(label);
}
// Stack the four header crops into one image.
const page=await b.newPage({viewport:{width:1040,height:460}});
const rows=['gatecut-dark','gatecut-light','threshold-dark','threshold-light'].map(n=>
  `<div style="padding:6px 14px"><div style="font:11px ui-monospace;color:#bc7cff;margin-bottom:4px">${n}</div>
   <img src="file:///home/abruhn/project-tracker/extracted-app/uitest/shots/hdr-${n.replace('-','-')}.png" style="width:1000px;display:block"></div>`).join('');
await page.setContent(`<body style="margin:0;background:#1a1917">${rows}</body>`);
await page.screenshot({path:'shots/header-compare.png',fullPage:true});
await b.close();
console.log('header comparison written');
