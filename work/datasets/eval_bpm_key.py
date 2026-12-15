"""Score BPM and key methods against published values (songbpm.com / Spotify).

  modal run eval_bpm_key.py

Runs every candidate on the reference songs and prints, per method, how many
BPMs are exact (within 4%), how many are right up to half/double time, and
how many keys match. Used once to choose what measure_audio.py does.
"""
from __future__ import annotations

import json
import pathlib

import modal

AUDIO_ROOT = pathlib.Path(r"E:\ScoreStudio_audio")
OUT_ROOT = AUDIO_ROOT / "acestep"

# label, video_id, published bpm, published key ("" = mode not stated)
REF = [
    ("kenshi_yonezu", "SX_ViT4Ra7k", 87, "B major"),
    ("kenshi_yonezu", "UFQEttrn6CQ", 103, "G# minor"),
    ("kenshi_yonezu", "9aJVr5tTTWk", 100, "Bb minor"),
    ("ado", "Qp3b-RXtz4w", 178, "B"),
    ("lisa", "x1FV6IrjZCY", 135, "E minor"),
    ("lisa", "cVKb_oerO7w", 95, "Ab major"),
    ("aimer", "kxs9Su_mbpU", 97, "Db major"),
    ("hikaru_utada", "GcpsTmDO9k0", 180, "G major"),
    ("hikaru_utada", "iX4FRMcV88Y", 106, "C minor"),
    ("one_ok_rock", "Hh9yZWeTmVM", 182, "C major"),
    ("asian_kung_fu_generation", "ZmeudwRMrsU", 90, "E major"),
    ("asian_kung_fu_generation", "Jj5vpv65Sc0", 155, "F# minor"),
    ("yui", "S2IOrt-n2fc", 140, "E minor"),
    ("yui", "vXWiHtwEIx0", 140, "Eb minor"),
    ("miwa", "aRyjZa89g4o", 132, "G major"),
    ("milet", "pHLC_uhnrxk", 150, "G major"),
    ("reona", "nS7wL7et4lY", 97, "Db major"),
]
PROFILES = ("bgate", "edma", "temperley", "krumhansl", "shaath")
TEMPOCNN = "https://essentia.upf.edu/models/tempo/tempocnn/deeptemp-k16-3.pb"

image = (modal.Image.debian_slim(python_version="3.11")
         .apt_install("ffmpeg", "wget")
         .pip_install("essentia-tensorflow", "numpy<2")
         .run_commands(f"wget -q -O /deeptemp.pb {TEMPOCNN}"))
app = modal.App("acestep-eval-bpm", image=image)


@app.function(cpu=4, memory=4096, timeout=900)
def analyse(name: str, data: bytes) -> dict:
    import subprocess
    import numpy as np
    import essentia.standard as es

    def decode(sr):
        pcm = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "1",
                              "-ar", str(sr), "-f", "f32le", "pipe:1"],
                             input=data, capture_output=True, check=True).stdout
        return np.frombuffer(pcm, dtype=np.float32).copy()

    a44 = decode(44100)
    out = {"name": name}
    bpm, _, conf, _, _ = es.RhythmExtractor2013(method="multifeature")(a44)
    out["rhythm2013"] = float(bpm); out["rhythm2013_conf"] = float(conf)
    out["degara"] = float(es.RhythmExtractor2013(method="degara")(a44)[0])
    out["percival"] = float(es.PercivalBpmEstimator(sampleRate=44100)(a44))
    g, _, _ = es.TempoCNN(graphFilename="/deeptemp.pb")(decode(11025))
    out["tempocnn"] = float(g)
    for p in PROFILES:
        k, s, st = es.KeyExtractor(profileType=p, sampleRate=44100)(a44)
        out["key_" + p] = f"{k} {s}"
    return out


def same_key(a: str, b: str) -> bool:
    enh = {"A#": "Bb", "D#": "Eb", "G#": "Ab", "C#": "Db", "F#": "Gb"}
    def norm(k):
        p = k.split()
        return [enh.get(p[0], p[0])] + p[1:]
    a, b = norm(a), norm(b)
    return a[0] == b[0] and (len(b) == 1 or len(a) == 1 or a[1] == b[1])


@app.local_entrypoint()
def main():
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    jobs = []
    for label, vid, _, _ in REF:
        opus = OUT_ROOT / label / f"{label}_{vid}.opus"
        src = opus if opus.exists() else next((AUDIO_ROOT / label).glob(f"*[[]{vid}[]].webm"))
        jobs.append((vid, src.read_bytes()))
    res = {r["name"]: r for r in analyse.starmap(jobs)}
    gem = {}
    for label, vid, _, _ in REF:
        meta = OUT_ROOT / label / f"{label}_{vid}.json"
        if meta.exists():
            m = json.loads(meta.read_text(encoding="utf-8"))
            gem[vid] = m["source"].get("measured", {}).get("gemini", {}).get("bpm", m["bpm"])

    methods = ["rhythm2013", "degara", "percival", "tempocnn", "gemini"]
    score = {m: [0, 0, 0] for m in methods}
    kscore = {p: 0 for p in PROFILES}
    for label, vid, ref_bpm, ref_key in REF:
        r = res[vid]; r["gemini"] = gem.get(vid)
        cells = []
        for m in methods:
            v = r.get(m)
            if not v:
                cells.append(f"{m}=-"); continue
            score[m][2] += 1
            ratio = v / ref_bpm
            exact = abs(ratio - 1) <= .04
            octave = any(abs(ratio - f) <= .04 * f for f in (.5, 1, 2))
            score[m][0] += exact; score[m][1] += octave
            cells.append(f"{m}={v:.0f}{'' if exact else '~' if octave else '!'}")
        keys = []
        for p in PROFILES:
            ok = same_key(r["key_" + p], ref_key); kscore[p] += ok
            keys.append(f"{p}={r['key_' + p]}{'' if ok else '!'}")
        print(f"{label}/{vid}  ref {ref_bpm} {ref_key}\n   " + "  ".join(cells)
              + f"  (conf {r['rhythm2013_conf']:.1f})\n   " + "  ".join(keys))
    print("\nBPM   exact / right up to x2 / songs")
    for m, (e, o, n) in score.items():
        print(f"  {m:<11} {e:>2} / {o:>2} / {n}")
    print("KEY   matches of", len(REF))
    for p, n in kscore.items():
        print(f"  {p:<11} {n}")
    (AUDIO_ROOT / "_gemini" / "eval_bpm_key.json").write_text(
        json.dumps(res, indent=1), encoding="utf-8")
