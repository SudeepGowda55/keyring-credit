"""edit-live.py PLAN.json OUT_1080.mp4 OUT_720.mp4: the live video, cut from the live takes (record-live.mjs, record-now.mjs) by a plan.

Each line's voice is measured from its own clone (TAKE_DIR/voice/NN.mp3, Sudeep's cloned voice); each scene plays from its cue for
LEAD + voice + pause, footage never sped up. Look (Keyring's own, unlike the paper/serif, hard-cut Public Plan cut): short wipes and
slides between scenes (xfade; the voice timing does not move), the live terminal box blown up full-bleed for the trigger, light
punch-ins on the key values, and a full-width dark status bar in the site's green over the recorder's chip. No music."""
import json, os, subprocess, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from edit import FPS, LEAD, duration

plan, out, small = sys.argv[1:4]
os.environ["PATH"] = "/opt/homebrew/bin:" + os.environ["PATH"]
run = lambda a: subprocess.run(a, check=True)
# the plan: shots in order, each one line of a take: {"take", "i", "bar", optional "voice" (a re-voiced line)}
P = json.load(open(plan))
shots = P["shots"]
T = {}
for t in {s["take"] for s in shots}:
    T[t] = {"cues": [c for c, _ in json.load(open(f"{t}/cues.json"))], "pauses": [tuple(p) for p in json.load(open(f"{t}/pauses.json"))],
            "lines": json.load(open(f"{t}/script.json")), "master": f"{t}/master.mp4", "term": f"{t}/term.mp4"}
    T[t]["end"] = duration(T[t]["master"])
    assert len(T[t]["cues"]) == len(T[t]["lines"]), "cues and script lines differ in " + t
n = len(shots)
work = P["work"]
D, GAP, TAIL, LEAD = 0.4, 0.1, 1.0, 0.05  # transition; lines run back to back (gap 0.1 s); short tail

# 1. the voice: each clone trimmed of its own leading/trailing silence (as voice-take.sh), then measured
os.makedirs(work, exist_ok=True)
speech = []
for i in range(n):
    w = f"{work}/{i:02d}.wav"
    run(["ffmpeg", "-v", "error", "-y", "-i", shots[i].get("voice", f"{shots[i]['take']}/voice/{shots[i]['i']:02d}.mp3"), "-ac", "1", "-ar", "44100", "-af",
         "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08,areverse", w])
    speech.append(duration(w))
slots = [LEAD + s + (GAP if i < n - 1 else TAIL) for i, s in enumerate(speech)]
starts = [sum(slots[:i]) + LEAD for i in range(n)]
total = sum(slots)
print(f"voice {sum(speech):.1f} s in {n} lines; cut {total:.1f} s")
assert total < 239.5, "over ETHGlobal's 4:00"

# 2. per scene: the source ranges from its cue (skipping the recorder's page switches), long enough for its slot + the wipe
def ranges(i):
    t_ = T[shots[i]["take"]]; j = shots[i]["i"]; cues, pauses = t_["cues"], t_["pauses"]
    t, need, stop, out_ = cues[j] + OFFSET.get(i, 0.0), slots[i] + (D if i < n - 1 else 0), (cues[j + 1] if j + 1 < len(cues) else t_["end"]), []
    while need > 1e-3 and t < stop - 1e-3:
        p = next(((a, b) for a, b in pauses if a <= t < b), None)
        if p: t = p[1]; continue
        nxt = min([a for a, _ in pauses if a > t] + [stop])
        take_ = min(need, nxt - t); out_.append((t, take_)); need -= take_; t += take_
    return out_

label = lambda i: T[shots[i]["take"]]["lines"][shots[i]["i"]]["label"]
idx = lambda k: [i for i in range(n) if label(i).startswith(k)]
GROT = "/System/Library/Fonts/HelveticaNeue.ttc"
GREEN, DARK = "0x7be0a5", "0x080a10"
def punch(fx, fy, z=0.14, at=1.2):  # light punch-in on a key value: wide for `at` s, then cut in (static crop: cheap under load)
    return (f",split[w][c];[w]trim=0:{at},setpts=PTS-STARTPTS,setsar=1[w2];[c]trim={at},setpts=PTS-STARTPTS,"
            f"crop=iw/{1+z}:ih/{1+z}:(iw-iw/{1+z})*{fx}:(ih-ih/{1+z})*{fy},scale=1920:1080:flags=lanczos,setsar=1[c2];[w2][c2]concat=n=2:v=1:a=0")
