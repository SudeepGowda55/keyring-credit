// Shared page chrome: nav, smooth scroll, the key-cutting page transition, the key cursor, engraved headlines, key-tag buttons.
import "./styles.css";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";

gsap.registerPlugin(ScrollTrigger);
export { gsap, ScrollTrigger };
export const REPO = "https://github.com/SudeepGowda55/keyring-credit";
export const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
export const fine = matchMedia("(hover: hover) and (pointer: fine)").matches;
export const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector(s) as T;
export const $$ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll(s)] as T[];
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const KEYS = { borrower: "#ff5a1f", lender: "#1f6bff", oracle: "#7b2bff", hold: "#00a676", seize: "#e5133a", ink: "#0b1020", hbar: "#12141c" };

const ringMark = `<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="24" r="12" fill="none" stroke="currentColor" stroke-width="4"/>
<path d="M22 34 16 50" stroke="${KEYS.borrower}" stroke-width="5" stroke-linecap="round"/><path d="M32 36v16" stroke="${KEYS.lender}" stroke-width="5" stroke-linecap="round"/>
<path d="M42 34l6 16" stroke="${KEYS.oracle}" stroke-width="5" stroke-linecap="round"/></svg>`;
const ghMark = `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`;

export function chrome(page: "home" | "run" | "how", main: string) {
  const link = (href: string, name: string, id: string) => `<a href="${href}" ${page === id ? 'aria-current="page"' : ""}>${name}</a>`;
  $("#app").innerHTML = `
  <header class="nav">
    <a class="brand" href="/" aria-label="Keyring Credit home">${ringMark}<span>Keyring Credit</span></a>
    <nav class="links" aria-label="Main">${link("/", "Story", "home")}${link("/run.html", "The run", "run")}${link("/how.html", "How it works", "how")}</nav>
    <a class="gh" href="${REPO}" target="_blank" rel="noreferrer" aria-label="GitHub repository">${ghMark}</a>
  </header>
  <main>${main}</main>
  <footer class="wrap foot">
    <span>Keyring Credit · HBAR-backed USDC loans with no lending contract · Hedera + ENS</span>
    <span>No pool. No contract. Any two keys of three.</span>
  </footer>
  <div class="bit" aria-hidden="true"></div>`;
  smooth();
  transitions();
  cursor();
  tags();
  reveals();
  engraveAll();
}

