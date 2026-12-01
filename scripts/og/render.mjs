// Renders 1200×627 link-preview images into images/ from cards.json.
// Usage: node scripts/og/render.mjs [out-name ...]   (macOS, needs Google Chrome)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here   = dirname(fileURLToPath(import.meta.url));
const images = join(here, '..', '..', 'images');
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const only   = process.argv.slice(2);
const cards  = JSON.parse(readFileSync(join(here, 'cards.json'), 'utf8')).filter(c => !only.length || only.includes(c.out));
const tmp    = mkdtempSync(join(tmpdir(), 'og-'));

const fontSize = text => {
  const n = text.replace(/<br>/g, '').length;
  return n <= 24 ? 84 : n <= 36 ? 70 : 60;
};

for (const c of cards) {
  const html = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700&family=DM+Serif+Display&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:1200px;height:627px;display:flex;background:#fff;font-family:'DM Sans',sans-serif;overflow:hidden}
.bar{width:14px;background:#D0312D}
.text{width:766px;padding:62px 60px 0 72px;position:relative}
.eyebrow{color:#D0312D;font-weight:700;letter-spacing:.14em;font-size:22px;margin-bottom:26px}
h1{font-family:'DM Serif Display',serif;font-weight:400;font-size:${fontSize(c.headline)}px;line-height:1.04;color:#1A1A1A;margin-bottom:28px}
p{font-size:27px;line-height:1.5;color:#444}
.foot{position:absolute;left:72px;bottom:52px;display:flex;align-items:center;gap:14px;font-size:22px;color:#666}
.dot{width:46px;height:46px;border-radius:50%;background:#D0312D;color:#fff;font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center}
.foot b{color:#1A1A1A;font-weight:700}
.img{width:420px;background:#F4F4F4 url('file://${join(images, c.image)}') ${c.position}/${c.size} no-repeat}
</style></head><body>
<div class="bar"></div>
<div class="text">
<div class="eyebrow">${c.eyebrow}</div>
<h1>${c.headline}</h1>
<p>${c.sub}</p>
<div class="foot"><div class="dot">HID</div><b>Emergency info, always ready</b> · helper-id.com</div>
</div>
<div class="img"></div>
</body></html>`;
  const page = join(tmp, 'card.html');
  const png  = join(tmp, 'card.png');
  writeFileSync(page, html);
  execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--allow-file-access-from-files',
    '--virtual-time-budget=4000', '--window-size=1200,627', `--screenshot=${png}`, `file://${page}`], { stdio: 'ignore' });
  execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', png, '--out', join(images, c.out)], { stdio: 'ignore' });
  console.log('rendered', c.out);
}
