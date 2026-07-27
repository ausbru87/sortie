// Verify the accent picker and the classification banner in a real browser:
// that the banner is actually on screen after scrolling, that a custom accent
// reaches elements whose colour used to be a hardcoded literal, and that the
// cached settings paint the banner before the app's own fetch resolves.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve('..');
const DIR = '/tmp/uiappearance';
fs.rmSync(DIR, { recursive: true, force: true });
fs.cpSync('/tmp/uishot/data', `${DIR}/data`, { recursive: true });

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

const browser = await chromium.launch();
const errors = [];
const out = [];
const say = (...a) => { out.push(a.join(' ')); console.log(...a); };

const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', e => errors.push('pageerror: ' + e.message));

await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
say('-- default state');
say('  banner visible:', await page.locator('#classBanner').isVisible());
say('  preview:', (await page.locator('#classPreview').textContent()).trim());
say('  accent hex shown:', await page.locator('#accentHex').textContent());
say('  reset hidden:', await page.locator('#accentReset').evaluate(e => e.classList.contains('hidden')));

// --- accent -------------------------------------------------------------
say('-- pick the teal preset');
await page.locator('.swatch[title*="#0d9488"]').click();
await page.waitForTimeout(250);
const accent = await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  return { accent: cs.getPropertyValue('--accent').trim(),
           hover: cs.getPropertyValue('--accent-hover').trim(),
           soft: cs.getPropertyValue('--accent-soft').trim(),
           attr: document.documentElement.hasAttribute('data-accent') };
});
say('  ', JSON.stringify(accent));
say('  persisted:', (await (await fetch(`${base}/api/v1/settings`)).json()).settings.accent);

// A tag chip used to hardcode rgba(117,17,226,...) -- if the accent did not
// reach it, that literal purple is what comes back here.
await page.goto(`${base}/p/afcea-mission-ready-ai`, { waitUntil: 'networkidle' });
const chip = page.locator('.tag').first();
if (await chip.count()) {
  say('  .tag colours:', JSON.stringify(await chip.evaluate(e => {
    const cs = getComputedStyle(e); return { bg: cs.backgroundColor, border: cs.borderColor, fg: cs.color };
  })));
}
say('  primary button bg:', await page.locator('button.primary').first()
  .evaluate(e => getComputedStyle(e).backgroundColor).catch(() => 'n/a'));

// --- classification banner ----------------------------------------------
await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
say('-- switch the banner on: SECRET//NOFORN');
await page.locator('#setClassOn').check();
await page.waitForTimeout(200);
await page.selectOption('#setClassLevel', 'secret');
await page.waitForTimeout(200);
await page.fill('#setClassCaveat', 'noforn');
await page.locator('#setClassCaveat').press('Enter');
await page.waitForTimeout(300);

const b = page.locator('#classBanner');
say('  text:', JSON.stringify(await b.textContent()));
say('  box:', JSON.stringify(await b.boundingBox()));
say('  colours:', JSON.stringify(await b.evaluate(e => {
  const cs = getComputedStyle(e); return { bg: cs.backgroundColor, fg: cs.color };
})));
say('  preview matches:', (await page.locator('#classPreview').textContent()).trim());
say('  caveat field re-rendered as:', await page.inputValue('#setClassCaveat'));

// Does it survive scrolling? That is the whole claim.
await page.goto(`${base}/p/afcea-mission-ready-ai`, { waitUntil: 'networkidle' });
await page.evaluate(() => window.scrollTo(0, 4000));
await page.waitForTimeout(300);
const scrolled = await b.boundingBox();
say('  after scrolling to y=' + await page.evaluate(() => window.scrollY) + ':', JSON.stringify(scrolled));
say('  still on screen:', scrolled && scrolled.y >= 0 && scrolled.y < 900);
await page.screenshot({ path: 'shots/appearance-desktop.png' });

// --- pre-paint replay ----------------------------------------------------
// Block the settings API entirely: the cached copy must still mark the page.
say('-- reload with /api/v1/settings blocked (cache-only path)');
await page.route('**/api/v1/settings', r => r.abort());
await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(400);
say('  banner text:', JSON.stringify(await b.textContent()));
say('  body marked:', await page.evaluate(() => document.body.classList.contains('hasClassBanner')));
say('  accent:', await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()));
await page.unroute('**/api/v1/settings');

// --- mobile --------------------------------------------------------------
const m = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const mp = await m.newPage();
mp.on('pageerror', e => errors.push('mobile pageerror: ' + e.message));
await mp.goto(`${base}/p/afcea-mission-ready-ai`, { waitUntil: 'networkidle' });
await mp.evaluate(() => window.scrollTo(0, 2500));
await mp.waitForTimeout(300);
const mb = mp.locator('#classBanner');
say('-- mobile (390px), scrolled to y=' + await mp.evaluate(() => window.scrollY));
say('  banner box:', JSON.stringify(await mb.boundingBox()));
say('  position:', await mb.evaluate(e => getComputedStyle(e).position));
say('  body padding-top:', await mp.evaluate(() => getComputedStyle(document.body).paddingTop));
say('  header top edge:', await mp.locator('header').evaluate(e => e.getBoundingClientRect().top));
say('  doc scrollWidth:', await mp.evaluate(() => document.documentElement.scrollWidth));
await mp.screenshot({ path: 'shots/appearance-mobile.png' });
await mp.goto(`${base}/admin`, { waitUntil: 'networkidle' });
await mp.screenshot({ path: 'shots/appearance-admin-mobile.png', fullPage: true });

// --- light theme ---------------------------------------------------------
await page.goto(`${base}/admin`, { waitUntil: 'networkidle' });
await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
await page.waitForTimeout(200);
say('-- light theme with the custom accent');
say('  ', JSON.stringify(await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  return { accent: cs.getPropertyValue('--accent').trim(),
           hover: cs.getPropertyValue('--accent-hover').trim(),
           soft: cs.getPropertyValue('--accent-soft').trim() };
})));
await page.screenshot({ path: 'shots/appearance-admin-light.png', fullPage: true });

await browser.close();
child.kill('SIGKILL');
console.log(errors.length ? '\nJS ERRORS:\n' + errors.join('\n') : '\nno JS errors');
