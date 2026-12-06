// Records the split-screen live take (terminal left, browser right): the site intro (read-only), a live decline, a live quote, LIVE NOW and the ENS directory fresh.
// Sepolia. It follows the open's log (scripts/live-loan.ts ... open | tee LOG) and switches to each new thing the moment the
// chain has it: the model's terms on HCS, the oracles' votes, the 2-of-3 escrow, the signed safety exit, the atomic open, the
// lender's HCS trail, the loan's ENS name, the site. The terminal is shown once, small, as the trigger. Waits are cut in the edit
// (edit.py plays each scene only as long as its voice line). Helpers (pointer, screencast -> ffmpeg, cues, zoom) are record.mjs's.
// Usage: node record-live.mjs OUT_DIR SCRIPT.json LOG READY_FILE   (run where `playwright` resolves; ffmpeg on PATH)
//   It records the pre-roll (scenes 0-2), then writes READY_FILE; the runner starts the open only then. HEADLESS=1 for rehearsals.
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import fs from 'fs';

const [OUT, SCRIPT, LOG1, LOG2, READY1, READY2, WATCHLOG] = process.argv.slice(2);
if (!WATCHLOG) throw new Error('usage: node record-split.mjs OUT SCRIPT LOG1 LOG2 READY1 READY2 WATCHLOG');
let LOG = LOG1;
const SITE = 'https://keyring-credit.vercel.app';
const HOLD = 1;
const LINES = JSON.parse(fs.readFileSync(SCRIPT, 'utf8')); // [{label, text, say}], one per cue, in order
const est = LINES.map((l) => l.dur + 0.75); // measured voice + lead, gap, wipe and a little margin // demo kit estimate: chars / 14.5 + 1 s
fs.mkdirSync(OUT, { recursive: true });
const BADGE = 'LIVE';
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

const b = await chromium.launch({ headless: true, args: ['--window-size=1440,900', '--window-position=0,0', '--hide-scrollbars', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 4 / 3, timezoneId: 'UTC', locale: 'en-US' });
await ctx.addInitScript(INIT);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cues = [], pauses = [], facts = {};

// ───── frames: piped into ffmpeg as a constant 30 fps stream (each slot gets the latest frame) ─────
const FPS = 30;
const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x080a10,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', String(FPS),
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
    try { await page.goto(url.startsWith('http') ? url : SITE + url, { waitUntil: 'load', timeout: 30000 }); break; }
    catch (e) { if (k >= 2) throw e; console.log('  retry', url, String(e).split('\n')[0]); await sleep(5000); }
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

// ───── the live terminal: a small box over the page, fed from the open's log (never a key: lines that look like one are dropped) ─────
await ctx.addInitScript(`window.__term = (lines, mode) => {
  let t = document.getElementById('__term');
  if (!t) { t = document.createElement('div'); t.id = '__term'; document.documentElement.appendChild(t); }
  if (mode !== 'box') { t.style.display = 'none'; return; }
  t.style.cssText = 'display:block;position:fixed;right:22px;bottom:18px;width:640px;z-index:2147483645;pointer-events:none;background:rgba(8,10,16,.95);border:1px solid rgba(120,220,160,.6);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.3);font:500 12px/1.5 ui-monospace,Menlo,monospace;color:#d6eadc;padding:10px 12px;white-space:pre;overflow:hidden';
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  t.innerHTML = '<div style="color:#7be0a5;font-weight:700;letter-spacing:.08em;margin-bottom:5px">● LIVE AGENTS · scripts/live-loan.ts open · real testnet transactions</div>' +
    lines.slice(-9).map((l) => '<div style="overflow:hidden;text-overflow:ellipsis">' + esc(l) + '</div>').join('');
};`);
const SECRET = /(sk-[A-Za-z0-9_-]{8}|g[s]k_|[0-9a-fA-F]{64}|PRIVATE|_PK=|API_KEY)/;
let logLines = [], termMode = 'off';
function readLog() {
  if (!fs.existsSync(LOG)) return false;
  const all = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => l.trim());
  if (all.length === logLines.length) return false;
  logLines = all; return true;
}
async function pushTerm() {
  if (!cur) return;
  const safe = logLines.filter((l) => !SECRET.test(l)).map((l) => (l.length > 104 ? l.slice(0, 103) + '…' : l));
  await cur.evaluate(([l, m]) => window.__term && window.__term(l, m), [safe, termMode]).catch(() => {});
}
setInterval(() => { if (readLog() && termMode === 'box') void pushTerm(); }, 400);
async function waitLine(re, ms = 900000) {
  const t0 = Date.now();
  for (;;) {
    readLog();
    const hit = logLines.map((l) => l.match(re)).filter(Boolean).pop();
    if (hit) return hit;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + re);
    await sleep(300);
  }
}

