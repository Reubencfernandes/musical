"""Measure BPM and key with Essentia for tagged songs, on Modal.

Gemini writes the lyrics, caption and style tags; tempo and key are measured
from the audio instead, because Gemini's keys were mostly guesses.

  modal run measure_audio.py --label ado            measure and write
  modal run measure_audio.py --label ado --dry-run  print, change nothing

Essentia has no Windows wheels, hence Modal (Linux, CPU only, a few cents).
Each <stem>.json gets:
  bpm        Essentia RhythmExtractor2013 (multifeature) tempo of the whole song
  keyscale   Essentia KeyExtractor, majority of three key profiles
and source.measured keeps every raw value plus Gemini's own guess, so the
choice can be revisited without measuring again. bpm_confidence below ~1.5
means the beat was unclear: check those songs by ear.
"""
from __future__ import annotations

import json
import pathlib

import modal

AUDIO_ROOT = pathlib.Path(r"E:\ScoreStudio_audio")
OUT_ROOT = AUDIO_ROOT / "acestep"

image = (modal.Image.debian_slim(python_version="3.11")
         .apt_install("ffmpeg")
         .pip_install("essentia", "numpy<2"))
app = modal.App("acestep-measure", image=image)

PROFILES = ("bgate", "edma", "krumhansl")  # temperley scored worst in eval_bpm_key.py
FLAT = {"A#": "Bb", "D#": "Eb", "G#": "Ab"}  # keep the spelling ACE-Step examples use


@app.function(cpu=2, memory=2048, timeout=600)
def measure(name: str, data: bytes) -> dict:
    import subprocess
    import collections

    import essentia.standard as es
    import numpy as np

    def decode(sr: int) -> np.ndarray:
        pcm = subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", str(sr),
             "-f", "f32le", "pipe:1"], input=data, capture_output=True, check=True).stdout
        return np.frombuffer(pcm, dtype=np.float32).copy()

    audio = decode(44100)
    bpm, _, conf, _, _ = es.RhythmExtractor2013(method="multifeature")(audio)
    bpm, conf = float(bpm), float(conf)

    keys = {}
    for p in PROFILES:
        k, scale, strength = es.KeyExtractor(profileType=p, sampleRate=44100)(audio)
        keys[p] = {"key": f"{FLAT.get(k, k)} {scale}", "strength": round(float(strength), 3)}
    votes = collections.Counter(v["key"] for v in keys.values())
    best, n = votes.most_common(1)[0]
    if n == 1:  # all three disagree: trust the most confident one
        best = max(keys.values(), key=lambda v: v["strength"])["key"]
    return {"name": name, "bpm": round(bpm), "bpm_raw": round(bpm, 2),
            "bpm_confidence": round(conf, 2),
            "keyscale": best, "key_votes": n, "keys": keys}


@app.local_entrypoint()
def main(label: str, dry_run: bool = False, limit: int = 0):
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    metas = sorted((OUT_ROOT / label).glob("*.json"))
    metas = metas[:limit] if limit else metas
    jobs = [(m.stem, m.with_suffix(".opus").read_bytes()) for m in metas]
    print(f"{label}: measuring {len(jobs)} songs")
    agree_key = near_bpm = 0
    for r in measure.starmap(jobs, order_outputs=False):
        path = OUT_ROOT / label / f"{r['name']}.json"
        meta = json.loads(path.read_text(encoding="utf-8"))
        src = meta["source"]
        g = src.get("measured", {}).get("gemini") or {"bpm": meta["bpm"], "keyscale": meta["keyscale"]}
        agree_key += g["keyscale"] == r["keyscale"]
        ratio = r["bpm"] / g["bpm"] if g["bpm"] else 0
        near_bpm += 0.95 <= ratio <= 1.05
        flag = "" if 0.95 <= ratio <= 1.05 else f"   <-- gemini said {g['bpm']}"
        print(f"{r['name']:<22} {r['bpm']:>4} bpm (conf {r['bpm_confidence']:.1f})  {r['keyscale']:<9} "
              f"({r['key_votes']}/3 profiles)  {src['title'][:40]}{flag}")
        if dry_run:
            continue
        meta["bpm"], meta["keyscale"] = r["bpm"], r["keyscale"]
        src["measured"] = {"bpm_from": "essentia RhythmExtractor2013", "key_from": "essentia KeyExtractor",
                           "bpm_raw": r["bpm_raw"], "bpm_confidence": r["bpm_confidence"], "keys": r["keys"], "gemini": g}
        path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nkey same as Gemini: {agree_key}/{len(jobs)}   "
          f"bpm within 5% of Gemini: {near_bpm}/{len(jobs)}")
