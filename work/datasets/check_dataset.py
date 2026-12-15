"""Final check of the ACE-Step dataset in E:\\ScoreStudio_audio\\acestep.

    python -P check_dataset.py

For every song in selected_songs.csv: the .opus, .lyrics.txt and .json exist,
the json fields have ACE-Step's formats, the lyrics have section tags, every
non-sung tag carries a " - " descriptor, and BPM came from Essentia. Lists
BPMs that differ from Essentia and, if kbf_results.csv (Key-BPM-Finder export) is
present, where the site disagrees with Essentia.
"""
import csv
import json
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = pathlib.Path(r"E:\ScoreStudio_audio\acestep")
KBF = pathlib.Path(r"E:\ScoreStudio_audio\_gemini\kbf_results.csv")

KEYS = {f"{n} {s}" for n in "C C# Db D Eb E F F# Gb G Ab A Bb B".split() for s in ("major", "minor")}
TAG = re.compile(r"^\[([^\]]+)\]\s*$")
BARE = re.compile(r"^(intro|interlude|instrumental|drop|build|build-up|breakdown|outro|fade out|solo)$", re.I)
CAPTION_JUNK = re.compile(r"\b\d{2,3}\s*bpm\b|\b[2-7]/[48]\b|\b[A-G][#b]?\s+(major|minor)\b", re.I)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    rows = list(csv.DictReader(open(HERE / "selected_songs.csv", encoding="utf-8-sig")))
    kbf = {}
    if KBF.exists():
        for r in csv.DictReader(open(KBF, encoding="utf-8-sig")):
            kbf[pathlib.Path(r["file"]).stem] = r
    problems, low_conf, kbf_diff = [], [], []
    for r in rows:
        stem = f'{r["label"]}_{r["video_id"]}'
        base = ROOT / r["label"] / stem
        missing = [ext for ext in (".opus", ".lyrics.txt", ".json") if not base.with_suffix("").with_name(stem + ext).exists()]
        if missing:
            problems.append(f"{stem}: missing {', '.join(missing)}")
            continue
        meta = json.loads((ROOT / r["label"] / f"{stem}.json").read_text(encoding="utf-8"))
        lyr = (ROOT / r["label"] / f"{stem}.lyrics.txt").read_text(encoding="utf-8")
        p = []
        if not isinstance(meta.get("bpm"), int) or not 40 <= meta["bpm"] <= 250:
            p.append(f"bpm {meta.get('bpm')!r}")
        if meta.get("keyscale") not in KEYS:
            p.append(f"keyscale {meta.get('keyscale')!r}")
        if str(meta.get("timesignature")) not in {"2", "3", "4", "6"}:
            p.append(f"timesignature {meta.get('timesignature')!r}")
        if not meta.get("language"):
            p.append("no language")
        cap = meta.get("caption") or ""
        if len(cap) < 40:
            p.append("short caption")
        if CAPTION_JUNK.search(cap):
            p.append("caption mentions bpm/key/metre")
        m = meta.get("source", {}).get("measured")
        k = kbf.get(stem)
        if not m or "Key-BPM-Finder" not in m.get("bpm_from", ""):
            p.append("bpm not from Key-BPM-Finder")
        elif not k or str(meta["bpm"]) != k.get("bpm"):
            p.append(f"bpm {meta['bpm']} != site {k.get('bpm') if k else 'missing'}")
        if m and sorted(m.get("keys", {})) != ["bgate", "edma", "krumhansl"]:
            p.append("old key vote")
        tags = [TAG.match(l.strip()).group(1) for l in lyr.splitlines() if TAG.match(l.strip())]
        if not tags:
            p.append("no section tags")
        bare = [t for t in tags if BARE.match(t) and " - " not in t]
        if bare:
            p.append(f"tags without descriptor: {bare}")
        if p:
            problems.append(f"{stem}: " + "; ".join(p))
        if m and "essentia_bpm" in m:
            eb = m["essentia_bpm"]
            if abs(eb - meta["bpm"]) > 2:
                low_conf.append(f"{stem}  site {meta['bpm']}  essentia {eb}  {meta['source']['title'][:50]}")
        kk = k.get("key", "") if k else ""
        if kk and kk != meta["keyscale"]:
            kbf_diff.append(f"{stem}  essentia {meta['keyscale']}  |  site {kk}")
    print(f"{len(rows)} songs checked, {len(problems)} with problems")
    for line in problems:
        print("  ", line)
    print(f"\n{len(low_conf)} songs where the site BPM differs from Essentia by > 2:")
    for line in low_conf:
        print("  ", line)
    if kbf:
        print(f"\nKey (Essentia, kept): {len(kbf_diff)} songs where the site key differs:")
        for line in kbf_diff:
            print("  ", line)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
