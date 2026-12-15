"""Turn downloaded songs into an ACE-Step LoRA dataset, tagged by Gemini.

For each song it writes, into <audio root>/acestep/<label>/:
  <label>_<video_id>.opus        the audio, remuxed from .webm (no re-encode)
  <label>_<video_id>.lyrics.txt  lyrics with [Verse]/[Chorus]/... tags
  <label>_<video_id>.json        caption, bpm, keyscale, timesignature,
                                 language, plus instruments/genres/moods

Everything in the .json and .lyrics.txt comes from Gemini listening to the
audio; ffmpeg only repackages the audio.

Why .opus: YouTube audio arrives as .webm, which Gemini and AI Studio treat
as a video with no picture, so the sound is never counted ("token count
failed"). The same Opus stream in an Ogg file is read as audio.

usage:
  set GEMINI_API_KEY=...
  python -P tag_songs.py --ids JO66tA5Yngs,xxxx     tag these videos
  python -P tag_songs.py --test 5                   tag 5 songs, one per artist
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import pathlib
import re
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
AUDIO_ROOT = pathlib.Path(os.environ.get("SCORESTUDIO_AUDIO", r"E:\ScoreStudio_audio"))
OUT_ROOT = AUDIO_ROOT / "acestep"
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.8-flash")
THINKING = os.environ.get("GEMINI_THINKING")  # e.g. "low" / "high"; unset = model default
TIMEOUT_MS = 10 * 60 * 1000  # per request; a stuck request is retried

PROMPT = """Listen to this whole song and annotate it for a music-generation training set.

Metadata hint (may be wrong, use it only to help spelling): artist "{artist}",
video title "{title}".

Return JSON with:
- lyrics: what is actually sung in THIS recording, start to end, one sung
  phrase per line, in the original writing system (Japanese in kanji/kana as
  officially written, English words in English, no romaji, no translation).
  When you know the song's official lyric sheet, use its kanji/kana
  spelling for the words you hear, but write only what is sung here.
  Put a section tag on its own line before each section. Section names:
  Intro, Verse 1, Verse 2, Verse 3, Pre-Chorus, Chorus, Post-Chorus,
  Final Chorus, Bridge, Interlude, Instrumental, Guitar Solo, Piano
  Interlude, Build, Drop, Breakdown, Outro, Fade Out.
  A verse is the whole stretch of singing from the start (or from after a
  chorus or interlude) up to the pre-chorus or chorus, however many lines
  it has, so the first one is always [Verse 1] and the next [Verse 2].
  Every section with no singing (Intro, Interlude, Instrumental, Drop,
  Build, Breakdown, Outro, Fade Out) MUST carry ONE descriptor after " - "
  naming the one or two instruments that lead it, e.g. [Intro - piano],
  [Drop - synth brass and 808 bass], [Interlude - strings],
  [Outro - piano and strings]. [Guitar Solo] and [Piano Interlude] already
  name theirs.
  Sung sections may carry ONE descriptor only for a clear change in
  delivery or energy, e.g. [Chorus - powerful], [Bridge - whispered],
  [Verse 1 - rap], [Final Chorus - anthemic].
  Never stack descriptors ("[Chorus - anthemic - epic]" is wrong), and only
  name instruments that are also in the instruments list.
  Instrumental sections get the tag with no lines under it. Backing vocals,
  echoes and call-backs go in parentheses after the lead line, e.g.
  "We rise together (together)". Leave one blank line between sections.
  Repeat every chorus in full each time it is sung.
  Do not add timestamps, notes, translations or lines that are not sung.
  If the song has no vocals, return just the section tags.
- caption: 2-4 sentences describing the sound for a text-to-music model:
  genre and sub-genre, the instruments and how they are played, the lead
  vocal (gender, register, timbre, delivery), tempo feel, mood, and
  production/mix character. Never name the artist, the song or any anime,
  film or game, and never put BPM, key or time signature in the caption
  (they have their own fields).
- language: ISO 639-1 code of the main sung language ("ja", "en", ...),
  or "instrumental".
- timesignature: beats per bar as a string: "4" for 4/4, "3" for 3/4,
  "6" for 6/8, "2" for 2/4. A shuffle, swing or triplet feel over four
  beats is still "4"; use "6" only for a true 6/8 lilt counted in two.
- bpm: the tempo in beats per minute (integer), counted on the main pulse a
  listener would clap to (not half or double time).
- keyscale: the key of the song, like "D major" or "F# minor" (the key of
  the final chorus if it modulates).
- genres: 2-5 genre tags, lowercase (e.g. "j-rock", "anime", "electropop").
- instruments: every instrument or sound source you can hear, lowercase,
  specific where possible (e.g. "distorted electric guitar", "slap bass",
  "string section", "808 bass", "piano", "synth pad", "drum machine").
  Count sampled or chopped vocal sounds here ("vocal chop"), but not the
  singers themselves; they go in vocals.
