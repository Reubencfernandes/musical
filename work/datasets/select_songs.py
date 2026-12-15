"""Pick one clip per song for Gemini tagging.

Reads all_songs.csv, asks Gemini (text only, titles + metadata) which song each
video is and whether it is one complete song, then:
  * drops medleys, concert digests, openings and anything over MAX_SECONDS,
  * keeps one video per song per artist (studio > feature > cover > remix >
    live > short edit), and drops a cover when the original artist's own
    version of that song is already in the set.

Writes selected_songs.csv and dropped_songs.csv next to this script.
Gemini answers are cached in <audio root>/_gemini/titles/<label>.json, so a
rerun only asks again for labels whose rows changed.

usage:  set GEMINI_API_KEY=...   then   python -P select_songs.py [label ...]
        (labels limit the run, e.g. "ado"; the CSVs then hold only those labels)
"""
from __future__ import annotations

import concurrent.futures as cf
import csv
import hashlib
import json
import os
import pathlib
import re
import sys
import time
import unicodedata

import httpx
from google import genai
from google.genai import errors, types
from pydantic import BaseModel

HERE = pathlib.Path(__file__).resolve().parent
AUDIO_ROOT = pathlib.Path(os.environ.get("SCORESTUDIO_AUDIO", r"E:\ScoreStudio_audio"))
CACHE = AUDIO_ROOT / "_gemini" / "titles"
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.8-flash")
MAX_SECONDS = 600  # ACE-Step 1.5 generates up to 10 min

# Lower is better when the same song has several videos.
KIND_RANK = {"original": 0, "feature": 1, "cover": 2, "remix": 3,
             "suite": 4, "live": 5, "concert": 6, "short_version": 7}


class Clip(BaseModel):
    video_id: str
    song: str
    original_artist: str
    single_song: bool
    full_length: bool
    reason: str


class Clips(BaseModel):
    clips: list[Clip]


PROMPT = """You are cleaning a music dataset. Below are YouTube videos from the channel of
the Japanese artist "{label}". For EVERY row return one item:

- video_id: copied exactly.
- song: the song's own title as officially written. Use the Japanese script
  title when the song has one, even if this video spells it in romaji or
  English (e.g. "Zankyosanka" -> "残響散歌", "Kachoufugetsu" -> "花鳥風月").
  Strip artist names, feat./with credits, brackets such as 「」『』, and version
  or tie-in notes ("MUSIC VIDEO", "Lyric Video", "LIVE", "-3 nuits ver.-",
  "FULL ver.", "THE FIRST TAKE", anime/movie names). Different arrangements
  or versions of one song get the SAME song string, written identically on
  every row, so rows can be grouped by it.
- original_artist: who originally released the song (the channel artist
  unless this is a cover of someone else's song).
- single_song: true only if the video is one song performed from start to end.
  false for medleys, several songs, concert or tour digests, trailers, opening
  movies, teasers, interviews, talk, or non-music.
- full_length: false for short / TV size / YouTube edit / excerpt versions.
- reason: a few words, only when single_song or full_length is false.

kind and seconds come from the uploader's metadata and may be wrong.

Rows (video_id | kind | seconds | title):
{rows}
"""


# Within one kind: the plain studio track beats an alternate arrangement or a
# video edit, and "Official Audio" (no MV sound effects) beats the MV.
VARIANT = re.compile(r"ver\.|version|another story|remix|360|弾き語り|acoustic|"
                     r"sped up|slowed|live|lyric video|piano", re.I)


def title_rank(title: str) -> int:
    if VARIANT.search(title):
        return 2
    return 0 if re.search(r"official audio", title, re.I) else 1


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", s).casefold()
    return re.sub(r"[\s\W_]+", "", s)


def ask(client: genai.Client, label: str, rows: list[dict]) -> dict[str, dict]:
    body = "\n".join(f"{r['video_id']} | {r['kind']} | {r['duration_seconds']} | {r['title']}"
                     for r in rows)
    digest = hashlib.sha1((MODEL + PROMPT + body).encode()).hexdigest()[:12]
    cache = CACHE / f"{label}.json"
    if cache.exists():
        saved = json.loads(cache.read_text(encoding="utf-8"))
        if saved.get("digest") == digest:
            return saved["clips"]

    want = {r["video_id"] for r in rows}
    got: dict[str, dict] = {}
    for _ in range(3):
        todo = [r for r in rows if r["video_id"] not in got]
        if not todo:
            break
        text = "\n".join(f"{r['video_id']} | {r['kind']} | {r['duration_seconds']} | {r['title']}"
                         for r in todo)
        for attempt in range(8):  # 503 "high demand" comes and goes
            try:
                resp = client.models.generate_content(
                    model=MODEL,
                    contents=PROMPT.format(label=label, rows=text),
                    config=types.GenerateContentConfig(
                        response_mime_type="application/json", response_schema=Clips,
                        temperature=0),
                )
                break
            except (errors.APIError, httpx.TransportError) as e:
                fatal = isinstance(e, errors.APIError) and e.code not in (429, 500, 503)
                if fatal or attempt == 7:
                    raise
                time.sleep(min(30 * 2 ** attempt, 600))
        for c in Clips.model_validate_json(resp.text).clips:
            if c.video_id in want:
                got[c.video_id] = c.model_dump()
    missing = want - got.keys()
    if missing:
        raise RuntimeError(f"{label}: no answer for {sorted(missing)}")
    CACHE.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps({"digest": digest, "model": MODEL, "clips": got},
                                ensure_ascii=False, indent=1), encoding="utf-8")
    return got


