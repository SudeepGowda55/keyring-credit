"""fill-live.py TAKE_DIR: script-live.json + TAKE_DIR/facts.json (what the live take showed) -> TAKE_DIR/script.json.
Every number voiced comes from facts.json, i.e. from the screen. Fails if a placeholder is left or a fact is missing."""
import json, os, re, sys
HERE = os.path.dirname(os.path.abspath(__file__))
take = sys.argv[1]
f = json.load(open(f"{take}/facts.json"))
lines = json.load(open(f"{HERE}/script-live.json"))

ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
def say_int(n):
    if n < 20: return ONES[n]
    if n < 100: return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
    return ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + say_int(n % 100))
def say(x):  # 0.4 -> "zero point four", 24 -> "twenty four"
    a, _, b = str(x).partition(".")
    return say_int(int(a)) + ("" if not b else " point " + " ".join(ONES[int(c)] for c in b))

t = f["terms"]["json"]; model = t["model"]; n = int(re.search(r"loan-(\d+)", f["name"]).group(1))
votes = [v for v in f.get("oracleVotes", []) if v.get("vote")][:3]
assert votes, "no oracle votes captured"
held = all(v["vote"] == "hold" for v in votes)
vtext = f"the newest {len(votes)}, on {', '.join(v['loan'].split('.')[0] for v in votes)}, all hold" if held else "; ".join(f"{v['loan'].split('.')[0]} {v['vote']}" for v in votes)
fill = {
    "model": model, "model_say": "G P T five point four" if model == "gpt-5.4" else "G P T O S S one twenty B, on Groq",
    "ltv": t["terms"]["ltv"], "ltv_say": say(t["terms"]["ltv"]), "liqLtv": t["terms"]["liqLtv"], "liqLtv_say": say(t["terms"]["liqLtv"]),
    "apr": t["terms"]["aprPct"], "apr_say": say(t["terms"]["aprPct"]), "termsSeq": f["terms"]["seq"], "termsSeq_say": say(f["terms"]["seq"]),
    "votes": vtext, "votes_say": re.sub(r"loan-(\d+)", lambda m: "loan " + say(int(m.group(1))), vtext),
    "escrow": f["escrow"], "exitHbar": f["exitAt"][0], "exitDate": f["exitAt"][1][:10], "signers": f["exitSigners"],
    "principal": re.search(r"([\d.]+) USDC against", f["summary"]).group(1),
    "name": f["name"], "name_say": f"loan {say(n)} dot keyring credit dot eth",
    "loans": f"loan-25 to loan-{n}", "loans_say": f"twenty five to {say(n)}",
}
# the terms shown on camera must be the terms the loan opened on (a walk-away retry posts a second terms message)
o = re.search(r"at LTV ([\d.]+) \(line ([\d.]+)\), ([\d.]+)% APR, (\d+) d", f["summary"])
assert o and [float(x) for x in o.groups()] == [t["terms"]["ltv"], t["terms"]["liqLtv"], t["terms"]["aprPct"], t["terms"]["termDays"]], \
    f"the terms on screen ({t['terms']}) are not the opened loan's ({f['summary']}): re-cut that scene from a later terms message"
assert n == 28, f"the loan is {f['name']}, not loan-28: fix the close line ('four loans') by hand first"
out = []
for l in lines:
    l = {k: (v.format(**fill) if k in ("text", "say") else v) for k, v in l.items()}
    if l["label"].startswith("The model prices it") and f.get("declinedBeforeTerms"):
        if model == "gpt-5.4":
            l["text"] = "gpt-5.4 declined once first, on HCS; on the retry it lent. " + l["text"]
            l["say"] = "G P T five point four declined once first. On the retry, it lent. " + l["say"]
        else:
            l["text"] = "gpt-5.4 declined this request first, on HCS, so a second model, " + model + " on Groq, priced it. " + l["text"]
            l["say"] = "G P T five point four declined this request first, so a second model priced it. " + l["say"]
    out.append(l)
left = [l["label"] for l in out if "{" in l["text"] + l["say"]]
assert not left, f"placeholders left in {left}"
json.dump(out, open(f"{take}/script.json", "w"), indent=1, ensure_ascii=False)
for l in out: print(f"- {l['label']}: {l['text']}")