TERM = f",crop=852:178:1038:877,scale=1920:-2:flags=lanczos,pad=1920:1080:0:340:color={DARK}"  # the live terminal box, full-bleed
ENS = ",crop=1240:698:420:230,scale=1920:1080:flags=lanczos,setsar=1"  # the loan-28 card only (no older loan beside it)
URL = f",drawtext=fontfile=/System/Library/Fonts/Menlo.ttc:text='keyring-credit.vercel.app':fontsize=40:fontcolor=white:box=1:boxcolor={DARK}@0.92:boxborderw=24:x=w-tw-76:y=96"
LOOK, OFFSET = {}, {}
for k, v in [("The model prices it", punch(1.0, 0.58)), ("Safety exit", punch(0.75, 0.45, 0.06)), ("Atomic open", punch(0.30, 0.78)),
             ("Live: a new loan", TERM), ("Live: a request", TERM), ("The lender says no", punch(1.0, 0.58)),
             ("ENS directory", ENS), ("Close", ENS + URL)]:
    for i in idx(k):
        if "layout" not in shots[i]: LOOK[i] = v
for i in range(n):
    if "look" in shots[i]: LOOK[i] = shots[i]["look"]
for i in idx("Live: a new loan") + idx("Live: a request"):
    if "layout" not in shots[i]: OFFSET[i] = 3.5  # the terminal box has its first log lines by then

# each scene to its own intermediate first (one big graph of 18 decoders ran out of memory)
for i in range(n):
    args, fl = ["ffmpeg", "-v", "error", "-y"], []
    lay, m = shots[i].get("layout", "full"), 0
    for k, (a, b) in enumerate(ranges(i)):
        args += ["-ss", f"{a:.3f}", "-t", f"{b:.3f}", "-i", T[shots[i]["take"]]["master"]]
        br = f"[{m}:v]fps={FPS},setpts=PTS-STARTPTS,setsar=1"; m += 1
        if lay == "full": fl.append(f"{br},format=yuv420p[p{k}]"); continue
        args += ["-ss", f"{a:.3f}", "-t", f"{b:.3f}", "-i", T[shots[i]["take"]]["term"]]
        tr = f"[{m}:v]fps={FPS},setpts=PTS-STARTPTS,setsar=1"; m += 1
        if lay == "split":  # terminal left (640), the browser's 960-wide page right (1280)
            fl.append(f"{br},crop=1280:1080:320:0[b{k}];{tr}[t{k}];[t{k}][b{k}]hstack=inputs=2,format=yuv420p[p{k}]")
        else:  # rail: the running agents in a full-height rail on the left, the site in the remaining width, on the site's light ground
            fl.append(f"{tr},scale=520:878:flags=lanczos,drawbox=x=0:y=0:w=iw:h=ih:color=0x0b1020@0.9:t=3[t{k}];"
                      f"{br},scale=1340:754:flags=lanczos,drawbox=x=0:y=0:w=iw:h=ih:color=0x0b1020@0.25:t=2,pad=1920:1080:560:122:color=0xeef1f6[b{k}];"
                      f"[b{k}][t{k}]overlay=x=20:y=112,drawtext=fontfile=/System/Library/Fonts/Menlo.ttc:text='agents · live':fontcolor=0x0b1020:fontsize=34:x=22:y=34,"
                      f"drawtext=fontfile=/System/Library/Fonts/HelveticaNeue.ttc:text='newest HCS message per agent + log tail':fontcolor=0x586078:fontsize=20:x=24:y=78,format=yuv420p[p{k}]")
    fl.append(f"{''.join(f'[p{k}]' for k in range(len(ranges(i))))}concat=n={len(ranges(i))}:v=1:a=0,setpts=PTS-STARTPTS{LOOK.get(i, '')},fps={FPS},tpad=stop_mode=clone:stop_duration=6,trim=duration={slots[i] + (D if i < n - 1 else 0):.3f},settb=1/{FPS},setsar=1,format=yuv420p[s]")
    run(args + ["-filter_complex", ";".join(fl), "-map", "[s]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-r", str(FPS), f"{work}/s{i:02d}.mp4"])
