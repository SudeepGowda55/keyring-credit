"""edit-live.py TAKE_DIR OUT_1080.mp4 OUT_720.mp4: the live loan video, from the live take (record-live.mjs) and its voice lines.

Each line's voice is measured from its own clone (TAKE_DIR/voice/NN.mp3, Sudeep's cloned voice); each scene plays from its cue for
LEAD + voice + pause, footage never sped up. Look (Keyring's own, unlike the paper/serif, hard-cut Public Plan cut): short wipes and
slides between scenes (xfade; the voice timing does not move), the live terminal box blown up full-bleed for the trigger, light
punch-ins on the key values, and a full-width dark status bar in the site's green over the recorder's chip. No music."""
import json, os, subprocess, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from edit import FPS, LEAD, duration

take, out, small = sys.argv[1:4]
os.environ["PATH"] = "/opt/homebrew/bin:" + os.environ["PATH"]
run = lambda a: subprocess.run(a, check=True)
cues = [t for t, _ in json.load(open(f"{take}/cues.json"))]
pauses = [tuple(p) for p in json.load(open(f"{take}/pauses.json"))]
lines = json.load(open(f"{take}/script.json"))
master = f"{take}/master.mp4"
end = duration(master)
n = len(cues)
assert n == len(lines), "cues and script lines differ"
D, GAP, TAIL = 0.4, 0.75, 2.2  # transition, pause after a line, tail after the last

# 1. the voice: each clone trimmed of its own leading/trailing silence (as voice-take.sh), then measured
os.makedirs(f"{take}/work", exist_ok=True)
speech = []
for i in range(n):
    w = f"{take}/work/{i:02d}.wav"
    run(["ffmpeg", "-v", "error", "-y", "-i", f"{take}/voice/{i:02d}.mp3", "-ac", "1", "-ar", "44100", "-af",
         "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08,areverse", w])
    speech.append(duration(w))
slots = [LEAD + s + (GAP if i < n - 1 else TAIL) for i, s in enumerate(speech)]
starts = [sum(slots[:i]) + LEAD for i in range(n)]
total = sum(slots)
print(f"voice {sum(speech):.1f} s in {n} lines; cut {total:.1f} s")
assert total < 239.5, "over ETHGlobal's 4:00"

# 2. per scene: the source ranges from its cue (skipping the recorder's page switches), long enough for its slot + the wipe
def ranges(i):
    t, need, stop, out_ = cues[i] + OFFSET.get(i, 0.0), slots[i] + (D if i < n - 1 else 0), (cues[i + 1] if i + 1 < n else end), []
    while need > 1e-3 and t < stop - 1e-3:
        p = next(((a, b) for a, b in pauses if a <= t < b), None)
        if p: t = p[1]; continue
        nxt = min([a for a, _ in pauses if a > t] + [stop])
        take_ = min(need, nxt - t); out_.append((t, take_)); need -= take_; t += take_
    if need > 1e-3: out_.append((max(cues[i], min(t, stop) - 1.0 / FPS), -need))  # negative: hold that frame
    return out_

label = lambda i: lines[i]["label"]
idx = {k: next(i for i in range(n) if label(i).startswith(k)) for k in ["Hook", "Live: a new loan", "The model prices it", "Safety exit", "Atomic open"]}
OFFSET = {idx["Live: a new loan"]: 3.5}  # the terminal box has its first five log lines by then
GROT = "/System/Library/Fonts/HelveticaNeue.ttc"
GREEN, DARK = "0x7be0a5", "0x080a10"
def punch(fx, fy, z=0.14, at=1.2):  # light punch-in on a key value: wide for `at` s, then cut in (static crop: cheap under load)
    return (f",split[w][c];[w]trim=0:{at},setpts=PTS-STARTPTS,setsar=1[w2];[c]trim={at},setpts=PTS-STARTPTS,"
            f"crop=iw/{1+z}:ih/{1+z}:(iw-iw/{1+z})*{fx}:(ih-ih/{1+z})*{fy},scale=1920:1080:flags=lanczos,setsar=1[c2];[w2][c2]concat=n=2:v=1:a=0")
LOOK = {
    idx["The model prices it"]: punch(0.22, 0.58),
    idx["Safety exit"]: punch(0.25, 0.45, 0.10),
    idx["Atomic open"]: punch(0.30, 0.78),
    # the live terminal (a 852x178 box at the bottom right of the frame) full-bleed on the site's dark
    idx["Live: a new loan"]: f",crop=852:178:1038:877,scale=1920:-2:flags=lanczos,pad=1920:1080:0:340:color={DARK}",
}

