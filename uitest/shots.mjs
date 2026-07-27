// Screenshot harness. Boots a tracker on a snapshot of live data so shots show
// realistic content, not a toy fixture.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve('..');
const DIR = '/tmp/uishot';
const OUT = path.resolve('shots');

const freePort = () => new Promise((res) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

const port = await freePort();
const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
         DATA_DIR: `${DIR}/data`, EXPORTS_DIR: `${DIR}/exports`, LOG_REQUESTS: '0' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
  try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {} await new Promise(r => setTimeout(r, 100));
}

fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  iphone:  { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
};

const slug = process.env.SHOT_SLUG || 'afcea-mission-ready-ai';
const errors = [];

for (const [vp, size] of Object.entries(VIEWPORTS)) {
  const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height },
    isMobile: size.isMobile, hasTouch: size.hasTouch, deviceScaleFactor: size.deviceScaleFactor });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(`[${vp}] console: ${m.text()}`); });
  page.on('pageerror', e => errors.push(`[${vp}] pageerror: ${e.message}`));

  await page.goto(`${base}/`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${OUT}/${vp}-home.png`, fullPage: true });

  await page.goto(`${base}/p/${slug}`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${OUT}/${vp}-project.png`, fullPage: false });

  // Open a task that has many subtasks -- the reported problem area.
  const taskId = process.env.SHOT_TASK || 'T59';
  await page.evaluate((id) => {
    const t = (window.STATE?.tasks || []).find(x => x.id === id) || window.STATE?.tasks?.[0];
    if (t) window.openTaskDialog(t);
  }, taskId);
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${OUT}/${vp}-task-dialog.png` });
  await ctx.close();
}

await browser.close();
child.kill('SIGKILL');
console.log(errors.length ? 'JS ERRORS:\n' + errors.join('\n') : 'no JS errors');
console.log('shots in', OUT);
