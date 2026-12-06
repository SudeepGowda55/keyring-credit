"""The one edit path for the rough cut and the voiced build.

A take is a 30 fps master (record.mjs pipes it straight into ffmpeg) plus cues.json (one cue per narration line, source seconds) and
pauses.json (page switches, cut). Each line gets a slot of LEAD + speech + GAP seconds. The slot plays the
scene from its cue onward at normal speed, skipping pauses; if the scene is longer than the slot its tail is
cut, if shorter its last frame is held. Footage is never sped up."""
import json, os, subprocess

FPS, LEAD, GAP, TAIL = 30, 0.3, 0.7, 2.0
TARGET = float(os.environ.get("TARGET", 239.5))  # TARGET=180 for the live take; ETHGlobal rejects anything over 4:00
MIN_GAP, MIN_TAIL = 0.3, 1.0
HOME = os.path.expanduser(os.environ.get("TAKE", "~/projects/.cache/keyring-credit-video/take"))  # durable: survives a scratchpad wipe; TAKE=.../take-live for the live video
MAX_TOTAL = 240.0  # hard limit, checked with ffprobe on the output


def load(take=HOME):
    cues = json.load(open(f"{take}/cues.json"))
    pauses = [tuple(p) for p in json.load(open(f"{take}/pauses.json"))]
    lines = json.load(open(f"{take}/lines-src.json"))  # [[label, text], ...] as recorded
    master = f"{take}/master.mp4"
    end = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", master]))
    assert [l for _, l in cues] == [l for l, _ in lines], "cues and lines differ"
    return master, [t for t, _ in cues], pauses, lines, end


def gaps(speech, target=TARGET):
    """Pause after each line, levelled evenly (tighten.py style) so the cut is exactly `target` seconds."""
    n = len(speech)
    g = [GAP] * (n - 1) + [TAIL]
    extra = target - sum(LEAD + s for s in speech) - sum(g)
    if extra >= 0:
        return [x + extra / n for x in g]
    room = [x - (MIN_GAP if i < n - 1 else MIN_TAIL) for i, x in enumerate(g)]
    if -extra > sum(room) + 1e-6:
        need = sum(LEAD + s for s in speech) + MIN_GAP * (n - 1) + MIN_TAIL
        raise SystemExit(f"the voice does not fit: the lines need {need:.1f} s even with minimal pauses, {need - target:.1f} s over {target} s.\n"
                         f"Spoken lines total {sum(speech):.1f} s; keep them under {target - LEAD * n - MIN_GAP * (n - 1) - MIN_TAIL:.1f} s. "
                         "Record again a little faster (same words), or cut a few words from the longest lines in lines-draft.json.")
    k = -extra / sum(room)
    return [x - r * k for x, r in zip(g, room)]


def plan(cues, pauses, end, speech, target=TARGET):
    """speech[i] = seconds of voice for line i. Returns (ops, starts, total): ops are ('src', a, b) or ('hold', t, secs).
    Each line's slot is LEAD + speech + its levelled pause; the total is exactly `target`."""
    ops, starts, out = [], [], 0.0
    gp = gaps(speech, target)
    for i, c in enumerate(cues):
        slot = LEAD + speech[i] + gp[i]
        stop = cues[i + 1] if i + 1 < len(cues) else end
        starts.append(out + LEAD)
        t, need = c, slot
        while need > 1e-3 and t < stop - 1e-3:
            p = next(((a, b) for a, b in pauses if a <= t < b), None)
            if p: t = p[1]; continue
            nxt = min([a for a, _ in pauses if a > t] + [stop])
            take = min(need, nxt - t)
            ops.append(("src", t, t + take)); need -= take; t += take
        if need > 1e-3:
            ops.append(("hold", max(c, min(t, stop) - 1.0 / FPS), need))
        out += slot
    return ops, starts, out


def render_video(master, ops, dest_video, total):
    """Video only, 1920x1080, 30 fps, from the master, one input per op (accurate seeks, no frame buffering)."""
    args, fl = ["ffmpeg", "-v", "error", "-y"], []
    for k, (kind, a, b) in enumerate(ops):
        if kind == "src":
            args += ["-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", master]
            fl.append(f"[{k}:v]fps={FPS},setpts=PTS-STARTPTS[v{k}]")
        else:
            args += ["-ss", f"{a:.3f}", "-t", "0.2", "-i", master]
            fl.append(f"[{k}:v]fps={FPS},setpts=PTS-STARTPTS,trim=end_frame=1,tpad=stop_mode=clone:stop_duration={b:.3f}[v{k}]")
    fl.append("".join(f"[v{k}]" for k in range(len(ops))) + f"concat=n={len(ops)}:v=1:a=0,format=yuv420p[v]")
    args += ["-filter_complex", ";".join(fl), "-map", "[v]", "-c:v", "libx264", "-preset", "medium", "-crf", "18",
             "-r", str(FPS), "-t", f"{total:.3f}", "-movflags", "+faststart", dest_video]
    subprocess.run(args, check=True)


def duration(path):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]))