- vocals: short description, e.g. "female lead, layered harmonies, male rap".
- moods: 2-5 mood tags, lowercase.
"""


def schema():
    from pydantic import BaseModel

    class Tags(BaseModel):
        lyrics: str
        caption: str
        language: str
        timesignature: str
        bpm: int
        keyscale: str
        genres: list[str]
        instruments: list[str]
        vocals: str
        moods: list[str]

    return Tags


# ---------------------------------------------------------------- audio

def find_audio(label: str, vid: str) -> pathlib.Path:
    hits = [p for p in (AUDIO_ROOT / label).glob("*") if p.name.endswith(f"[{vid}].webm")]
    if not hits:
        raise FileNotFoundError(f"no .webm for {label}/{vid}")
    return hits[0]


def to_opus(src: pathlib.Path, dst: pathlib.Path) -> None:
    if dst.exists() and dst.stat().st_size:
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".tmp.opus")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-vn",
                    "-map_metadata", "-1", "-c:a", "copy", "-f", "ogg", str(tmp)],
                   check=True)
    tmp.replace(dst)


# ---------------------------------------------------------------- gemini

def ask_gemini(client, opus: pathlib.Path, artist: str, title: str):
    from google.genai import types

    Tags = schema()
    part = types.Part.from_bytes(data=opus.read_bytes(), mime_type="audio/ogg")
    from google.genai import errors
    import httpx

    t0 = time.time()
    for attempt in range(8):  # the model sometimes answers 503 "high demand"
        try:
            resp = client.models.generate_content(
                model=MODEL,
                contents=[part, PROMPT.format(artist=artist, title=title)],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json", response_schema=Tags,
                    temperature=0.2,
                    thinking_config=(types.ThinkingConfig(thinking_level=THINKING)
                                     if THINKING else None)),
            )
            break
        except (errors.APIError, httpx.TransportError) as e:
            # 429/500/503 and dropped or timed-out connections are worth a retry
            code = e.code if isinstance(e, errors.APIError) else type(e).__name__
            fatal = isinstance(e, errors.APIError) and e.code not in (429, 500, 503)
            if fatal or attempt == 7:
                raise
            wait = min(30 * 2 ** attempt, 600)
            print(f"   {code} from Gemini, retrying in {wait} s")
            time.sleep(wait)
    tags = Tags.model_validate_json(resp.text).model_dump()
    u = resp.usage_metadata
    usage = {"seconds": round(time.time() - t0, 1),
             "prompt_tokens": u.prompt_token_count,
             "output_tokens": u.candidates_token_count,
             "thinking_tokens": getattr(u, "thoughts_token_count", None)}
    return tags, usage


def write_outputs(stem: pathlib.Path, r: dict, tags: dict, usage: dict,
                  model: str = MODEL) -> None:
    """Write <stem>.lyrics.txt and <stem>.json from Gemini's answer."""
    label, vid = r["label"], r["video_id"]
    meta = {
        "caption": tags["caption"],
        "bpm": tags["bpm"],
        "keyscale": tags["keyscale"],
        "timesignature": tags["timesignature"],
        "language": tags["language"],
        "genres": tags["genres"],
        "instruments": tags["instruments"],
        "vocals": tags["vocals"],
        "moods": tags["moods"],
        "source": {"label": label, "video_id": vid, "title": r["title"],
                   "url": r["url"], "model": model, "usage": usage},
    }
    lyrics = re.sub(r"[ 　]+", " ", tags["lyrics"])  # wide spaces -> normal
    lyrics = re.sub(r"\n{3,}", "\n\n", lyrics.strip()) + "\n"
    stem.with_suffix(".lyrics.txt").write_text(lyrics, encoding="utf-8")
    stem.with_suffix(".json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- main

def rows_for(args) -> list[dict]:
    src = HERE / "selected_songs.csv"
    if not src.exists():
        src = HERE / "all_songs.csv"
    rows = list(csv.DictReader(open(src, encoding="utf-8-sig")))
    if args.ids:
        want = args.ids.split(",")
        by = {r["video_id"]: r for r in rows}
        if not set(want) <= by.keys():  # fall back to the full list
            by.update({r["video_id"]: r for r in csv.DictReader(
                open(HERE / "all_songs.csv", encoding="utf-8-sig"))})
        return [by[v] for v in want]
    picked, seen = [], set()
    for r in rows:
        if (r["label"] not in seen and r["kind"] == "original"
                and float(r["duration_seconds"] or 0) <= 300):
            seen.add(r["label"]); picked.append(r)
        if len(picked) >= args.test:
            break
    return picked


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--ids", help="comma-separated video ids")
    ap.add_argument("--test", type=int, default=5)
    ap.add_argument("--redo", action="store_true", help="ask Gemini again even if tagged")
    args = ap.parse_args()

    from google import genai
    from google.genai import types
    # Without a timeout one dropped connection waits forever (seen: >1 h).
    client = genai.Client(http_options=types.HttpOptions(timeout=TIMEOUT_MS))

    for r in rows_for(args):
        label, vid = r["label"], r["video_id"]
        stem = OUT_ROOT / label / f"{label}_{vid}"
        opus = stem.with_suffix(".opus")
        to_opus(find_audio(label, vid), opus)
        print(f"\n== {label} / {r['title']}  [{vid}]")
        meta_path = stem.with_suffix(".json")
        if meta_path.exists() and not args.redo:
            print("   already tagged, skipping (use --redo)")
            continue
        tags, usage = ask_gemini(client, opus, r["label"], r["title"])
        write_outputs(stem, r, tags, usage)
        print(f"   {tags['bpm']} bpm, {tags['keyscale']}, time sig {tags['timesignature']}, lang {tags['language']}")
        print(f"   tokens in {usage['prompt_tokens']}, out {usage['output_tokens']}, "
              f"thinking {usage['thinking_tokens']}, {usage['seconds']} s")
        print(f"   caption: {tags['caption']}")
        print(f"   instruments: {', '.join(tags['instruments'])}")
        print("   lyrics head:\n      " + "\n      ".join(lyrics.splitlines()[:8]))


if __name__ == "__main__":
    main()