def audio_files() -> dict[str, pathlib.Path]:
    found = {}
    for p in AUDIO_ROOT.glob("*/*"):
        m = re.search(r"\[([\w-]{11})\]\.\w+$", p.name)
        if m and not p.parent.name.startswith("_"):
            found[m.group(1)] = p
    return found


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    rows = list(csv.DictReader(open(HERE / "all_songs.csv", encoding="utf-8-sig")))
    if sys.argv[1:]:
        rows = [r for r in rows if r["label"] in sys.argv[1:]]
    by_label: dict[str, list[dict]] = {}
    for r in rows:
        by_label.setdefault(r["label"], []).append(r)

    # Without a timeout one dropped connection waits forever.
    client = genai.Client(http_options=types.HttpOptions(timeout=5 * 60 * 1000))
    info: dict[str, dict] = {}
    with cf.ThreadPoolExecutor(6) as pool:
        jobs = {pool.submit(ask, client, lab, rs): lab for lab, rs in by_label.items()}
        for job in cf.as_completed(jobs):
            info.update(job.result())
            print(f"titles read: {jobs[job]}")

    files = audio_files()
    dropped: list[dict] = []
    keep: dict[tuple[str, str], dict] = {}
    seen_ids: set[str] = set()

    def drop(r, why):
        dropped.append({**r, "song": info.get(r["video_id"], {}).get("song", ""), "why": why})

    for r in rows:
        vid, c = r["video_id"], info[r["video_id"]]
        secs = float(r["duration_seconds"] or 0)
        if vid in seen_ids:
            drop(r, "same video listed twice"); continue
        seen_ids.add(vid)
        if vid not in files:
            drop(r, "no audio file"); continue
        if not c["single_song"]:
            drop(r, f"not one song: {c['reason']}"); continue
        if secs > MAX_SECONDS:
            drop(r, f"over {MAX_SECONDS // 60} min ({int(secs)} s)"); continue
        if r["kind"] in ("live", "concert"):
            drop(r, "live recording"); continue
        r = {**r, "song": c["song"], "original_artist": c["original_artist"],
             "full_length": c["full_length"], "audio": str(files[vid])}
        key = (r["label"], norm(c["song"]))
        rank = (KIND_RANK.get(r["kind"], 9) + (0 if c["full_length"] else 10),
                title_rank(r["title"]), -secs)
        r["_rank"] = rank
        old = keep.get(key)
        if old is None or rank < old["_rank"]:
            if old:
                drop(old, f"repeat of {r['video_id']}")
            keep[key] = r
        else:
            drop(r, f"repeat of {old['video_id']}")

    # A cover is a repeat when the original artist's own version is kept too.
    own = {norm(r["song"]) for r in keep.values() if r["kind"] != "cover"}
    for key, r in list(keep.items()):
        if r["kind"] == "cover" and norm(r["song"]) in own and norm(r["original_artist"]) != norm(r["label"]):
            other = next(o for o in keep.values() if o is not r and norm(o["song"]) == norm(r["song"]))
            drop(r, f"cover of a song kept as {other['label']}/{other['video_id']}")
            del keep[key]

    cols = ["label", "video_id", "song", "title", "kind", "duration_seconds",
            "original_artist", "full_length", "url", "audio"]
    sel = sorted(keep.values(), key=lambda r: (r["label"], r["song"]))
    with open(HERE / "selected_songs.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, cols, extrasaction="ignore"); w.writeheader(); w.writerows(sel)
    with open(HERE / "dropped_songs.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, ["label", "video_id", "why", "song", "title", "kind",
                               "duration_seconds", "url"], extrasaction="ignore")
        w.writeheader(); w.writerows(sorted(dropped, key=lambda r: (r["label"], r["why"])))

    print(f"\nkept {len(sel)} songs, dropped {len(dropped)} of {len(rows)} videos")
    why = {}
    for d in dropped:
        k = d["why"].split(":")[0].split(" (")[0]
        k = "repeat" if k.startswith("repeat") else k
        why[k] = why.get(k, 0) + 1
    for k, n in sorted(why.items(), key=lambda kv: -kv[1]):
        print(f"  {n:4d}  {k}")
    per = {}
    for r in sel:
        per[r["label"]] = per.get(r["label"], 0) + 1
    print("  per artist:", ", ".join(f"{k} {v}" for k, v in sorted(per.items())))
    mins = sum(float(r["duration_seconds"]) for r in sel) / 60
    print(f"  total audio {mins:.0f} min")


if __name__ == "__main__":
    main()