args, fl = ["ffmpeg", "-v", "error", "-y"], []
for i in range(n):
    args += ["-i", f"{work}/s{i:02d}.mp4"]
    fl.append(f"[{i}:v]settb=1/{FPS},setsar=1,format=yuv420p[s{i}]")
k = n
# wipes and slides, alternating; scene i+1 is fully in at slots[0..i] + D, before its line starts (LEAD < D is fine: the line follows the picture)
prev, acc = "[s0]", slots[0] + D
for i in range(1, n):
    kind = "wipeleft" if i % 2 else "slideleft"
    fl.append(f"{prev}[s{i}]xfade=transition={kind}:duration={D}:offset={acc - D:.3f}[x{i}]")
    prev = f"[x{i}]"; acc += slots[i] + (D if i < n - 1 else 0) - D
# status bar over the recorder's chip (bottom-left): full width, dark, the site's green, grotesk; its words change per shot
bar = (f"drawbox=x=0:y=1006:w=1920:h=74:color={DARK}@0.97:t=fill,drawbox=x=0:y=1006:w=1920:h=2:color={GREEN}@0.9:t=fill,"
       f"drawbox=x=40:y=1036:w=14:h=14:color={GREEN}:t=fill")
t0 = 0.0
for i in range(n):
    t1 = t0 + slots[i]
    for q, (txt, x, col, sz) in enumerate([(shots[i]["tag"], 66, GREEN, 26), (shots[i]["bar"], 190, "0xd6eadc", 24)]):
        open(f"{work}/bar{i:02d}{q}.txt", "w").write(txt)
        bar += f",drawtext=fontfile={GROT}:textfile={work}/bar{i:02d}{q}.txt:fontcolor={col}:fontsize={sz}:x={x}:y={1031 if q == 0 else 1033}:enable='between(t,{t0:.3f},{t1:.3f})'"
    t0 = t1
fl.append(f"{prev}{bar},format=yuv420p[v]")
# voice: every line at its start, nothing else
for i in range(n):
    args += ["-i", f"{work}/{i:02d}.wav"]
    fl.append(f"[{k + i}:a]adelay={int(starts[i] * 1000)}|{int(starts[i] * 1000)}[a{i}]")
fl.append(f"{''.join(f'[a{i}]' for i in range(n))}amix=inputs={n}:normalize=0,apad,atrim=0:{total:.3f},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]")
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
hq = f"{work}/hq.mp4"  # near-lossless intermediate; both deliverables are encoded from it
run(args + ["-filter_complex", ";".join(fl), "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-r", str(FPS),
            "-c:a", "pcm_s16le", "-t", f"{total:.3f}", "-f", "mov", hq])
def two_pass(dst, kbps, akbps, vf, cap=()):  # two-pass, stillimage tune keeps HashScan text sharp
    for p in (1, 2):
        run(["ffmpeg", "-v", "error", "-y", "-i", hq] + (["-vf", vf] if vf else []) + ["-c:v", "libx264", "-preset", "slow", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-r", str(FPS), "-b:v", f"{kbps}k", *cap,
             "-pass", str(p), "-passlogfile", f"{work}/pass"] + (["-an", "-f", "mp4", "/dev/null"] if p == 1 else ["-c:a", "aac", "-b:a", f"{akbps}k", "-movflags", "+faststart", dst]))
two_pass(out, int(33 * 8 * 1024 / total) - 128, 128, None, ("-maxrate", "2000k", "-bufsize", "4000k"))  # 1080p upload: about 36 MB, never over 40
two_pass(small, int((9.3 * 8 * 1024) / total) - 96, 96, "scale=1280:720:flags=lanczos")  # repo copy under 10 MB
json.dump({"starts": starts, "slots": slots, "speech": speech, "total": total}, open(f"{work}/edit-live.json", "w"), indent=1)
for f in (out, small): print(f, f"{duration(f):.2f} s", f"{os.path.getsize(f) / 1e6:.1f} MB")
assert duration(out) < 240 and os.path.getsize(small) < 10e6 and os.path.getsize(out) < 40 * 1024 * 1024