# each scene to its own intermediate first (one big graph of 18 decoders ran out of memory)
for i in range(n):
    args, fl = ["ffmpeg", "-v", "error", "-y"], []
    for k, (a, b) in enumerate(ranges(i)):
        args += ["-ss", f"{a:.3f}", "-t", f"{b if b > 0 else 0.2:.3f}", "-i", master]
        hold = f",trim=end_frame=1,tpad=stop_mode=clone:stop_duration={-b:.3f}" if b < 0 else ""
        fl.append(f"[{k}:v]fps={FPS},setpts=PTS-STARTPTS{hold},format=yuv420p[p{k}]")
    fl.append(f"{''.join(f'[p{k}]' for k in range(len(ranges(i))))}concat=n={len(ranges(i))}:v=1:a=0,setpts=PTS-STARTPTS{LOOK.get(i, '')},fps={FPS},tpad=stop_mode=clone:stop_duration=6,trim=duration={slots[i] + (D if i < n - 1 else 0):.3f},settb=1/{FPS},setsar=1,format=yuv420p[s]")
    run(args + ["-filter_complex", ";".join(fl), "-map", "[s]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-r", str(FPS), f"{take}/work/s{i:02d}.mp4"])
args, fl = ["ffmpeg", "-v", "error", "-y"], []
for i in range(n):
    args += ["-i", f"{take}/work/s{i:02d}.mp4"]
    fl.append(f"[{i}:v]settb=1/{FPS},setsar=1,format=yuv420p[s{i}]")
k = n
# wipes and slides, alternating; scene i+1 is fully in at slots[0..i] + D, before its line starts (LEAD < D is fine: the line follows the picture)
prev, acc = "[s0]", slots[0] + D
for i in range(1, n):
    kind = "wipeleft" if i % 2 else "slideleft"
    fl.append(f"{prev}[s{i}]xfade=transition={kind}:duration={D}:offset={acc - D:.3f}[x{i}]")
    prev = f"[x{i}]"; acc += slots[i] + (D if i < n - 1 else 0) - D
# status bar over the recorder's chip (bottom-left): full width, dark, the site's green, grotesk
bar = (f"drawbox=x=0:y=1006:w=1920:h=74:color={DARK}@0.97:t=fill,drawbox=x=0:y=1006:w=1920:h=2:color={GREEN}@0.9:t=fill,"
       f"drawbox=x=40:y=1036:w=14:h=14:color={GREEN}:t=fill,drawtext=fontfile={GROT}:text='LIVE':fontcolor={GREEN}:fontsize=26:x=66:y=1031,"
       f"drawtext=fontfile={GROT}:text='Hedera testnet   ·   ENS on Sepolia   ·   loan-28 opened on camera, 6 Dec 2026   ·   long waits cut, nothing sped up':fontcolor=0xd6eadc:fontsize=24:x=170:y=1033")
fl.append(f"{prev}{bar},format=yuv420p[v]")
# voice: every line at its start, nothing else
for i in range(n):
    args += ["-i", f"{take}/work/{i:02d}.wav"]
    fl.append(f"[{k + i}:a]adelay={int(starts[i] * 1000)}|{int(starts[i] * 1000)}[a{i}]")
fl.append(f"{''.join(f'[a{i}]' for i in range(n))}amix=inputs={n}:normalize=0,apad,atrim=0:{total:.3f},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]")
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
run(args + ["-filter_complex", ";".join(fl), "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-r", str(FPS),
            "-c:a", "aac", "-b:a", "160k", "-t", f"{total:.3f}", "-movflags", "+faststart", out])
# 720p copy under 10 MB (two-pass, stillimage tune keeps HashScan text sharp)
kbps = int((9.3 * 8 * 1024) / total) - 96
for p in (1, 2):
    run(["ffmpeg", "-v", "error", "-y", "-i", out, "-vf", "scale=1280:720:flags=lanczos", "-c:v", "libx264", "-tune", "stillimage", "-b:v", f"{kbps}k",
         "-pass", str(p), "-passlogfile", f"{take}/work/pass"] + (["-an", "-f", "mp4", "/dev/null"] if p == 1 else ["-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", small]))
json.dump({"starts": starts, "slots": slots, "speech": speech, "total": total}, open(f"{take}/edit-live.json", "w"), indent=1)
for f in (out, small): print(f, f"{duration(f):.2f} s", f"{os.path.getsize(f) / 1e6:.1f} MB")
assert duration(out) < 240 and os.path.getsize(small) < 10e6
