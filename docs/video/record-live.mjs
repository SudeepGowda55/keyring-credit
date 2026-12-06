// Records the LIVE Keyring Credit video: the real loan open by the running agents, as it happens on Hedera testnet and ENS
// Sepolia. It follows the open's log (scripts/live-loan.ts ... open | tee LOG) and switches to each new thing the moment the
// chain has it: the model's terms on HCS, the oracles' votes, the 2-of-3 escrow, the signed safety exit, the atomic open, the
// lender's HCS trail, the loan's ENS name, the site. The terminal is shown once, small, as the trigger. Waits are cut in the edit
// (edit.py plays each scene only as long as its voice line). Helpers (pointer, screencast -> ffmpeg, cues, zoom) are record.mjs's.
// Usage: node record-live.mjs OUT_DIR SCRIPT.json LOG READY_FILE   (run where `playwright` resolves; ffmpeg on PATH)
//   It records the pre-roll (scenes 0-2), then writes READY_FILE; the runner starts the open only then. HEADLESS=1 for rehearsals.
import { chromium } from 'playwright';
import { spawn } from 'child_process';
import fs from 'fs';

const [OUT, SCRIPT, LOG, READY] = process.argv.slice(2);
if (!READY) throw new Error('usage: node record-live.mjs OUT_DIR SCRIPT.json LOG READY_FILE');
const SITE = 'https://keyring-credit.vercel.app';
const HOLD = 1.12;
const LINES = JSON.parse(fs.readFileSync(SCRIPT, 'utf8')); // [{label, text, say}], one per cue, in order
const est = LINES.map((l) => l.say.length / 14.5 + 1); // demo kit estimate: chars / 14.5 + 1 s
fs.mkdirSync(OUT, { recursive: true });
const BADGE = process.env.BADGE ?? 'LIVE · Hedera testnet · ENS on Sepolia · 6 Dec 2026 · waits cut';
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

const b = await chromium.launch({ headless: !!process.env.HEADLESS, args: ['--window-size=1440,900', '--window-position=0,0', '--hide-scrollbars', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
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
  await l.waitFor({ timeout: 30000 });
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
const keep = (p) => { pages.push(p); while (pages.length > 4) pages.shift().close().catch(() => {}); return p; };

// ═════════ pre-roll: the decline on HCS, what it is, the agents running now ═════════
const DECLINE = process.env.DECLINE_TX ?? 'https://hashscan.io/testnet/transaction/0.0.11754874@1796559102.085533494'; // HCS #127
const first = keep(await hcsTx(DECLINE));
cdp = await capture(first);
facts.decline = hcsMsg(await bodyText(first));
await jump(first, 1000, 420);
await cue(L('Hook'));
try {
  const r = first.getByText('"reasoning"', { exact: false }).first();
  await r.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 300));
  await caption(first, `lender agent · gpt-5.4 · HCS #${facts.decline?.seq} · <span style="color:#ff8a7a">DECLINE</span>`, 'right:28px;top:96px;');
  await to(first, r, 0.4, 0.5);
} catch (e) { console.log('  hook act', e.message); }
save();

// the live ENS directory panel (read in the browser from Sepolia + the mirror node), cropped to its agents
await scene(L('What it is'), async () => {
  const p = keep(await open(SITE + '/run.html#ens-live', 2000));
  await p.locator('#ens-live').getByText(/DIRECTORY/).first().waitFor({ timeout: 60000 });
  await p.locator('#ens-live').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 80));
  await sleep(900);
  return p;
}, async (p) => {
  const bb = await box(p.locator('#ens-live'));
  await zoom(p, '#app', { x: bb.x, y: bb.y, width: Math.min(bb.width, 1200), height: 460 }, 1.12, 1000);
  await move(p, 760, 330); await sleep(2500); await move(p, 820, 470);
});
let live = null;
await scene(L('Agents running'), async () => {
  live = keep(await open(SITE + '/run.html#live-now', 2000));
  await live.locator('#live-now .live-rows').first().waitFor({ timeout: 60000 });
  await live.locator('#live-now').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 90));
  await sleep(800);
  return live;
}, async (p) => {
  facts.liveNow = await text(p.locator('#live-now'));
  await rowsZoom(p);
  for (const n of ['lender.keyring-credit.eth', 'oracle-a.keyring-credit.eth', 'oracle-b.keyring-credit.eth', 'oracle-d.keyring-credit.eth']) {
    await to(p, p.locator('#live-now').getByText(n, { exact: true }).first(), 0.5, 0.5); await sleep(900);
  }
});
await settle();

// ═════════ the open, live ═════════
fs.writeFileSync(READY, new Date().toISOString()); // the runner starts the open now
console.log('READY: start the open');
const start = await waitLine(/===== live loan: (.*) =====/);
facts.request = start[1];
termMode = 'box';
await scene(L('Live: a new loan'), async () => { await front(live); return live; }, async (p) => {
  await pushTerm();
  await sleep(3000);
});