// ───── the chain: wait until the mirror node has a new entity before showing it ─────
const MIRROR = 'https://testnet.mirrornode.hedera.com';
async function mirror(path, ms = 120000) {
  const t0 = Date.now();
  for (;;) {
    const r = await fetch(MIRROR + path).catch(() => null);
    if (r?.ok) { const j = await r.json(); if (!j.transactions || j.transactions.length) return j; }
    if (Date.now() - t0 > ms) throw new Error('mirror node has no ' + path);
    await sleep(1500);
  }
}
const dashed = (txId) => { const [a, t] = txId.split('@'); return `${a}-${t.replace('.', '-')}`; };
const txOf = (url) => url.split('/transaction/')[1];
const bodyText = async (p) => (await p.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
const save = () => { // after every scene: a crash keeps what was seen and the edit data so far
  fs.writeFileSync(OUT + '/facts.json', JSON.stringify(facts, null, 1));
  fs.writeFileSync(OUT + '/cues.json', JSON.stringify(cues)); fs.writeFileSync(OUT + '/pauses.json', JSON.stringify(pauses));
};
async function scrollToText(p, re, top = 90) {
  const l = p.getByText(re).first();
  await l.waitFor({ timeout: 8000 });
  await l.evaluate((el, top) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - top), top);
  await sleep(900);
  return l;
}
// HashScan transaction -> its Message tab (an HCS message, decoded)
async function hcsTx(url) {
  const p = await hashscan(url);
  await p.getByText('Message', { exact: true }).first().click();
  await p.getByText('SEQUENCE NUMBER', { exact: false }).first().waitFor({ timeout: 30000 });
  await sleep(1200);
  return p;
}
const hcsMsg = (txt) => { const m = txt.match(/SEQUENCE NUMBER (\d+) MESSAGE (\{.*?\}) RUNNING HASH/); return m ? { seq: Number(m[1]), json: JSON.parse(m[2]) } : null; };

// a scene: let the previous line finish, switch page (cut), cue this line, act. A failed step never stops the take.
let cdp = null;
async function scene(i, prep, act) {
  await settle();
  let p = null;
  try { p = await hop(cdp, prep); } catch (e) { console.log(`  scene ${i} prep failed: ${String(e.message).split('\n')[0]}`); }
  try { cdp = await capture(p ?? cur); } catch (e) { console.log(`  scene ${i} capture failed: ${e.message}`); }
  await pushTerm();
  await jump(cur, 1000, 420).catch(() => {});
  await cue(i);
  if (p) try { await act(p); } catch (e) { console.log(`  scene ${i} act failed: ${String(e.message).split('\n')[0]}`); }
  save();
}
const L = (label) => { const i = LINES.findIndex((l) => l.label.startsWith(label)); if (i < 0) throw new Error('no script line ' + label); return i; };
const pages = [];
const rowsZoom = async (p, s = 1.12) => { await sleep(300); await zoom(p, '#app', await box(p.locator('#live-now .live-rows').first()), s, 900).catch((e) => console.log('  zoom', e.message)); };
const keep = (p) => { pages.push(p); while (pages.length > 9) pages.shift().close().catch(() => {}); return p; };


