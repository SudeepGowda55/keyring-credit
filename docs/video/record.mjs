// Records the Keyring Credit demo take: the site, the testnet run on HashScan / Etherscan / GitHub, and replays of the recorded
// run log, as a 30 fps master plus a cue log. Methods from the demo kit: CDP screencast 1440x810 at DSF 4/3 (1920x1080
// frames), human-looking pointer, eased __scroll, page switches recorded as pauses and cut. Frames are piped straight into
// ffmpeg (no PNG/JPEG folder on disk). Each cue is held until its voice line (measured + 1 s, x HOLD) has passed.
// Usage: node record.mjs OUT_DIR SCRIPT.json EST.json TERM_DIR   (run where `playwright` resolves; ffmpeg on PATH)
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import fs from 'fs';

const [OUT, SCRIPT, EST, TERM_DIR] = process.argv.slice(2);
const SITE = process.env.SITE ?? 'https://keyring-credit.vercel.app'; // SITE=http://localhost:4183 records a local build
const HOLD = 1.12;
const LINES = JSON.parse(fs.readFileSync(SCRIPT, 'utf8')); // [{label, text, say}], one per cue, in order
const est = JSON.parse(fs.readFileSync(EST, 'utf8')); // seconds per line (measured voice + 1 s)
fs.mkdirSync(OUT, { recursive: true });
const BADGE = 'Hedera testnet · ENS on Sepolia · recorded run, 5 Dec 2026';

const INIT = `
(() => {
const own = ['localhost', '127.0.0.1', 'keyring-credit.vercel.app'].includes(location.hostname);
addEventListener('DOMContentLoaded', () => {
  if (!location.protocol.startsWith('http')) return; // terminal pages carry their own label and no pointer
  const b = document.createElement('div');
  b.id = '__badge'; b.textContent = ${JSON.stringify(BADGE)};
  b.style.cssText = 'position:fixed;left:22px;bottom:18px;z-index:2147483646;pointer-events:none;background:rgba(10,12,20,.9);border:1px solid rgba(245,194,107,.6);color:#f5c26b;font:600 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;padding:8px 11px;border-radius:4px';
  document.documentElement.appendChild(b);
  if (own) return; // the site draws its own key cursor
  const c = document.createElement('div');
  c.id = '__cur';
  c.style.cssText = 'position:fixed;left:-50px;top:-50px;width:26px;height:26px;z-index:2147483647;pointer-events:none';
  c.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 11-6.5 1.2L16 21l-3 1.4-3.4-6.8L4 20z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  document.documentElement.appendChild(c);
  addEventListener('mousemove', e => { c.style.left = e.clientX - 4 + 'px'; c.style.top = e.clientY - 2 + 'px'; }, true);
});
window.__caption = (html, where) => {
  let c = document.getElementById('__cap');
  if (!c) { c = document.createElement('div'); c.id = '__cap'; document.documentElement.appendChild(c); }
  c.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;background:rgba(10,12,20,.92);color:#fff;font:600 17px/1.45 ui-monospace,Menlo,monospace;padding:14px 18px;border-radius:8px;border-left:4px solid #f5c26b;box-shadow:0 10px 30px rgba(0,0,0,.25);opacity:0;transition:opacity .5s;' + (where || 'right:28px;top:96px;');
  c.innerHTML = html; requestAnimationFrame(() => c.style.opacity = 1);
};
window.__scroll = (x, y, dy, ms) => new Promise((res) => {
  let el = document.elementFromPoint(x, y);
  while (el && el !== document.body && el !== document.documentElement) {
    const o = getComputedStyle(el).overflowY;
    if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight + 1) break;
    el = el.parentElement;
  }
  if (!el || el === document.body || el === document.documentElement) el = document.scrollingElement;
  el.style.scrollBehavior = 'auto';
  const y0 = el.scrollTop, t0 = performance.now();
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const step = (now) => {
    const t = Math.min(1, (now - t0) / ms);
    el.scrollTop = y0 + dy * ease(t);
    if (t < 1) requestAnimationFrame(step); else res(el.scrollTop - y0);
  };
  requestAnimationFrame(step);
});
// camera: zoom a container so a rect fills the frame, eased, no scrolling while zoomed
window.__zoom = (sel, rect, s, ms) => new Promise((res) => {
  const m = document.querySelector(sel);
  if (!m.__z) m.__z = { s: 1, tx: 0, ty: 0, O: m.getBoundingClientRect() };
  const z = m.__z, O = z.O;
  const p = (qx, qy) => [O.x + (qx - O.x - z.tx) / z.s, O.y + (qy - O.y - z.ty) / z.s];
  let tx = 0, ty = 0;
  if (s !== 1) {
    const [x0, y0] = p(rect.x, rect.y), [x1, y1] = p(rect.x + rect.width, rect.y + rect.height);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    tx = innerWidth / 2 - O.x - s * (cx - O.x); ty = innerHeight / 2 + 10 - O.y - s * (cy - O.y);
    if (s * (x1 - x0) > innerWidth * 0.92) tx = 40 - O.x - s * (x0 - O.x); // wide text: keep its start on screen
  }
  m.style.transformOrigin = '0 0';
  m.style.transition = 'transform ' + ms + 'ms cubic-bezier(.65,0,.35,1)';
  m.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + s + ')';
  Object.assign(z, { s, tx, ty });
  setTimeout(() => { if (s === 1) { m.style.transform = ''; m.style.transition = ''; delete m.__z; } res(); }, ms + 40);
});
// terminal rows: the rect of the last row matching re, plus N more rows after it (150-column casts)
window.__rows = (re, more) => {
  const rows = [...document.querySelectorAll('.ap-line')];
  let i = -1; rows.forEach((r, k) => { if (new RegExp(re).test(r.textContent)) i = k; });
  if (i < 0) return null;
  const sel = rows.slice(i, i + more + 1);
  const a = sel[0].getBoundingClientRect(), b = sel[sel.length - 1].getBoundingClientRect();
  const x = rows[i].parentElement.getBoundingClientRect();
  const cw = x.width / 150, used = Math.max(...sel.map((r) => r.textContent.trimEnd().length));
  return { x: x.x, y: a.y, width: Math.max(10, used) * cw, height: b.bottom - a.y };
};
})();`;