// a decline is posted to HCS and the runner retries; the take follows whichever terms message comes next
const termsLine = await waitLine(/HCS \S+ <- terms: SUCCESS \((\S+)\)/);
termMode = 'off';
facts.declinedBeforeTerms = logLines.filter((l) => /DECLINED/.test(l));
await scene(L('The model prices it'), async () => keep(await hcsTx(termsLine[1])), async (p) => {
  const m = hcsMsg(await bodyText(p)); facts.terms = m;
  const r = p.getByText('"reasoning"', { exact: false }).first();
  await r.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 330));
  await caption(p, `lender agent · ${m?.json?.model} · live CoinGecko data · HCS #${m?.seq}`, 'right:28px;top:96px;');
  await to(p, p.getByText('"terms"', { exact: false }).first(), 0.5, 0.5); await sleep(1800);
  await to(p, r, 0.4, 0.5);
});

await scene(L('Oracles keep voting'), async () => {
  const p = keep(await hashscan('https://hashscan.io/testnet/topic/0.0.11754889'));
  await p.getByText('Messages', { exact: true }).first().click();
  await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 30000 });
  await scrollToText(p, /Topic Messages/, 80);
  return p;
}, async (p) => {
  const t = await bodyText(p);
  facts.oracleVotes = [...t.matchAll(/(\d+) (\d+:\d+:\d+\.\d+ [AP]M\w{3} \d+, \d+, UTC) 1\/1 (\{"type":"watch".*?\})(?= \d+ \d+:|$| Rows)/g)].slice(0, 6)
    .map((m) => { try { const j = JSON.parse(m[3]); return { seq: Number(m[1]), at: m[2], loan: j.loan, vote: j.vote, model: j.model, price: j.price }; } catch { return { seq: Number(m[1]), at: m[2] }; } });
  await caption(p, 'oracle-a · its own HCS topic · watch votes on loan-25, 26, 27', 'right:28px;top:96px;');
  await move(p, 760, 420); await sleep(1500); await flick(p, 260, 1800);
});

const escLine = await waitLine(/create escrow \(2-of-3.*\): SUCCESS \((\S+)\)/);
await scene(L('Escrow'), async () => {
  const tx = await mirror(`/api/v1/transactions/${dashed(txOf(escLine[1]))}`);
  facts.escrow = tx.transactions[0].entity_id;
  await mirror(`/api/v1/accounts/${facts.escrow}`);
  const p = keep(await hashscan(`https://hashscan.io/testnet/account/${facts.escrow}`));
  await p.getByText('See details', { exact: false }).first().click();
  await p.getByText('THRESHOLD (2 of 3)', { exact: false }).first().waitFor({ timeout: 30000 });
  await sleep(800);
  return p;
}, async (p) => {
  facts.escrowKey = (await bodyText(p)).match(/THRESHOLD \(2 of 3\).{0,420}/)?.[0];
  await caption(p, `escrow ${facts.escrow} · key 2 of 3: borrower · lender agent · committee 2 of 3 (from ENS)`, 'left:28px;top:96px;');
  const ths = p.getByText('THRESHOLD (2 of 3)', { exact: false });
  await to(p, ths.first(), 0.3, 0.5); await sleep(1500);
  if (await ths.count() > 1) await to(p, ths.nth(1), 0.3, 0.5);
});

const exitLine = await waitLine(/exit schedule (0\.0\.\d+)/);
facts.exitSchedule = exitLine[1];
facts.exitAt = (await waitLine(/schedule safety exit ([\d.]+) HBAR at (\S+):/)).slice(1, 3);
const signed = await waitLine(/exit \S+ signed by the lender agent and, from their own processes, (.*)$/, 240000).catch(() => null);
facts.exitSigners = signed?.[1] ?? null;
await scene(L('Safety exit'), async () => {
  await mirror(`/api/v1/schedules/${facts.exitSchedule}`);
  const p = keep(await hashscan(`https://hashscan.io/testnet/schedule/${facts.exitSchedule}`));
  await p.getByText('keyring-credit safety exit', { exact: false }).first().waitFor({ timeout: 30000 });
  return p;
}, async (p) => {
  await caption(p, `safety exit ${facts.exitSchedule} · ${facts.exitAt[0]} HBAR back to the borrower · ${facts.exitAt[1].slice(0, 16).replace('T', ' ')} UTC<br>signed by the lender agent + ${facts.exitSigners ?? '…'}`, 'right:28px;top:96px;');
  await to(p, p.getByText('keyring-credit safety exit', { exact: false }).first(), 0.5, 0.5); await sleep(2200);
  const s1 = p.getByText('Signature 1', { exact: true }).first();
  if (await s1.count()) {
    await s1.evaluate((el) => window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 120, behavior: 'smooth' })); await sleep(1500);
    facts.exitSignatures = ((await bodyText(p)).match(/Signature \d+/g) ?? []).length;
    await to(p, s1, 0.5, 0.5);
  }
});