// ═════════ the terminal: its own page and stream (term.mp4, 640x1080), same clock as master.mp4 ═════════
const ctxT = await b.newContext({ viewport: { width: 480, height: 810 }, deviceScaleFactor: 4 / 3 });
const T = await ctxT.newPage();
await T.setContent(`<html><body style="margin:0;background:#080a10;color:#d6eadc;font:500 11px/1.5 ui-monospace,Menlo,monospace;height:100vh;overflow:hidden">
<div id="h" style="padding:12px 14px 8px;color:#7be0a5;font-weight:700;letter-spacing:.06em;border-bottom:1px solid rgba(123,224,165,.35)"></div>
<div id="b" style="position:absolute;left:0;right:0;bottom:0;top:44px;padding:8px 14px;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;white-space:pre-wrap;word-break:break-all"></div></body></html>`);
const ffT = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-vf', 'scale=640:1080:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', String(FPS), `${OUT}/term.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
let wT = 0, prevT = null;
function feedT(buf, tMs) {
  if (Z === null) return;
  const slot = Math.floor(((tMs - Z) / 1000) * FPS);
  if (!prevT) while (wT < slot) { ffT.stdin.write(buf); wT++; }
  while (prevT && wT < slot) { ffT.stdin.write(prevT); wT++; }
  prevT = buf;
}
let termHead = '', termLines = [];
const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
async function paintT() {
  await T.evaluate(([h, l]) => { document.getElementById('h').textContent = h; document.getElementById('b').innerHTML = l; },
    [termHead, termLines.slice(-60).map((l) => `<div>${esc(l)}</div>`).join('')]).catch(() => {});
}
// watch mode: the agents' newest HCS messages from the mirror node, ages ticking, plus the watcher's log tail (older loans' lines left out)
const TOPICS = [['lender', '0.0.11754887'], ['oracle-a', '0.0.11754889'], ['oracle-b', '0.0.11754890'], ['oracle-d', '0.0.11755039']];
const newest = {};
let mode = 'watch';
setInterval(async () => {
  for (const [n, t] of TOPICS) {
    const r = await fetch(`${MIRROR}/api/v1/topics/${t}/messages?order=desc&limit=1`).catch(() => null);
    if (r?.ok) { const m = (await r.json()).messages?.[0]; if (m) { let type = ''; try { type = JSON.parse(Buffer.from(m.message, 'base64').toString()).type; } catch {} newest[n] = { seq: m.sequence_number, at: Number(m.consensus_timestamp), type }; } }
  }
}, 5000);
const OLD = /loan-(1\d|2[0-7])\b|SECRET/;
setInterval(() => {
  if (mode === 'watch') {
    termHead = '● LIVE AGENTS · running now · lender node + 3 oracles';
    const now = Date.now() / 1000;
    const top = TOPICS.map(([n, t]) => newest[n] ? `${n.padEnd(9)} HCS ${t} #${newest[n].seq} ${newest[n].type} · ${Math.max(0, Math.round(now - newest[n].at))} s ago` : `${n.padEnd(9)} HCS ${t} …`);
    let tail = [];
    try { tail = fs.readFileSync(WATCHLOG, 'utf8').split('\n').filter((l) => l.trim() && !OLD.test(l) && !SECRET.test(l)).slice(-14); } catch {}
    termLines = [...tail.map((l) => l.slice(0, 220)), '', '── newest message per agent (mirror node, live) ──', ...top];
  } else {
    readLog();
    termHead = '● LIVE AGENTS · scripts/live-loan.ts open · real testnet transactions';
    termLines = logLines.filter((l) => !SECRET.test(l)).map((l) => l.slice(0, 400));
  }
  void paintT();
}, 400);

