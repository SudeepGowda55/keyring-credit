// Writes the three HTML shells with server-visible meta tags (crawlers do not run JS). Run: node scripts/pages.mjs
import { writeFileSync } from "node:fs";
const SITE = "https://keyring-credit.vercel.app"; // shortcut: placeholder domain until deploy, then update here and in public/
const pages = [
  { file: "index.html", path: "/", title: "Keyring Credit · Any two keys of three", entry: "home",
    desc: "HBAR-backed USDC loans on Hedera with no lending contract: a 2-of-3 keyed escrow, native allowances and AI agents that price loans and vote on liquidations." },
  { file: "run.html", path: "/run.html", title: "The recorded run · Keyring Credit", entry: "run",
    desc: "Replay of a real end-to-end run on Hedera testnet: five loans and a declined quote (one repaid only with dust and liquidated at maturity), the lender agent's terms, the oracle committee's votes and the HCS audit trail." },
  { file: "how.html", path: "/how.html", title: "How it works · Keyring Credit", entry: "how",
    desc: "How Keyring Credit works: a 2-of-3 escrow key, one atomic transfer to open, an immutable safety exit, and the honest limits of the design." },
];
for (const p of pages) writeFileSync(new URL(`../${p.file}`, import.meta.url), `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title}</title>
<meta name="description" content="${p.desc}">
<link rel="canonical" href="${SITE}${p.path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Keyring Credit">
<meta property="og:title" content="${p.title}">
<meta property="og:description" content="${p.desc}">
<meta property="og:url" content="${SITE}${p.path}">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="627">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${p.title}">
<meta name="twitter:description" content="${p.desc}">
<meta name="twitter:image" content="${SITE}/og.png">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="theme-color" content="#f4f6fb">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bodoni+Moda:ital,opsz,wght@0,6..96,400..900;1,6..96,400..900&family=Rethink+Sans:wght@400..800&family=Sono:wght@400..600&display=swap" rel="stylesheet">
</head>
<body data-page="${p.entry}">
<div id="app"></div>
<script type="module" src="/src/${p.entry}.ts"></script>
</body>
</html>
`);
writeFileSync(new URL("../public/robots.txt", import.meta.url), `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE}/sitemap.xml\n`);
writeFileSync(new URL("../public/sitemap.xml", import.meta.url), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map((p) => `  <url><loc>${SITE}${p.path}</loc></url>`).join("\n")}\n</urlset>\n`);
console.log("pages written");
