"""Put the Key-BPM-Finder (vocalremover.org) BPM into every song's json.

  python -P apply_kbf_bpm.py

Reads kbf_results.csv, backs each json up to _gemini\\before_kbf_bpm\\<label>\\
(once, so re-running never overwrites the original backup), sets "bpm" to the
site's value and records where it came from. The key stays Essentia's; the
Essentia BPM is kept under source.measured.essentia_bpm.
"""
from __future__ import annotations

import csv
import json
import pathlib
import shutil

AUDIO = pathlib.Path(r"E:\ScoreStudio_audio")
OUT = AUDIO / "acestep"
KBF = AUDIO / "_gemini" / "kbf_results.csv"
BACKUP = AUDIO / "_gemini" / "before_kbf_bpm"
SOURCE = "vocalremover.org Key-BPM-Finder"


def main() -> None:
    changed = same = 0
    for r in csv.DictReader(KBF.open(encoding="utf-8-sig")):
        stem, label = r["file"].removesuffix(".opus"), r["label"]
        path = OUT / label / f"{stem}.json"
        meta = json.loads(path.read_text(encoding="utf-8"))
        back = BACKUP / label / path.name
        if not back.exists():
            back.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, back)
        m = meta["source"]["measured"]
        if "essentia_bpm" not in m:
            m["essentia_bpm"] = meta["bpm"]
        site = int(round(float(r["bpm"])))
        same += site == m["essentia_bpm"]
        changed += site != meta["bpm"]
        meta["bpm"] = site
        m["bpm_from"] = SOURCE
        path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"bpm now from the site; {changed} values changed this run, "
          f"{same} already matched Essentia; backups in {BACKUP}")


if __name__ == "__main__":
    main()