// ═════════ helpers for following the chain live ═════════
const cutWait = (t0, t1, keepHead = 1.5, keepTail = 2.5) => { if (t1 - t0 > keepHead + keepTail + 1) pauses.push([t0 + keepHead, t1 - keepTail]); };
async function openS(url, w = 960) { // a browser page on the right half (960 wide); full width = 1440
  const p = await ctx.newPage();
  await p.setViewportSize({ width: w, height: 810 });
  for (let k = 0; ; k++) {
    try { await p.goto(url, { waitUntil: 'networkidle', timeout: 60000 }); break; }
    catch (e) { if (k >= 4) throw e; await sleep(3000); }
  }
  const rej = p.getByRole('button', { name: /^reject$/i });
  if (await rej.count()) { await rej.first().click().catch(() => {}); await sleep(400); }
  await sleep(1500);
  return keep(p);
}
const LENDER_TOPIC = 'https://hashscan.io/testnet/topic/0.0.11754887';
async function topicPage() {
  const p = await openS(LENDER_TOPIC);
  await p.getByText('Messages', { exact: true }).first().click().catch(() => {});
  await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 30000 });
  await scrollToText(p, /Topic Messages/, 60);
  return p;
}
const firstRow = async (p) => { const t = await bodyText(p); const i = t.indexOf('Topic Messages'); return t.slice(i, i + 700); };
// reload the lender topic until a new message of `type` sits on top (the mirror node has it); the long wait in between is cut
async function refreshUntil(p, type, logRe) {
  const t0 = clock();
  for (let k = 0; k < 90; k++) {
    readLog();
    if (logLines.some((l) => logRe.test(l)) && (await firstRow(p)).includes(`"type":"${type}"`)) break;
    await sleep(2500);
    await p.reload({ waitUntil: 'networkidle' }).catch(() => {});
    await p.getByText('Messages', { exact: true }).first().click().catch(() => {});
    await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 20000 }).catch(() => {});
    await scrollToText(p, /Topic Messages/, 60).catch(() => {});
    await sleep(1500);
  }
  const t1 = clock();
  cutWait(t0, t1, 4, 5);
  const m = (await firstRow(p)).match(/Topic Messages.*?(\d+) \d+:\d+/);
  return m ? Number(m[1]) : null;
}


// ═════════ helpers: keep something moving until the line's time is up ═════════
const left = () => est[last.i] * 1000 - (Date.now() - last.t);
async function wander(p, box_ = { x: 260, y: 200, w: 900, h: 420 }) {
  while (left() > 900) { await move(p, box_.x + rnd() * box_.w, box_.y + rnd() * box_.h).catch(() => {}); await sleep(150); }
}
async function scrollFor(p, dy, frac = 1) { // a slow scroll across the line's remaining time
  const ms = Math.max(600, left() * frac - 400); await flick(p, dy, ms).catch(() => {}); await sleep(ms);
}
async function go(p, url) { const t0 = clock(); await p.goto(url, { waitUntil: 'load', timeout: 30000 }).catch(() => {}); await sleep(2500); pauses.push([t0, clock() + 0.25]); }
const pageAt = async (url, scrollRe, top = 120) => { const p = keep(await open(url, 2000)); if (scrollRe) await scrollToText(p, scrollRe, top).catch(() => {}); await sleep(500); return p; };

