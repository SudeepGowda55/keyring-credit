"""make-cast.py LOG FROM_RE TO_RE OUT.cast: one stretch of a recorded run log as an asciinema cast, on the log's own clock.

The log has one-second timestamps; lines stamped in the same second are spread a little inside that second, so the
replay keeps the run's real pace. HashScan transaction URLs are shortened to `hashscan <id>` so lines fit the
terminal; nothing else in a line changes. Colours only: timestamps grey, assertions green, refusals red, injected
shocks amber, live data cyan. make-term.py then cuts the long waits and labels every cut on screen."""
import json, re, sys

log, frm, to, out = sys.argv[1:5]
COLS, ROWS = 150, 40
lines = open(log).read().splitlines()
i0 = next(i for i, l in enumerate(lines) if re.search(frm, l))
i1 = next(i for i, l in enumerate(lines) if i >= i0 and re.search(to, l))
sel = lines[i0:i1 + 1]

def secs(hms):
    h, m, s = map(int, hms.split(":"))
    return h * 3600 + m * 60 + s

G, GR, R, A, C, B, X = "\x1b[38;5;244m", "\x1b[38;5;114m", "\x1b[38;5;203m", "\x1b[38;5;221m", "\x1b[38;5;81m", "\x1b[1m", "\x1b[0m"
def paint(text):
    text = re.sub(r"https://hashscan\.io/testnet/transaction/(\S+?)\)", r"hashscan \1)", text)
    if re.search(r"INVALID_SIGNATURE|AMOUNT_EXCEEDS_ALLOWANCE|refuses|rejected", text) and "ok:" not in text:
        return R + text + X
    text = re.sub(r"(ok:)", GR + B + r"\1" + X + GR, text) + X if "ok:" in text else text
    text = text.replace("INJECTED SHOCK", A + B + "INJECTED SHOCK" + X + A)
    text = text.replace("LIVE market data", C + B + "LIVE market data" + X + C)
    text = re.sub(r"\b(HOLD|LIQUIDATE)\b", lambda m: B + m.group(1) + X, text)
    text = re.sub(r"(INVALID_SIGNATURE)", R + B + r"\1" + X, text)
    return text + X

stamped = []
last = next(secs(m.group(1)) for l in reversed(lines[:i0 + 1]) if (m := re.match(r"^(\d\d:\d\d:\d\d)", l)))
for l in sel:
    m = re.match(r"^(\d\d:\d\d:\d\d) ?(.*)$", l)
    if m: last = secs(m.group(1)); stamped.append((last, m.group(1), m.group(2)))
    else: stamped.append((last, "", l))
t0 = stamped[0][0]
events, k, prev = [], 0, None
for n, (t, hms, text) in enumerate(stamped):
    k = k + 1 if t == prev else 0
    prev = t
    at = (t - t0) + min(0.85, k * 0.12)
    events.append([round(at + 0.4, 3), "o", (G + hms + X + " " if hms else "") + paint(text) + "\r\n"])
head = {"version": 2, "width": COLS, "height": ROWS, "env": {"TERM": "xterm-256color"}}
open(out, "w").write(json.dumps(head) + "\n" + "\n".join(json.dumps(e) for e in events) + "\n")
print(f"{out}: {len(sel)} lines, {events[-1][0]:.0f} s of the run")
