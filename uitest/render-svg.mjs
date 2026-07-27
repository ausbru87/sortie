// Rasterise candidate logo SVGs and build a contact sheet.
//
//   node render-svg.mjs <dir>
//
// For every *.svg in <dir> this writes, into <dir>/out/:
//   <name>-512.png     full size, on the dark surface
//   <name>-light.png   full size, on the warm light surface
//   <name>-16.png      favicon size, upscaled 8x with pixelation preserved
// and one contact.png showing every candidate at 512, 64 and 16 side by side.
//
// The 16px column is the important one: most logo ideas die there.
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2] || '.');
const out = path.join(dir, 'out');
fs.mkdirSync(out, { recursive: true });
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.svg')).sort();
if (!files.length) { console.error('no .svg files in ' + dir); process.exit(1); }

const DARK = '#131211', LIGHT = '#fbfaf6';
// Bare glyphs are currentColor; supply what the app supplies.
const ACCENT = '#7511E2', ACCENT_SOFT = '#BC7CFF';
const browser = await chromium.launch();

async function shoot(svg, size, bg, file) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(
    `<html><body style="margin:0;width:${size}px;height:${size}px;background:${bg};
      color:${bg === LIGHT ? ACCENT : ACCENT_SOFT};
      display:flex;align-items:center;justify-content:center">
      <div style="width:${size}px;height:${size}px">${svg}</div></body></html>`);
  await page.screenshot({ path: file });
  await page.close();
}

const rows = [];
for (const f of files) {
  const name = path.basename(f, '.svg');
  const svg = fs.readFileSync(path.join(dir, f), 'utf8');
  await shoot(svg, 512, DARK,  path.join(out, `${name}-512.png`));
  await shoot(svg, 512, LIGHT, path.join(out, `${name}-light.png`));
  await shoot(svg, 16,  DARK,  path.join(out, `${name}-16.png`));
  rows.push({ name, svg });
}

// Contact sheet: each candidate at 512 / 64 / 16(scaled up so you can judge it).
const page = await browser.newPage({ viewport: { width: 1120, height: 240 * rows.length + 40 } });
const cells = rows.map(({ name, svg }) => `
  <div style="display:flex;align-items:center;gap:28px;padding:14px 20px;border-bottom:1px solid #2a2724">
    <div style="width:200px;font:12px ui-monospace,monospace;color:#bc7cff">${name}</div>
    <div style="width:180px;height:180px;background:${DARK};color:${ACCENT_SOFT};display:grid;place-items:center">
      <div style="width:180px;height:180px">${svg}</div></div>
    <div style="width:180px;height:180px;background:${LIGHT};color:${ACCENT};display:grid;place-items:center">
      <div style="width:180px;height:180px">${svg}</div></div>
    <div style="width:64px;height:64px;background:${DARK};color:${ACCENT_SOFT}"><div style="width:64px;height:64px">${svg}</div></div>
    <div style="width:16px;height:16px;background:${DARK};color:${ACCENT_SOFT}"><div style="width:16px;height:16px">${svg}</div></div>
    <div style="width:128px;height:128px;background:${DARK};color:${ACCENT_SOFT};image-rendering:pixelated;
                overflow:hidden;display:grid;place-items:center">
      <div style="width:16px;height:16px;transform:scale(8);transform-origin:center">${svg}</div></div>
  </div>`).join('');
await page.setContent(`<html><body style="margin:0;background:#1a1917;font-family:system-ui">
  <div style="display:flex;gap:28px;padding:10px 20px;font:11px ui-monospace,monospace;color:#8a857d">
    <div style="width:200px">candidate</div><div style="width:180px">512 dark</div>
    <div style="width:180px">512 light</div><div style="width:64px">64</div>
    <div style="width:16px">16</div><div>16 magnified</div></div>
  ${cells}</body></html>`);
await page.screenshot({ path: path.join(out, 'contact.png'), fullPage: true });
await browser.close();
console.log(`rendered ${rows.length} candidates -> ${out}`);
console.log('contact sheet: ' + path.join(out, 'contact.png'));