const openLine = await waitLine(/OPEN \(atomic: collateral in \+ approved USDC out\): SUCCESS \((\S+)\)/);
facts.openTx = txOf(openLine[1]);
await scene(L('Atomic open'), async () => {
  await mirror(`/api/v1/transactions/${dashed(facts.openTx)}`);
  const p = keep(await hashscan(openLine[1]));
  await scrollToText(p, /^Hbar Transfers$|^Transfers$/, 70);
  return p;
}, async (p) => {
  facts.openTransfers = (await bodyText(p)).match(/Hbar Transfers.{0,700}/)?.[0];
  await caption(p, 'ONE atomic transaction · 5 HBAR in · test USDC out of the lender\'s allowance', 'right:28px;top:20px;');
  await move(p, 700, 420); await sleep(2000); await move(p, 900, 560);
});

await scene(L('HCS trail'), async () => {
  const p = keep(await hashscan('https://hashscan.io/testnet/topic/0.0.11754887'));
  await p.getByText('Messages', { exact: true }).first().click();
  await p.getByText('Topic Messages', { exact: false }).first().waitFor({ timeout: 30000 });
  await scrollToText(p, /Topic Messages/, 80);
  return p;
}, async (p) => {
  facts.lenderTopic = (await bodyText(p)).match(/Topic Messages.{0,900}/)?.[0];
  await caption(p, 'lender agent · HCS 0.0.11754887 · terms → sign-exit → open', 'right:28px;top:96px;');
  await move(p, 700, 380); await sleep(1500); await flick(p, 200, 1600);
});

const done = await waitLine(/LIVE LOAN OPEN: (loan-\d+\.keyring-credit\.eth) \| (.*)$/);
facts.name = done[1]; facts.summary = done[2];
await scene(L('ENS record'), async () => {
  const p = keep(await open(`https://sepolia.app.ens.domains/${facts.name}`, 3000));
  const no = p.getByRole('button', { name: /no thanks/i }); if (await no.count()) { await no.first().click().catch(() => {}); await sleep(500); }
  for (let k = 0; k < 6 && !(await p.getByText('hedera.escrow', { exact: false }).count()); k++) { await sleep(10000); if (k % 2) await p.reload({ waitUntil: 'networkidle' }).catch(() => {}); }
  await p.getByText('hedera.escrow', { exact: true }).first().evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 300)).catch(() => {});
  await sleep(900);
  return p;
}, async (p) => {
  facts.ensRecords = (await bodyText(p)).match(/Other records.{0,900}/)?.[0];
  await caption(p, `${facts.name} · Sepolia · terms in text records`, 'right:28px;top:96px;');
  for (const k of ['terms.ltv', 'terms.liqLtv', 'hedera.escrow', 'hedera.exitSchedule', 'loan.maturity']) {
    const l = p.getByText(k, { exact: true }).first(); if (await l.count()) { await to(p, l, 0.5, 0.5); await sleep(700); }
  }
});

await scene(L('The site sees it'), async () => {
  const p = keep(await open(SITE + '/run.html#ens-live', 2000));
  const row = p.locator('#ens-live').getByText(facts.name.split('.')[0], { exact: false }).first();
  await row.waitFor({ timeout: 90000 });
  await row.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 300));
  await sleep(900);
  return p;
}, async (p) => {
  facts.ensLiveRow = await text(p.locator('#ens-live').getByText(facts.name.split('.')[0], { exact: false }).first().locator('xpath=ancestor::*[self::tr or contains(@class,"row")][1]')).catch(() => null);
  const bb = await box(p.locator('#ens-live').getByText(facts.name, { exact: true }).first()).catch(() => null);
  if (bb) await zoom(p, '#app', { x: bb.x - 30, y: bb.y - 40, width: 440, height: 210 }, 1.8, 1000);
  await move(p, 720, 420);
});

await scene(L('Close'), async () => {
  const p = keep(await open(SITE + '/run.html#live-now', 2000));
  await p.locator('#live-now .live-rows').first().waitFor({ timeout: 60000 });
  await p.locator('#live-now').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 90));
  await sleep(800);
  return p;
}, async (p) => {
  facts.liveNowEnd = await text(p.locator('#live-now'));
  await rowsZoom(p);
  await to(p, p.locator('#live-now').getByText('lender.keyring-credit.eth', { exact: true }).first(), 0.5, 0.5); await sleep(1500);
  await caption(p, '<div style="font-size:22px;line-height:1.6">keyring-credit.vercel.app</div>', 'right:28px;top:90px;');
});
await settle();
await sleep(2500);
await cdp.send('Page.stopScreencast').catch(() => {});
feed(prev, Z + clock() * 1000); // hold the last frame to the end of the take
ff.stdin.end();
await new Promise((r) => ff.on('close', r));
fs.writeFileSync(OUT + '/cues.json', JSON.stringify(cues));
fs.writeFileSync(OUT + '/pauses.json', JSON.stringify(pauses));
fs.writeFileSync(OUT + '/lines-src.json', JSON.stringify(LINES.map((l) => [l.label, l.text])));
fs.writeFileSync(OUT + '/log.txt', logLines.filter((l) => !SECRET.test(l)).join('\n'));
save();
console.log('frames', nFrames, 'written', written, 'seconds', clock().toFixed(1));
await b.close();
process.exit(0);
