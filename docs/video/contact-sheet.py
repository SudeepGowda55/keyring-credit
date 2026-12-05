"""contact-sheet.py VIDEO TIMELINE.json EST.json OUTDIR: for each line, one frame 1 s after it starts and one 0.5 s before its
voice ends (start + measured speech), tiled 3x3. Frames are normalized to rgb24 PNG before tiling."""
import json, os, shutil, subprocess, sys
video, timeline, est, out = sys.argv[1:5]
shutil.rmtree(out, ignore_errors=True); os.makedirs(out)
T, E = json.load(open(timeline)), json.load(open(est))
shots = []
for n, ((start, _), e) in enumerate(zip(T, E), 1):
    for tag, t in (("a", start + 1.0), ("b", start + (e - 1.0) - 0.5)):
        f = f"{out}/{n:02d}{tag}.png"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.2f}", "-i", video, "-frames:v", "1", "-vf",
                        f"scale=960:540,drawtext=text='{n}{tag} {t:.1f}s':x=12:y=12:fontsize=30:fontcolor=yellow:box=1:boxcolor=black",
                        "-pix_fmt", "rgb24", f], check=True)
        shots.append(f)
for k in range(0, len(shots), 9):
    seq = f"{out}/seq{k}"; os.makedirs(seq)
    for i, f in enumerate(shots[k:k + 9]): os.symlink(f, f"{seq}/{i:02d}.png")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", f"{seq}/%02d.png", "-frames:v", "1", "-vf", "tile=3x3:color=black",
                    f"{out}/sheet{k // 9 + 1}.png"], check=True)
print(f"{len(shots)} frames, sheets in {out}")
