"""make-term.py IN.cast OUT.html MARKERS.json [TITLE] [NOTE]: a page that plays a recorded terminal run at normal speed.
Waits longer than GAP seconds are cut to KEEP seconds, and each cut is labelled on screen ("cut: 25 s of waiting").
MARKERS.json is a list of regexes; the player pauses where each first matches, so the recorder can hold for the voice.
Adapted from the demo kit's make-term.py. GAP and KEEP come from the environment (default 1.5 s and 0.5 s)."""
import json, os, re, sys

GAP, KEEP = float(os.environ.get("GAP", 1.5)), float(os.environ.get("KEEP", 0.5))
src, dest, mk = sys.argv[1], sys.argv[2], json.load(open(sys.argv[3])) if sys.argv[3] != '-' else []
lines = open(src).read().splitlines()
head, events = lines[0], [json.loads(l) for l in lines[1:]]
out, cuts, shift, prev, seen = [], [], 0.0, 0.0, ""
for t, kind, data in events:
    gap = t - prev
    if gap > GAP:
        shift += gap - KEEP
        cuts.append([round(t - shift - KEEP, 3), round(gap - KEEP)])
    prev = t
    out.append([round(t - shift, 4), kind, data])
out.append([round(out[-1][0] + 0.8, 4), "o", "\u001b[0m"])  # a short tail, so a marker on the last line still fires
markers, text, pos = [], "", 0
for t, _, data in out:
    text += re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", data)
    while pos < len(mk) and re.search(mk[pos], text):
        markers.append([t + 0.05, mk[pos]]); pos += 1
assert pos == len(mk), f"marker not found: {mk[pos]}"
cast = head + "\n" + "\n".join(json.dumps(e) for e in out) + "\n"
html = """<!doctype html><meta charset="utf-8"><title>Keyring Credit · terminal</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/asciinema-player@3.10.0/dist/bundle/asciinema-player.css">
<style>
html,body{margin:0;height:100%;background:#07080b;font-family:ui-monospace,Menlo,monospace}
.wrap{position:absolute;inset:26px 36px 24px;display:flex;flex-direction:column;gap:12px}
.bar{position:relative;z-index:5;background:#07080b;box-shadow:0 -40px 0 14px #07080b,0 8px 0 4px #07080b;display:flex;justify-content:space-between;align-items:center;color:#c9ccd6;font:600 15px/1 ui-monospace,monospace}
.bar b{background:#ff3fa4;color:#07080b;padding:7px 11px}.bar span{border-left:3px solid #f5c26b;padding-left:9px}
#cut{position:absolute;z-index:6;right:40px;bottom:40px;background:#f5c26b;color:#07080b;font:700 16px/1 ui-monospace,monospace;padding:9px 13px;opacity:0;transition:opacity .25s}
#p{flex:1;box-shadow:0 0 0 1px #2a2f3a;background:#101218}
.ap-wrapper .ap-player{--term-color-background:#101218}
.ap-overlay-start,.ap-overlay-loading{display:none!important}
</style>
<div class="wrap"><div class="bar"><b>__TITLE__</b><span>__NOTE__</span></div><div id="p"></div></div><div id="cut"></div>
<script src="https://cdn.jsdelivr.net/npm/asciinema-player@3.10.0/dist/bundle/asciinema-player.min.js"></script>
<script>
const cast = CAST, cuts = CUTS, markers = MARKERS;
let player;
window.__marker = -1;
window.__play = () => {
  player = AsciinemaPlayer.create({ data: cast }, document.getElementById('p'),
    { fit: 'both', speed: 1, controls: false, terminalFontSize: '15px', theme: 'monokai', markers: markers.map(m => m[0]), pauseOnMarkers: true });
  player.addEventListener('marker', (e) => { window.__marker = e.index; });
  player.addEventListener('ended', () => { window.__ended = true; });
  const badge = document.getElementById('cut');
  // each cut is labelled for 1.8 s of real time after the player passes it, even if the player then pauses
  let shown = -1, until = 0;
  setInterval(async () => {
    const t = await player.getCurrentTime();
    const k = cuts.findIndex(([at], i) => t >= at && (i + 1 === cuts.length || t < cuts[i + 1][0]));
    if (k > shown) { shown = k; until = performance.now() + 1800; badge.textContent = `cut: ${cuts[k][1]} s of waiting`; }
    badge.style.opacity = performance.now() < until ? 1 : 0;
  }, 60);
  player.play();
};
window.__resume = () => { if (!window.__ended) { try { player.play(); } catch (e) {} } };
window.__still = (t) => { player = AsciinemaPlayer.create({ data: cast }, document.getElementById('p'),
  { fit: 'both', controls: false, terminalFontSize: '15px', theme: 'monokai', poster: 'npt:' + t }); };
</script>""".replace("CAST", json.dumps(cast)).replace("CUTS", json.dumps(cuts)).replace("MARKERS", json.dumps(markers))
TITLE = sys.argv[4] if len(sys.argv) > 4 else "NETWORK=testnet npm run e2e"
NOTE = sys.argv[5] if len(sys.argv) > 5 else "replay of the recorded testnet run, 5 Dec 2026 · evidence/e2e-testnet.txt · normal speed · waits cut and marked"
html = html.replace("__TITLE__", TITLE).replace("__NOTE__", NOTE)
open(dest, "w").write(html)
print(f"{len(cuts)} cuts, {sum(c[1] for c in cuts)} s removed; markers at {[m[0] for m in markers]}; runs {out[-1][0]:.1f} s")
