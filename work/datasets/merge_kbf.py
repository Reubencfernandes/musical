"""Merge Key-BPM-Finder (vocalremover.org) results into one CSV.

    python -P merge_kbf.py

Reads E:\\ScoreStudio_audio\\_gemini\\kbf\\round*.txt ("id bpm key;..." as read off
the site's table, id = file stem or its last 11 characters, key like "Abm"/"F#")
and writes E:\\ScoreStudio_audio\\_gemini\\kbf_results.csv with the site's columns
File, BPM, Key, Camelot (plus label) for every song in selected_songs.csv.
"""
import csv
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parent
KBF = pathlib.Path(r"E:\ScoreStudio_audio\_gemini\kbf")
OUT = pathlib.Path(r"E:\ScoreStudio_audio\_gemini\kbf_results.csv")

# Camelot wheel: major = B, minor = A.
CAMELOT = {"B": "1B", "F#": "2B", "Gb": "2B", "C#": "3B", "Db": "3B", "Ab": "4B", "Eb": "5B",
           "Bb": "6B", "F": "7B", "C": "8B", "G": "9B", "D": "10B", "A": "11B", "E": "12B",
           "Abm": "1A", "G#m": "1A", "Ebm": "2A", "D#m": "2A", "Bbm": "3A", "A#m": "3A", "Fm": "4A",
           "Cm": "5A", "Gm": "6A", "Dm": "7A", "Am": "8A", "Em": "9A", "Bm": "10A", "F#m": "11A",
           "C#m": "12A"}


def main() -> None:
    rows = list(csv.DictReader(open(HERE / "selected_songs.csv", encoding="utf-8-sig")))
    by_id = {r["video_id"]: r for r in rows}
    found = {}
    for f in sorted(KBF.glob("round*.txt")):
        for item in re.split(r"[;\n]", f.read_text(encoding="utf-8")):
            parts = item.strip().split()
            if len(parts) != 3:
                continue
            ident, bpm, key = parts
            vid = ident[-11:]
            if vid in by_id:
                found[vid] = (bpm, key)
    with open(OUT, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["file", "bpm", "key", "camelot", "label"])
        for r in rows:
            if r["video_id"] not in found:
                continue
            bpm, key = found[r["video_id"]]
            name = key[:-1] + " minor" if key.endswith("m") else key + " major"
            w.writerow([f'{r["label"]}_{r["video_id"]}.opus', bpm, name, CAMELOT.get(key, ""), r["label"]])
    missing = [f'{r["label"]}_{r["video_id"]}' for r in rows if r["video_id"] not in found]
    print(f"{len(found)} of {len(rows)} songs have site results -> {OUT}")
    if missing:
        print(f"{len(missing)} still missing, e.g. {missing[:5]}")


if __name__ == "__main__":
    main()