const b = await chromium.launch({ headless: false, args: ['--window-size=1440,900', '--window-position=0,0', '--hide-scrollbars', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 4 / 3, timezoneId: 'UTC', locale: 'en-US' });
await ctx.addInitScript(INIT);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cues = [], pauses = [], facts = {};

// ───── frames: piped into ffmpeg as a constant 30 fps stream (each slot gets the latest frame) ─────
const FPS = 30;
const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-vf', 'scale=1920:1080:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', String(FPS),
  '-movflags', '+faststart', `${OUT}/master.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
let Z = null, written = 0, prev = null, nFrames = 0, short = 0;
const clock = () => (Z === null ? 0 : (Date.now() - Z) / 1000);
function feed(buf, tMs) {
  if (Z === null) Z = tMs;
  const slot = Math.floor(((tMs - Z) / 1000) * FPS);
  while (prev && written < slot) { ff.stdin.write(prev); written++; }
  prev = buf; nFrames++;
}
let cur = null;
async function capture(page) {
  cur = page;
  await badge(page);
  const cdp = await ctx.newCDPSession(page);
  cdp.on('Page.screencastFrame', (f) => {
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    feed(Buffer.from(f.data, 'base64'), f.metadata.timestamp ? f.metadata.timestamp * 1000 : Date.now());
    if (f.metadata.deviceHeight < 805 && short++ === 0) console.log('  WARNING: frame only', f.metadata.deviceWidth + 'x' + f.metadata.deviceHeight, page.url());
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  return cdp;
}
async function hop(cdp, fn) {
  const p0 = clock();
  if (cdp) await cdp.send('Page.stopScreencast').catch(() => {});
  const r = await fn();
  pauses.push([p0, clock() + 0.25]); // the new page's first frames land a little after the switch
  return r;
}
async function front(p) {
  await p.bringToFront();
  await p.setViewportSize({ width: 1440, height: 800 });
  await p.setViewportSize({ width: 1440, height: 810 });
  await sleep(600);
}

let last = null;
async function cue(i) {
  if (last) { const left = est[last.i] * HOLD * 1000 - (Date.now() - last.t); if (left > 0) await sleep(left); }
  if (cues.length !== i) throw new Error(`cue ${i} out of order (have ${cues.length})`);
  const t = Date.now();
  cues.push([clock(), LINES[i].label]); console.log(clock().toFixed(1), i + 1, LINES[i].label);
  last = { i, t };
}
async function settle() { if (last) { const left = est[last.i] * HOLD * 1000 - (Date.now() - last.t); if (left > 0) await sleep(left); } }
const at = async (s) => { const left = s * 1000 - (Date.now() - last.t); if (left > 0) await sleep(left); }; // seconds into the current line

// ───── pointer ─────
let seed = 11;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const minJerk = (t) => t * t * t * (10 - 15 * t + 6 * t * t);
async function glide(page, a, z, ms) {
  const dx = z.x - a.x, dy = z.y - a.y, d = Math.hypot(dx, dy) || 1;
  const bend = (rnd() - 0.5) * 0.3 * d, nx = -dy / d, ny = dx / d;
  const c1 = { x: a.x + dx * 0.3 + nx * bend, y: a.y + dy * 0.3 + ny * bend };
  const c2 = { x: a.x + dx * 0.8 + nx * bend * 0.4, y: a.y + dy * 0.8 + ny * bend * 0.4 };
  const t0 = Date.now();
  for (;;) {
    const t = Math.min(1, (Date.now() - t0) / ms), e = minJerk(t), u = 1 - e;
    await page.mouse.move(u * u * u * a.x + 3 * u * u * e * c1.x + 3 * u * e * e * c2.x + e * e * e * z.x,
      u * u * u * a.y + 3 * u * u * e * c1.y + 3 * u * e * e * c2.y + e * e * e * z.y);
    if (t >= 1) break;
    await sleep(12);
  }
}
let pos = { x: 720, y: 405 };
async function move(page, x, y) {
  const z = { x, y }, d = Math.hypot(x - pos.x, y - pos.y);
  if (d < 2) return;
  const dur = (140 + 75 * Math.log2(1 + d / 12)) * (0.85 + rnd() * 0.3);
  if (d > 150) {
    const k = (5 + rnd() * 9) / d;
    const over = { x: x + (x - pos.x) * k + (rnd() - 0.5) * 6, y: y + (y - pos.y) * k + (rnd() - 0.5) * 6 };
    await glide(page, pos, over, dur);
    await sleep(40 + rnd() * 60);
    await glide(page, over, z, 110 + rnd() * 70);
  } else await glide(page, pos, z, dur);
  pos = z;
}
async function jump(page, x, y) { await page.mouse.move(x, y); pos = { x, y }; }
async function flick(page, dy, ms = 700) { return page.evaluate(([x, y, d, t]) => window.__scroll(x, y, d, t), [pos.x, pos.y, dy, ms]); }
async function to(page, loc, dx = 0.5, dy = 0.5) { const bb = await loc.boundingBox(); await move(page, bb.x + bb.width * dx, bb.y + bb.height * dy); return bb; }
async function click(page, loc) {
  await to(page, loc);
  await sleep(90 + rnd() * 140);
  await page.mouse.down(); await sleep(70 + rnd() * 50); await page.mouse.up();
}
async function pageTo(page, loc, top = 110) {
  await move(page, 60 + rnd() * 20, 430 + rnd() * 40);
  for (let i = 0; i < 6; i++) {
    const bb = await loc.boundingBox();
    const want = bb.y - top;
    if (Math.abs(want) < 12) return;
    await flick(page, Math.max(-900, Math.min(900, want)), 650 + Math.min(700, Math.abs(want) * 0.5));
    await sleep(350);
  }
}
async function badge(page) {
  await page.evaluate((txt) => {
    if (!location.protocol.startsWith('http') || document.getElementById('__badge')) return;
    const b = document.createElement('div'); b.id = '__badge'; b.textContent = txt;
    b.style.cssText = 'position:fixed;left:22px;bottom:18px;z-index:2147483646;pointer-events:none;background:rgba(10,12,20,.9);border:1px solid rgba(245,194,107,.6);color:#f5c26b;font:600 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;padding:8px 11px;border-radius:4px';
    document.documentElement.appendChild(b);
  }, BADGE);
}
const text = async (loc) => (await loc.innerText()).replace(/\s+/g, ' ').trim();
async function open(url, wait = 3000) {
  const page = await ctx.newPage();
  for (let k = 0; ; k++) {
    try { await page.goto(url.startsWith('http') ? url : SITE + url, { waitUntil: 'networkidle', timeout: 60000 }); break; }
    catch (e) { if (k >= 6) throw e; console.log('  retry', url, String(e).split('\n')[0]); await sleep(5000); }
  }
  await sleep(wait);
  return page;
}
async function hashscan(url) {
  const p = await open(url, 4000);
  const rej = p.getByRole('button', { name: /^reject$/i });
  if (await rej.count()) { await rej.first().click(); await sleep(600); }
  return p;
}
async function zoom(page, sel, rect, max = 1.9, ms = 1100) {
  if (!rect) throw new Error('zoom target not found on ' + page.url());
  const s = Math.max(1.05, Math.min(max, (810 * 0.72) / rect.height));
  await page.evaluate(([sel, r, s, ms]) => window.__zoom(sel, r, s, ms), [sel, rect, s, ms]);
}
const unzoom = (page, sel, ms = 800) => page.evaluate(([sel, ms]) => window.__zoom(sel, null, 1, ms), [sel, ms]);
const rows = (page, re, more = 0) => page.evaluate(([re, more]) => window.__rows(re, more), [re, more]);
const box = async (loc) => loc.boundingBox();
// the same rows, but the window starts at column `col` (so the end of a long log line stays in frame when zoomed)
async function rowsFrom(page, re, more, col) {
  const r = await rows(page, re, more);
  if (!r) return r;
  const cw = await page.evaluate(() => document.querySelector('.ap-line').parentElement.getBoundingClientRect().width / 150);
  return { x: r.x + col * cw, y: r.y, width: Math.max(10, r.width - col * cw), height: r.height };
}
const union = (a, c) => { const x = Math.min(a.x, c.x), y = Math.min(a.y, c.y); return { x, y, width: Math.max(a.x + a.width, c.x + c.width) - x, height: Math.max(a.y + a.height, c.y + c.height) - y }; };
// HashScan: the Hbar + token transfers block, from its heading to the row holding `lastText`
async function transfers(page, lastText) {
  const a = await page.getByText('Hbar Transfers', { exact: true }).first().boundingBox();
  const c = await page.getByText(lastText, { exact: false }).last().boundingBox();
  return { x: a.x, y: a.y - 40, width: 1340, height: c.y + c.height - a.y + 50 };
}
const caption = (page, html, where) => page.evaluate(([h, w]) => window.__caption(h, w), [html, where]);
async function termPage(file) {
  const t = await ctx.newPage();
  await t.goto('file://' + TERM_DIR + '/' + file, { waitUntil: 'load' });
  await t.waitForFunction(() => !!window.AsciinemaPlayer, null, { timeout: 30000 });
  await sleep(800);
  return t;
}
const marker = (t, k) => t.waitForFunction((k) => window.__marker >= k, k, { timeout: 120000 });
const ended = (t) => t.waitForFunction(() => window.__ended === true, null, { timeout: 120000 });

// ═════════ 1. hook: the guardian refuses (the refusals, held still) ═════════
const hook = await termPage('refuse.html');
await hook.evaluate(() => window.__still(5.2));
await sleep(1500);
let cdp = await capture(hook);
await cue(0);
await zoom(hook, '#p', await rowsFrom(hook, 'owner changed', 1, 29), 1.9, 1500);
await at(4.6);
await zoom(hook, '#p', await rowsFrom(hook, 'nothing moved while ENS', 0, 13), 1.9, 1000);
await settle();

// ═════════ 2. problem: one pool, one target (home, WHY NO POOL; the counters count up on camera) ═════════
const home = await hop(cdp, async () => {
  const p = await open('/');
  await p.evaluate(() => { const s = [...document.querySelectorAll('section.block')].find((e) => /WHY NO POOL/.test(e.innerText)); window.scrollTo(0, s.getBoundingClientRect().top + scrollY - 760); });
  await sleep(2000);
  return p;
});
cdp = await capture(home);
await jump(home, 1180, 520);
await cue(1);
await flick(home, 720, 1500);
await home.waitForFunction(() => /~\$9M/.test(document.body.innerText), null, { timeout: 15000 });
facts.whyNoPool = await text(home.locator('section.block', { hasText: 'WHY NO POOL' }));
await move(home, 420, 500);
await sleep(1500);
await move(home, 470, 560);
await settle();

// ═════════ 3. what it is (home hero, the keyring loop) ═════════
await hop(cdp, async () => { await home.evaluate(() => window.scrollTo(0, 0)); await sleep(2500); });
cdp = await capture(home);
facts.heroLabels = await home.evaluate(() => [...document.querySelectorAll('.plabel')].map((e) => e.innerText));
await jump(home, 980, 620);
await cue(2);
await move(home, 640, 160); await sleep(2600);
await move(home, 720, 480); await sleep(3000);
await move(home, 1080, 600);
await settle();

// ═════════ 4. two keys decide (how: the key tree) ═════════
const how = await hop(cdp, async () => {
  const p = await open('/how.html');
  await p.evaluate(() => window.scrollTo(0, 470));
  await sleep(1200);
  await p.locator('.toggles button[data-k="b"]').click();
  await sleep(800);
  return p;
});
cdp = await capture(how);
await jump(how, 1000, 650);
await cue(3);
await click(how, how.locator('.toggles button[data-k="l"]')); await sleep(900);
facts.howTwo = await text(how.locator('#verdict'));
await at(2.1);
await click(how, how.locator('.toggles button[data-k="b"]')); await sleep(900);
facts.howOne = await text(how.locator('#verdict'));
await move(how, 760, 560);
await settle();

// ═════════ 5-6. ENS is the directory; the live panel verifies it (run page, resolved from Sepolia in the browser) ═════════
const run = await hop(cdp, async () => {
  const p = await open('/run.html');
  const h = p.locator('h2', { hasText: 'ENS is the directory' });
  await h.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 140));
  await p.waitForFunction(() => /DIRECTORY VERIFIED/.test(document.getElementById('ens-live')?.innerText ?? ''), null, { timeout: 150000 });
  await sleep(1500);
  return p;
});
cdp = await capture(run);
facts.ensPanel = await text(run.locator('#ens-live'));
await jump(run, 1000, 600);
await cue(4);
await to(run, run.locator('h2', { hasText: 'ENS is the directory' }), 0.3, 0.5); await sleep(1200);
await to(run, run.locator('p.lede').nth(2), 0.5, 0.4); await sleep(2200);
await pageTo(run, run.locator('#ens-live'), 70);
await settle();
await cue(5);
await zoom(run, '#app', await box(run.locator('#ens-live')), 1.0, 10).catch(() => {});
const ensCards = run.locator('#ens-live table.terms').first();
await zoom(run, '#app', union(await box(run.locator('#ens-live').getByText('DIRECTORY VERIFIED').first()), await box(ensCards)), 1.55, 1200);
await sleep(600);
await move(run, 740, 420); await sleep(1600);
await move(run, 900, 560);
await settle();
await unzoom(run, '#app', 10);

// ═════════ 7. ENS attacked (replay of the run: key swap, committee blanked, HCS-14 profile hijacked) ═════════
const ref = await hop(cdp, () => termPage('refuse.html'));
cdp = await capture(ref);
await cue(6);
await ref.evaluate(() => window.__play());
await ended(ref);
await zoom(ref, '#p', await rows(ref, 'owner changed', 6), 1.6, 1100);
await settle();

// ═════════ 8. the lender agent prices (run page: model, agent vs fixed terms, the injection) ═════════
await hop(cdp, async () => { await front(run); await run.evaluate(() => window.scrollTo(0, 0)); await sleep(1500); });
cdp = await capture(run);
facts.runLede = await text(run.locator('p.lede').first());
await jump(run, 1100, 640);
await cue(7);
await zoom(run, '#app', await box(run.locator('p.lede').first()), 1.6, 1100);
await at(2.6);
await unzoom(run, '#app', 500);
await pageTo(run, run.locator('table.terms').first(), 150);
const note = run.locator('#loan').getByText("BORROWER'S NOTE", { exact: false }).first().locator('xpath=..');
facts.loanCard = await text(run.locator('.loan-grid > *').first());
await zoom(run, '#app', union(await box(run.locator('table.terms').first()), await box(note)), 1.35, 1100);
await to(run, run.locator('table.terms').first(), 0.35, 0.4); await sleep(2500);
await to(run, note, 0.5, 0.45);
await settle();
await unzoom(run, '#app', 10);

// ═════════ 9-10. the committee: live market, then the injected wick (replay) ═════════
const com = await hop(cdp, () => termPage('committee.html'));
cdp = await capture(com);
await cue(8);
await com.evaluate(() => window.__play());
await marker(com, 0);
await zoom(com, '#p', await rows(com, 'LIVE market data', 13), 1.25, 1000);
await settle();
await cue(9);
await unzoom(com, '#p', 600);
await com.evaluate(() => window.__resume());
await sleep(900);
await zoom(com, '#p', await rows(com, 'INJECTED SHOCK', 1), 1.9, 1000);
await at(6.6);
await ended(com);
await zoom(com, '#p', await rows(com, 'fixed median rule would liquidate', 3), 1.9, 1000);
await at(10.3);
await zoom(com, '#p', await rows(com, 'oracle-a venue-watcher \\(live\\): HOLD conf=0.99 :: Hold', 1), 1.9, 1000);
await settle();

// ═════════ 11. the injected crash; lender agent + one oracle rejected (replay) ═════════
const crash = await hop(cdp, () => termPage('crash.html'));
cdp = await capture(crash);
await cue(10);
await crash.evaluate(() => window.__play());
await sleep(1400);
await zoom(crash, '#p', await rows(crash, 'INJECTED SHOCK', 7), 1.3, 900);
await ended(crash);
await zoom(crash, '#p', await rows(crash, 'committee: liquidate', 4), 1.7, 900);
await settle();

// ═════════ 12. the liquidation on HashScan: one transaction ═════════
const liq = await hop(cdp, async () => {
  const p = await hashscan('https://hashscan.io/testnet/transaction/0.0.11744248@1796468825.323677516');
  const t = p.getByText('Transfers', { exact: true }).first();
  await t.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 60));
  await sleep(1200);
  return p;
});
cdp = await capture(liq);
facts.liquidation = (await liq.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').match(/Hbar Transfers.*?tUSDC Transfer/)?.[0];
await jump(liq, 1200, 300);
await cue(11);
await caption(liq, 'loan-1 liquidation · ONE transaction<br>escrow → keeper · keeper USDC → lenders · rest → borrower', 'right:28px;top:20px;');
await sleep(400);
await zoom(liq, '#app', await transfers(liq, '0.228414'), 1.35, 1100);
await to(liq, liq.getByText('-40.00000000', { exact: false }).first(), 0.6, 0.5); await sleep(1300);
await to(liq, liq.getByText('21.83560997', { exact: false }).first(), 0.6, 0.5); await sleep(1700);
await to(liq, liq.getByText('18.16439003', { exact: false }).first(), 0.6, 0.5); await sleep(1700);
await to(liq, liq.getByText('0.342619', { exact: false }).first(), 0.6, 0.5); await sleep(900);
await to(liq, liq.getByText('0.228414', { exact: false }).first(), 0.6, 0.5);
await settle();

// ═════════ 13. the committee evolves through ENS (replay) ═════════
const evo = await hop(cdp, () => termPage('evolve.html'));
cdp = await capture(evo);
await cue(12);
await evo.evaluate(() => window.__play());
await sleep(1200);
await zoom(evo, '#p', await rows(evo, 'create oracle oracle-d', 4), 1.5, 900);
await evo.waitForFunction(() => window.__rows('ENS: committee.keyring', 0) !== null, null, { timeout: 30000 });
await zoom(evo, '#p', await rows(evo, 'ENS: oracle-d', 1), 1.7, 700);
await evo.waitForFunction(() => window.__rows('committee re-seated', 0) !== null, null, { timeout: 30000 });
await sleep(300);
await zoom(evo, '#p', await rowsFrom(evo, 'committee re-seated', 1, 40), 1.4, 800);
await settle();

// ═════════ 14. every agent offline; the safety exit (replay; the 254 s wait is cut and labelled) ═════════
const ex = await hop(cdp, () => termPage('exit.html'));
cdp = await capture(ex);
await cue(13);
await ex.evaluate(() => window.__play());
await ex.waitForFunction(() => window.__rows('go OFFLINE', 0) !== null, null, { timeout: 20000 });
await zoom(ex, '#p', await rows(ex, 'go OFFLINE', 3), 1.8, 900);
await ended(ex);
await sleep(600);
await zoom(ex, '#p', await rows(ex, 'go OFFLINE', 5), 1.6, 900);
await settle();

// ═════════ 15. the scheduled exit on HashScan, 89 ms after expiry ═════════
const sch = await hop(cdp, async () => {
  const p = await hashscan('https://hashscan.io/testnet/transaction/0.0.11744248@1796468991.580133223?scheduled');
  await sleep(800);
  return p;
});
cdp = await capture(sch);
facts.scheduled = (await sch.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 1400);
await jump(sch, 900, 600);
await cue(14);
await caption(sch, 'loan-3 safety exit · scheduled transaction, no admin key<br>expiry&nbsp; 11:14:57.000 UTC<br>ran&nbsp;&nbsp;&nbsp;&nbsp; 11:14:57.0894 UTC &nbsp;→ <span style="color:#f5c26b">89 ms after expiry</span><br>31.95 HBAR home · no agent online', 'right:28px;bottom:70px;');
await to(sch, sch.getByText('CONSENSUS AT', { exact: false }).first(), 2.2, 0.5); await sleep(2600);
await to(sch, sch.getByText(/^\s*scheduled\s*$/i).first(), 2.6, 0.5); await sleep(900);
const tr = sch.getByText('Transfers', { exact: true }).first();
await pageTo(sch, tr, 300);
await zoom(sch, '#app', await transfers(sch, '31.95000000'), 1.35, 1000);
await to(sch, sch.getByText('31.95000000', { exact: false }).first(), 0.6, 0.5);
await settle();

// ═════════ 16. every decision on HCS (HashScan: the lender agent's topic) ═════════
const top = await hop(cdp, async () => {
  const p = await hashscan('https://hashscan.io/testnet/topic/0.0.11744264');
  await p.getByText('Messages', { exact: true }).first().click();
  await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 30000 });
  await sleep(2500);
  return p;
});
cdp = await capture(top);
facts.topic = (await top.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 1600);
await jump(top, 1000, 520);
await cue(15);
await move(top, 700, 420); await sleep(1500);
await flick(top, 420, 2200); await sleep(1600);
await flick(top, 380, 2000);
await settle();

// ═════════ 17. proof: 47 assertions, 0 lending contracts (run page head) ═════════
await hop(cdp, async () => { await front(run); await run.evaluate(() => window.scrollTo(0, 0)); await sleep(1200); });
cdp = await capture(run);
const stats = run.getByText('balance and status assertions', { exact: false }).first().locator('xpath=../..');
facts.stats = await text(stats);
await jump(run, 1000, 300);
await cue(16);
await zoom(run, '#app', union(await box(run.locator('h1').first()), await box(stats)), 1.25, 1100);
await to(run, run.getByText('balance and status assertions', { exact: false }).first(), 0.3, 0.2); await sleep(2600);
await to(run, run.getByText('lending contracts', { exact: false }).first(), 0.3, 0.2);
await settle();
await unzoom(run, '#app', 10);

// ═════════ 18-19. measured cost, and npm run demo (the repo README on GitHub) ═════════
const gh = await hop(cdp, async () => {
  const p = await open('https://github.com/SudeepGowda55/keyring-credit', 2500);
  const h = p.locator('article h3', { hasText: 'What a run costs' }).first();
  await h.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 70));
  await sleep(1200);
  return p;
});
cdp = await capture(gh);
const costTable = gh.locator('article h3', { hasText: 'What a run costs' }).first().locator('xpath=following::table[1]');
facts.costTable = await text(costTable);
await jump(gh, 1100, 600);
await cue(17);
await zoom(gh, 'main', await box(costTable), 1.35, 1100);
await to(gh, gh.locator('article td', { hasText: '35.3443' }).first(), 0.5, 0.5);
await settle();
await unzoom(gh, 'main', 10);
await hop(cdp, async () => {
  await gh.locator('article h2', { hasText: 'Try it' }).first().evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 70));
  await sleep(1000);
});
cdp = await capture(gh);
const tryBlock = gh.locator('article h2', { hasText: 'Try it' }).first().locator('xpath=following::pre[1]');
await jump(gh, 1100, 600);
await cue(18);
await zoom(gh, 'main', union(await box(gh.locator('article h2', { hasText: 'Try it' }).first()), await box(gh.locator('article h2', { hasText: 'Try it' }).first().locator('xpath=following::p[1]'))), 1.3, 1100);
await to(gh, tryBlock, 0.25, 0.7); await sleep(2500);
await move(gh, 700, 560);
await settle();

// ═════════ 20. close (home hero, with where to find it) ═════════
await hop(cdp, async () => { await front(home); await home.evaluate(() => window.scrollTo(0, 0)); await sleep(2500); });
cdp = await capture(home);
await jump(home, 980, 560);
await cue(19);
await move(home, 640, 300); await sleep(3500);
await caption(home, '<div style="font-size:22px;line-height:1.6">keyring-credit.vercel.app<br>github.com/SudeepGowda55/keyring-credit</div>', 'right:28px;bottom:100px;');
await move(home, 720, 470);
await settle();
await sleep(2500);
await cdp.send('Page.stopScreencast');
feed(prev, Z + clock() * 1000); // hold the last frame to the end of the take
ff.stdin.end();
await new Promise((r) => ff.on('close', r));

fs.writeFileSync(OUT + '/cues.json', JSON.stringify(cues));
fs.writeFileSync(OUT + '/pauses.json', JSON.stringify(pauses));
fs.writeFileSync(OUT + '/facts-site.json', JSON.stringify(facts, null, 1));
fs.writeFileSync(OUT + '/lines-src.json', JSON.stringify(LINES.map((l) => [l.label, l.text])));
console.log('frames', nFrames, 'written', written, 'seconds', clock().toFixed(1));
await b.close();
