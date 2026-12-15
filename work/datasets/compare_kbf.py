"""Score the Key-BPM-Finder site and Essentia against published BPM/key.

  python -P compare_kbf.py

Reads kbf_results.csv (site) and each song's json (Essentia), scores both on
the reference songs in eval_bpm_key.REF, then prints how often the two agree
across the whole dataset.
"""
from __future__ import annotations

import ast
import csv
import json
import pathlib

AUDIO = pathlib.Path(r"E:\ScoreStudio_audio")
OUT = AUDIO / "acestep"
KBF = AUDIO / "_gemini" / "kbf_results.csv"
HERE = pathlib.Path(__file__).parent

NOTE = {"C": 0, "C#": 1, "Db": 1, "D": 2, "D#": 3, "Eb": 3, "E": 4, "F": 5,
        "F#": 6, "Gb": 6, "G": 7, "G#": 8, "Ab": 8, "A": 9, "A#": 10, "Bb": 10, "B": 11}


def load_ref() -> list:
    """Read REF from eval_bpm_key.py without importing modal."""
    src = (HERE / "eval_bpm_key.py").read_text(encoding="utf-8")
    start = src.index("REF = [")
    end = src.index("]\n", start) + 1
    return ast.literal_eval(src[start + 6:end])


def parse_key(k: str) -> tuple:
    parts = k.split()
    return NOTE[parts[0]], (parts[1] if len(parts) > 1 else "")


def key_ok(got: str, ref: str) -> bool:
    g, r = parse_key(got), parse_key(ref)
    return g[0] == r[0] and (not r[1] or g[1] == r[1])


def relative(a: str, b: str) -> bool:
    (pa, ma), (pb, mb) = parse_key(a), parse_key(b)
    if ma == mb:
        return False
    major, minor = (pa, pb) if ma == "major" else (pb, pa)
    return (major - minor) % 12 == 3


def bpm_ok(got: float, ref: float) -> str:
    if abs(got - ref) <= ref * 0.04:
        return "exact"
    if any(abs(got * f - ref) <= ref * 0.04 for f in (2, 0.5)):
        return "x2"
    return "wrong"


def essentia(label: str, vid: str) -> dict | None:
    p = OUT / label / f"{label}_{vid}.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


def main() -> None:
    site = {r["file"].removesuffix(".opus"): r for r in csv.DictReader(KBF.open(encoding="utf-8-sig"))}
    score = {"site": {"exact": 0, "x2": 0, "wrong": 0, "key": 0},
             "essentia": {"exact": 0, "x2": 0, "wrong": 0, "key": 0}}
    n = 0
    print(f"{'song':34} {'ref':>12} | {'site':>14} | {'essentia':>14}")
    for label, vid, rbpm, rkey in load_ref():
        name = f"{label}_{vid}"
        s, e = site.get(name), essentia(label, vid)
        if not s or not e:
            print(f"{name:34} not in dataset")
            continue
        n += 1
        row = []
        for who, bpm, key in (("site", float(s["bpm"]), s["key"]),
                              ("essentia", float(e["bpm"]), e["keyscale"])):
            b = bpm_ok(bpm, rbpm)
            k = key_ok(key, rkey)
            score[who][b] += 1
            score[who]["key"] += k
            row.append(f"{bpm:>4.0f}{'' if b == 'exact' else '*' if b == 'x2' else '!'} {key:<9}{'' if k else '!'}")
        print(f"{name:34} {rbpm:>3} {rkey:<8} | {row[0]:>14} | {row[1]:>14}")
    print("\n(* = half/double tempo, ! = wrong)")
    for who, sc in score.items():
        print(f"{who:9} BPM exact {sc['exact']}/{n}, within x2 {sc['exact'] + sc['x2']}/{n}, key {sc['key']}/{n}")

    # Agreement over the whole dataset
    same_bpm = x2 = other = same_key = rel = 0
    total = 0
    for name, s in site.items():
        e = essentia(s["label"], name[len(s["label"]) + 1:])
        if not e:
            continue
        total += 1
        b = bpm_ok(float(s["bpm"]), float(e["bpm"]))
        same_bpm += b == "exact"
        x2 += b == "x2"
        other += b == "wrong"
        if key_ok(s["key"], e["keyscale"]):
            same_key += 1
        elif relative(s["key"], e["keyscale"]):
            rel += 1
    print(f"\nWhole dataset ({total} songs): BPM same {same_bpm}, half/double {x2}, other {other}; "
          f"key same {same_key}, relative major/minor {rel}, other {total - same_key - rel}")


if __name__ == "__main__":
    main()
