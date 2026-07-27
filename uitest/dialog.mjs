import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
const ROOT = path.resolve('..');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>r(p));}); });
const port = await freePort();
const child = spawn(process.execPath, [path.join(ROOT,'server.js')], { env: { ...process.env, PORT:String(port), HOST:'127.0.0.1', DATA_DIR:'/tmp/uishot/data', EXPORTS_DIR:'/tmp/uishot/exports', LOG_REQUESTS:'0' }, stdio:['ignore','ignore','ignore'] });
const base = `http://127.0.0.1:${port}`;
for (let i=0;i<100;i++){ try{ if((await fetch(`${base}/healthz`)).ok) break; }catch{} await new Promise(r=>setTimeout(r,100)); }

const browser = await chromium.launch();
const TITLE = process.env.TASK_TITLE;
for (const [name, vp] of Object.entries({ desktop:{width:1440,height:900}, iphone:{width:390,height:844} })) {
  const ctx = await browser.newContext({ viewport: vp, isMobile: name==='iphone', hasTouch: name==='iphone' });
  const page = await ctx.newPage();
  await page.goto(`${base}/p/afcea-mission-ready-ai`, { waitUntil:'networkidle' });
  await page.getByText(TITLE, { exact: false }).first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `shots/${name}-dialog.png` });
  // Measure overflow inside the dialog: what is actually forcing side-scroll?
  const m = await page.evaluate(() => {
    const dlg = document.querySelector('dialog[open]');
    if (!dlg) return { open:false };
    const body = dlg.querySelector('.dlg-body');
    const wide = [...dlg.querySelectorAll('*')]
      .filter(e => e.scrollWidth > e.clientWidth + 1)
      .map(e => ({ sel: e.className || e.tagName, scrollW: e.scrollWidth, clientW: e.clientWidth }));
    return { open:true, dlgW: dlg.getBoundingClientRect().width,
      bodyScrollW: body?.scrollWidth, bodyClientW: body?.clientWidth,
      docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth,
      overflowing: wide.slice(0,8) };
  });
  console.log(name, JSON.stringify(m, null, 1));
  await ctx.close();
}
await browser.close(); child.kill('SIGKILL');