export let lenis: Lenis | null = null;
function smooth() {
  if (reduced) return;
  lenis = new Lenis({ lerp: 0.1 });
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((t) => lenis!.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
}

// Key-cutting transition: a blade whose top edge is cut to the destination's own bitting rises over the page,
// shows where you are going, then the new page lifts it away.
function bitting(name: string, w: number, h: number) {
  const cuts = 9, step = w / cuts;
  let d = `M0 ${h + 120} L0 60`;
  for (let i = 0; i < cuts; i++) {
    const depth = 20 + ((name.charCodeAt(i % name.length) * (i + 3)) % 90);
    d += ` L${i * step + step * 0.3} ${depth} L${i * step + step * 0.7} ${depth} L${(i + 1) * step} 60`;
  }
  return `${d} L${w} ${h + 120} Z`;
}
function paintBit(name: string) {
  const el = $(".bit");
  const w = innerWidth, h = innerHeight;
  el.innerHTML = `<svg viewBox="0 0 ${w} ${h + 120}" preserveAspectRatio="none"><path d="${bitting(name, w, h)}" fill="${KEYS.ink}"/>
    <path d="${bitting(name, w, h)}" fill="none" stroke="${KEYS.borrower}" stroke-width="2" transform="translate(0 -3)"/></svg>
    <div class="dest"><span class="label">cutting the key to</span><b>${esc(name)}</b></div>`;
  return el;
}
const names: Record<string, string> = { "/": "the story", "/index.html": "the story", "/run.html": "the recorded run", "/how.html": "how it works" };
function transitions() {
  const arriving = sessionStorage.getItem("kc-bit");
  if (arriving && !reduced) {
    sessionStorage.removeItem("kc-bit");
    const el = paintBit(arriving);
    gsap.set(el, { visibility: "visible", yPercent: 0 });
    gsap.to(el, { yPercent: -112, duration: 0.9, ease: "power3.inOut", delay: 0.15, onComplete: () => { gsap.set(el, { visibility: "hidden" }); } });
  }
  document.addEventListener("click", (e) => {
    const a = (e.target as Element).closest("a") as HTMLAnchorElement | null;
    if (!a || a.target || e.metaKey || e.ctrlKey || a.origin !== location.origin || a.pathname === location.pathname || reduced) return;
    e.preventDefault();
    const name = names[a.pathname] ?? "the page";
    const el = paintBit(name);
    sessionStorage.setItem("kc-bit", name);
    gsap.fromTo(el, { visibility: "visible", yPercent: 112 }, { yPercent: 0, duration: 0.75, ease: "power3.inOut", onComplete: () => { location.href = a.href; } });
  });
}

// Key cursor: a small key that points where you move, turns a quarter in the lock over anything clickable.
function cursor() {
  if (!fine || reduced) return;
  document.body.classList.add("has-kcursor");
  const c = document.createElement("div");
  c.className = "kcursor";
  c.innerHTML = `<svg viewBox="0 0 34 34" aria-hidden="true"><g transform="rotate(-45 17 17)"><circle cx="9" cy="17" r="6" fill="none" stroke="${KEYS.ink}" stroke-width="2.4"/>
    <path d="M15 17h16M25 17v4M28 17v3" stroke="${KEYS.ink}" stroke-width="2.4" stroke-linecap="round"/><circle cx="9" cy="17" r="2" fill="${KEYS.borrower}"/></g></svg><span class="tip">turn</span>`;
  c.style.opacity = "0";
  document.body.appendChild(c);
  let x = innerWidth / 2, y = innerHeight / 2, tx = x, ty = y, ang = 0;
  addEventListener("pointermove", (e) => {
    tx = e.clientX; ty = e.clientY;
    c.style.opacity = "1";
    const t = (e.target as Element).closest("a,button,[data-key]");
    c.classList.toggle("on", !!t);
    (c.querySelector(".tip") as HTMLElement).textContent = t?.getAttribute("data-tip") ?? "turn";
  });
  addEventListener("pointerdown", () => gsap.fromTo(c, { scale: 0.8 }, { scale: 1, duration: 0.4, ease: "back.out(3)" }));
  gsap.ticker.add(() => {
    const dx = tx - x, dy = ty - y;
    x += dx * 0.3; y += dy * 0.3;
    if (Math.hypot(dx, dy) > 2) ang += (Math.atan2(dy, dx) * 57.3 + 45 - ang) * 0.12;
    c.style.transform = `translate(${x}px, ${y}px) rotate(${c.classList.contains("on") ? 0 : ang * 0.25}deg)`;
  });
}

// Key-tag buttons: punched hole + swinging ring, a little magnetic pull, a press ripple.
export function tags(root: ParentNode = document) {
  for (const b of $$(".tag", root)) {
    if (b.dataset.tag) continue;
    b.dataset.tag = "1";
    b.insertAdjacentHTML("afterbegin", `<i class="hole"></i>`);
    b.addEventListener("pointerdown", (e) => {
      const r = b.getBoundingClientRect(), s = Math.max(r.width, r.height) * 2;
      const rip = document.createElement("span");
      rip.className = "rip";
      Object.assign(rip.style, { width: `${s}px`, height: `${s}px`, left: `${e.clientX - r.left - s / 2}px`, top: `${e.clientY - r.top - s / 2}px` });
      b.appendChild(rip);
      setTimeout(() => rip.remove(), 700);
    });
    if (!fine || reduced) continue;
    b.addEventListener("pointermove", (e) => {
      const r = b.getBoundingClientRect();
      gsap.to(b, { x: (e.clientX - r.left - r.width / 2) * 0.18, y: (e.clientY - r.top - r.height / 2) * 0.25, duration: 0.4 });
    });
    b.addEventListener("pointerleave", () => gsap.to(b, { x: 0, y: 0, duration: 0.6, ease: "elastic.out(1, 0.4)" }));
  }
}

export function reveals(root: ParentNode = document) {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { rootMargin: "0px 0px -10% 0px" });
  $$(".rv", root).forEach((el) => io.observe(el));
}

// Engraved headline: every [data-engrave] line is cut left to right by a hot cutter that cools to ink, with sparks.
export function engrave(el: HTMLElement, delay = 0) {
  const lines = $$(".ln", el);
  el.classList.add("engrave");
  if (reduced) { el.classList.add("done"); return; }
  lines.forEach((ln, i) => {
    if (!ln.querySelector(".cut")) ln.innerHTML = `<span class="cut">${ln.innerHTML}</span><i class="head"></i>`;
    const st = { p: 0 };
    gsap.to(st, {
      p: 100, duration: 0.9 + ln.textContent!.length * 0.018, ease: "power2.inOut", delay: delay + i * 0.32,
      onStart: () => ln.style.setProperty("--o", "1"),
      onUpdate: () => {
        ln.style.setProperty("--p", `${st.p}%`);
        if (Math.random() < 0.35) spark(ln, st.p);
      },
      onComplete: () => { ln.style.setProperty("--o", "0"); if (i === lines.length - 1) setTimeout(() => el.classList.add("done"), 400); },
    });
  });
}
function spark(ln: HTMLElement, p: number) {
  const s = document.createElement("i");
  s.className = "spark";
  s.style.left = `${p}%`;
  s.style.top = `${30 + Math.random() * 40}%`;
  ln.appendChild(s);
  gsap.to(s, { x: -10 - Math.random() * 30, y: (Math.random() - 0.3) * 40, opacity: 0, duration: 0.5 + Math.random() * 0.4, ease: "power1.out", onComplete: () => s.remove() });
}
function engraveAll() {
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { engrave(e.target as HTMLElement); io.unobserve(e.target); } }));
  $$("[data-engrave]").forEach((el) => io.observe(el));
}

// Counters that count up when they scroll into view.
export function counters(root: ParentNode = document) {
  for (const el of $$("[data-count]", root)) {
    const to = Number(el.dataset.count), dec = Number(el.dataset.dec ?? 0), o = { v: 0 };
    ScrollTrigger.create({ trigger: el, start: "top 90%", once: true,
      onEnter: () => gsap.to(o, { v: to, duration: reduced ? 0 : 1.6, ease: "power2.out", onUpdate: () => { el.textContent = o.v.toFixed(dec); } }) });
  }
}