// ═════════ the intro: one component per thing said ═════════
const home = keep(await open(SITE + '/', 2500));
cdp = await capture(home);
const cT = await ctxT.newCDPSession(T);
cT.on('Page.screencastFrame', (f) => { cT.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); feedT(Buffer.from(f.data, 'base64'), f.metadata.timestamp ? f.metadata.timestamp * 1000 : Date.now()); });
await cT.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 640, maxHeight: 1080, everyNthFrame: 1 });
await jump(home, 700, 300);
await cue(0);
await wander(home, { x: 300, y: 250, w: 700, h: 400 });
save();
await scene(1, async () => home, async (p) => { await scrollFor(p, 700); });
await scene(2, async () => { await scrollToText(home, /into everyone/, 160).catch(() => {}); return home; }, async (p) => { await move(p, 600, 380); await scrollFor(p, 500); });
await scene(3, async () => { const p = keep(await hashscan('https://hashscan.io/testnet/account/0.0.11754874')); return p; }, async (p) => { await move(p, 300, 120); await sleep(800); await wander(p, { x: 100, y: 120, w: 700, h: 400 }); });
await scene(4, async () => { await home.bringToFront(); await home.evaluate(() => window.scrollTo(0, 0)); await sleep(1200); return home; }, async (p) => {
  for (const n of ['borrower', 'lenders', 'committee']) { const l = p.getByText(n, { exact: true }).first(); if (await l.count()) { await to(p, l).catch(() => {}); await sleep(700); } }
  await wander(p);
});
await scene(5, async () => { await home.bringToFront(); await home.evaluate(() => window.scrollTo(0, 900)); await sleep(1500); return home; }, async (p) => { await scrollFor(p, 900); });
await scene(6, async () => { const p = keep(await open(SITE + '/run.html', 1500)); await p.locator('#quote-form').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 260)); await sleep(600); return p; }, async (p) => {
  await click(p, p.locator('#quote-form input[name=usdc]')); await p.keyboard.press('Meta+a'); await p.keyboard.type('8', { delay: 140 });
  await click(p, p.locator('#quote-form input[name=termDays]')); await p.keyboard.press('Meta+a'); await p.keyboard.type('10', { delay: 140 });
  await click(p, p.locator('#quote-form input[name=minLtv]')); await p.keyboard.type('0.3', { delay: 140 });
  await wander(p, { x: 400, y: 300, w: 600, h: 200 });
});
await scene(7, async () => { const p = keep(await hashscan('https://hashscan.io/testnet/topic/0.0.11754887')); await p.getByText('Messages', { exact: true }).first().click().catch(() => {}); await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => {}); await sleep(2500); await scrollToText(p, /Topic Messages/, 60).catch(() => {}); return p; }, async (p) => { await move(p, 700, 300); await scrollFor(p, 600); });
await scene(8, async () => { const p = keep(await open(SITE + '/run.html#live-now', 2000)); await p.locator('#live-now .live-rows').first().waitFor({ timeout: 60000 }).catch(() => {}); await p.locator('#live-now').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 90)); await sleep(600); return p; }, async (p) => {
  for (const n of ['oracle-a.keyring-credit.eth', 'oracle-b.keyring-credit.eth', 'oracle-d.keyring-credit.eth']) { await to(p, p.locator('#live-now').getByText(n, { exact: true }).first()).catch(() => {}); await sleep(900); }
  await wander(p, { x: 300, y: 250, w: 800, h: 250 });
});
let how = null;
await scene(9, async () => { how = keep(await open(SITE + '/how.html', 2500)); await how.locator('#tree').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 150)); await sleep(700); return how; }, async (p) => {
  await to(p, p.locator('#tree'), 0.5, 0.3); await sleep(500); await wander(p, { x: 250, y: 200, w: 500, h: 300 });
});
await scene(10, async () => how, async (p) => {
  for (const n of ['borrower', 'lender agent', 'committee']) { const l = p.locator('#tree').getByText(n, { exact: false }).first(); if (await l.count()) { await click(p, l).catch(() => {}); await sleep(1100); } }
  await wander(p, { x: 250, y: 200, w: 500, h: 300 });
});
await scene(11, async () => how, async (p) => { const l = p.locator('#tree').getByText('borrower', { exact: false }).first(); await click(p, l).catch(() => {}); await sleep(700); await wander(p, { x: 600, y: 250, w: 500, h: 250 }); });
await scene(12, async () => { await how.getByText('Signed at birth', { exact: false }).first().evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 60)).catch(() => {}); await sleep(500); return how; }, async (p) => {
  for (const n of ['open', 'maturity', '+1 day grace', 'exit fires']) { const l = p.getByText(n, { exact: true }).first(); if (await l.count()) { await to(p, l).catch(() => {}); await sleep(1300); } }
  await wander(p, { x: 200, y: 400, w: 1000, h: 200 });
});
await scene(13, async () => { const p = keep(await open(SITE + '/run.html#ens-live', 2000)); await p.locator('#ens-live').getByText(/DIRECTORY/).first().waitFor({ timeout: 60000 }).catch(() => {}); await p.locator('#ens-live').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 80)); await sleep(700); return p; }, async (p) => { await move(p, 500, 300); await scrollFor(p, 260); });
await scene(14, async () => { const p = keep(await open('https://sepolia.app.ens.domains/lender.keyring-credit.eth', 3000)); const no = p.getByRole('button', { name: /no thanks/i }); if (await no.count()) await no.first().click().catch(() => {}); await sleep(600); return p; }, async (p) => { await move(p, 500, 300); await scrollFor(p, 600); });

