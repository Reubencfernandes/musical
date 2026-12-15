"""Build ACE-Step 1.5 training JSONs for the Ado and whole-set LoRAs.

Writes to E:\\ScoreStudio_audio\\_lora\\datasets:
  train_all.json  every training song (the Ado LoRA uses the ado_* subset)
  holdout.json    20 songs kept out of both LoRAs, used as listening-test prompts
Audio paths point at the Modal Volume layout (/vol/songs/<label>/<stem>.opus).
"""
import json
import pathlib
import random
import subprocess
import sys

AUDIO = pathlib.Path(r"E:\ScoreStudio_audio")
SRC = AUDIO / "acestep"
OUT = AUDIO / "_lora" / "datasets"
VOL_SONGS = "/vol/songs"
ADO_HOLDOUT = 5
OTHER_HOLDOUT = 15


def duration(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout
    return float(out.strip())


def is_sung(lyrics):
    return any(l.strip() and not l.strip().startswith("[") for l in lyrics.splitlines())


# Same wrapper ACE-Step 1.5 applies at generation time (handler _format_lyrics),
# so the LoRA is trained on the lyric tokens it will see when used.
def format_lyrics(lyrics, language):
    return f"# Languages\n{language}\n\n# Lyric\n{lyrics}<|endoftext|>"


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    songs = []
    for meta_path in sorted(SRC.glob("*/*.json")):
        label = meta_path.parent.name
        stem = meta_path.stem
        audio = meta_path.with_suffix(".opus")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        raw = meta_path.with_name(stem + ".lyrics.txt").read_text(encoding="utf-8").strip()
        sung = is_sung(raw)
        language = meta["language"] if sung else "unknown"
        lyrics = raw if sung else "[Instrumental]"
        songs.append({
            "id": stem,
            "filename": audio.name,
            "audio_path": f"{VOL_SONGS}/{label}/{audio.name}",
            "label": label,
            "caption": meta["caption"],
            "lyrics": format_lyrics(lyrics, language),
            "raw_lyrics": lyrics,
            "bpm": meta["bpm"],
            "keyscale": meta["keyscale"],
            "timesignature": meta["timesignature"],
            "language": language,
            "duration": int(round(duration(audio))),
            "is_instrumental": not sung,
            "custom_tag": "",
            "prompt_override": None,
        })

    rng = random.Random(42)
    typical = [s for s in songs if not s["is_instrumental"] and s["duration"] <= 400]
    by_label = {}
    for s in typical:
        by_label.setdefault(s["label"], []).append(s)
    holdout = rng.sample(by_label["ado"], ADO_HOLDOUT)
    others = sorted((l for l in by_label if l != "ado"), key=lambda l: -len(by_label[l]))
    holdout += [rng.choice(by_label[l]) for l in others[:OTHER_HOLDOUT]]
    held = {s["id"] for s in holdout}
    train = [s for s in songs if s["id"] not in held]

    OUT.mkdir(parents=True, exist_ok=True)
    meta_block = {"name": "kiku_style_set", "custom_tag": "", "tag_position": "prepend", "genre_ratio": 0}
    for name, rows in (("train_all.json", train), ("holdout.json", holdout)):
        doc = {"metadata": {**meta_block, "num_samples": len(rows)}, "samples": rows}
        (OUT / name).write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")

    ado_train = sum(s["label"] == "ado" for s in train)
    print(f"{len(songs)} songs: {len(train)} train ({ado_train} Ado), {len(holdout)} held out")
    print(f"instrumental: {sum(s['is_instrumental'] for s in songs)}, "
          f"longest: {max(s['duration'] for s in songs)} s")
    for s in holdout:
        print(f"  holdout {s['id']} {s['duration']}s")


def ado_v2(tag="ado_vocal", genre_ratio=30):
    """Ado training set with a trigger tag and short genre-only prompts for genre_ratio % of songs."""
    sys.stdout.reconfigure(encoding="utf-8")
    train = json.loads((OUT / "train_all.json").read_text(encoding="utf-8"))["samples"]
    rows = []
    for s in (s for s in train if s["label"] == "ado"):
        meta = json.loads((SRC / s["label"] / f"{s['id']}.json").read_text(encoding="utf-8"))
        rows.append({**s, "custom_tag": tag, "genre": ", ".join(meta["genres"]) + ", Japanese vocals"})
    doc = {"metadata": {"name": "ado_v2", "custom_tag": tag, "tag_position": "prepend",
                        "genre_ratio": genre_ratio, "num_samples": len(rows)}, "samples": rows}
    (OUT / "ado_v2.json").write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"ado_v2.json: {len(rows)} songs, tag '{tag}', genre_ratio {genre_ratio}")


VOCALS = {"ja": "Japanese vocals", "en": "English vocals", "ko": "Korean vocals", "de": "German vocals"}


def all_v2(genre_ratio=30):
    """Whole set with one trigger tag per artist (<label>_style) and short genre prompts for genre_ratio %."""
    sys.stdout.reconfigure(encoding="utf-8")
    train = json.loads((OUT / "train_all.json").read_text(encoding="utf-8"))["samples"]
    rows = []
    for s in train:
        meta = json.loads((SRC / s["label"] / f"{s['id']}.json").read_text(encoding="utf-8"))
        voice = "instrumental" if s["is_instrumental"] else VOCALS.get(s["language"], "vocals")
        rows.append({**s, "custom_tag": f"{s['label']}_style", "genre": ", ".join(meta["genres"] + [voice])})
    doc = {"metadata": {"name": "all_v2", "tag_position": "prepend", "genre_ratio": genre_ratio,
                        "num_samples": len(rows)}, "samples": rows}
    (OUT / "all_v2.json").write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")
    tags = sorted({r["custom_tag"] for r in rows})
    print(f"all_v2.json: {len(rows)} songs, {len(tags)} tags, genre_ratio {genre_ratio}")
    print(", ".join(tags))
    print("example short prompt:", rows[0]["custom_tag"] + ", " + rows[0]["genre"])


if __name__ == "__main__":
    {"ado_v2": ado_v2, "all_v2": all_v2}.get((sys.argv[1:] or ["main"])[0], main)()