// ═════════ loan-29 in the explorers (no new transactions) ═════════
await scene(15, async () => { const p = keep(await hashscan('https://hashscan.io/testnet/account/0.0.11764111')); return p; }, async (p) => {
  await click(p, p.getByText('See details', { exact: false }).first()).catch(() => {});
  await sleep(900);
  const ths = p.getByText('THRESHOLD (2 of 3)', { exact: false });
  await to(p, ths.first(), 0.3, 0.5).catch(() => {}); await sleep(1300);
  if (await ths.count() > 1) await to(p, ths.nth(1), 0.3, 0.5).catch(() => {});
  await wander(p, { x: 150, y: 300, w: 600, h: 250 });
});
await scene(16, async () => { const p = keep(await hashscan('https://hashscan.io/testnet/schedule/0.0.11764112')); return p; }, async (p) => {
  const s = p.getByText(/^Signature \d+$/).first();
  if (await s.count()) await s.evaluate((el) => window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 150, behavior: 'smooth' })).catch(() => {});
  await sleep(1200); await move(p, 500, 400); await sleep(1300);
  await go(p, 'https://hashscan.io/testnet/transaction/0.0.11754874@1796569146.466952676');
  await scrollToText(p, /^Hbar Transfers$|^Transfers$/, 70).catch(() => {});
  await wander(p, { x: 200, y: 200, w: 900, h: 250 });
});
await scene(17, async () => { const p = keep(await open('https://sepolia.app.ens.domains/loan-29.keyring-credit.eth', 3000)); const no = p.getByRole('button', { name: /no thanks/i }); if (await no.count()) await no.first().click().catch(() => {}); await p.getByText('hedera.escrow', { exact: true }).first().evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 300)).catch(() => {}); await sleep(600); return p; }, async (p) => {
  await move(p, 500, 400); await sleep(1600);
  const l = p.getByText('lender.keyring-credit.eth', { exact: false }).first();
  if (await l.count()) { await click(p, l).catch(() => {}); const t0 = clock(); await sleep(2500); pauses.push([t0 + 0.3, clock()]); }
  else await go(p, 'https://sepolia.app.ens.domains/lender.keyring-credit.eth');
  await scrollFor(p, 500);
});
await settle();
await sleep(1200);
await cdp.send('Page.stopScreencast').catch(() => {});
await cT.send('Page.stopScreencast').catch(() => {});
feed(prev, Z + clock() * 1000); feedT(prevT, Z + clock() * 1000);
ff.stdin.end(); ffT.stdin.end();
await Promise.all([new Promise((r) => ff.on('close', r)), new Promise((r) => ffT.on('close', r))]);
save();
console.log('seconds', clock().toFixed(1));
await b.close();
process.exit(0);
