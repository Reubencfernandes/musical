"""Second pass over tagged songs: fill the gaps the first answer left.

  python -P fix_tags.py check  ado    list problems, change nothing
  python -P fix_tags.py clean  ado    local fixes only (no Gemini)
  python -P fix_tags.py submit ado    batch-ask Gemini about the rest
  python -P fix_tags.py wait   ado    poll, then patch the files

Local fixes: singers listed under instruments are removed (vocal chops stay),
time signature / BPM / key wording is cut from captions.
Gemini fixes (audio + the existing lyrics are sent): an instrument descriptor
for every non-sung section tag that has none, and a second BPM count where the
first one is below 60 or above 200 (likely half or double time).
"""
from __future__ import annotations

import json
import pathlib
import re
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))  # python -P drops it
from batch_tag import DONE, STATE_DIR, client  # noqa: E402
from tag_songs import MODEL, OUT_ROOT  # noqa: E402

NONSUNG = ("Intro", "Interlude", "Instrumental", "Drop", "Build", "Breakdown",
           "Outro", "Fade Out")
TAG = re.compile(r"^\[([^\]]+)\]\s*$", re.M)
SINGER = re.compile(r"\bvocals?\b|\bsinger\b|\bvoice\b", re.I)  # a choir counts as a sound source
CAPTION_JUNK = re.compile(
    r",?\s*(?:set )?(?:in|with) (?:a |an )?(?:slow |fast |steady )?\d/\d(?: meter| time)?|"
    r",?\s*(?:at |around )?\d{2,3}\s*bpm|"
    r",?\s*in (?:the key of )?[A-G][#b♭♯]? (?:major|minor)", re.I)

PROMPT = """Listen to this whole song. Below are its lyrics with section tags; the
numbered tags marked <<?>> are sections with no singing whose lead instrument
is missing.

{lyrics}

Return JSON:
- descriptors: for EVERY numbered tag, its number and the one or two
  instruments that lead that section, lowercase, short, e.g. "piano",
  "distorted guitar and drums", "strings", "synth and 808 bass". Name only
  instruments you hear in that section.
- bpm: {bpm_task}
"""
BPM_ASK = ("the first count gave {bpm} bpm, which looks like half or double time. "
           "Count the main pulse a listener would clap to and return it as an integer.")
BPM_SKIP = "return 0."


def schema():
    from pydantic import BaseModel

    class Desc(BaseModel):
        n: int
        descriptor: str

    class Fix(BaseModel):
        descriptors: list[Desc]
        bpm: int

    return Fix


def songs(label: str):
    for meta_path in sorted((OUT_ROOT / label).glob("*.json")):
        stem = meta_path.with_suffix("")
        yield stem, json.loads(meta_path.read_text(encoding="utf-8")), \
            stem.with_suffix(".lyrics.txt").read_text(encoding="utf-8")


def gaps(lyrics: str) -> list[int]:
    """Offsets of non-sung tags with no descriptor."""
    return [m.start() for m in TAG.finditer(lyrics)
            if m.group(1).strip() in NONSUNG]


def bad_bpm(meta: dict) -> bool:
    return not 60 <= meta["bpm"] <= 200


def local_fixes(meta: dict) -> list[str]:
    done = []
    singers = [i for i in meta["instruments"] if SINGER.search(i) and not re.search(r"chop|sample", i, re.I)]
    if singers:
        meta["instruments"] = [i for i in meta["instruments"] if i not in singers]
        done.append(f"dropped {singers} from instruments")
    cap = CAPTION_JUNK.sub("", meta["caption"])
    cap = re.sub(r"\s{2,}", " ", cap).replace(" ,", ",").replace(" .", ".")
    if cap != meta["caption"]:
        done.append("caption: cut metre/bpm/key wording")
        meta["caption"] = cap
    return done


def check(label: str, write: bool) -> None:
    for stem, meta, lyrics in songs(label):
        notes = local_fixes(meta)
        if write and notes:
            stem.with_suffix(".json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        if gaps(lyrics):
            notes.append(f"{len(gaps(lyrics))} non-sung tag(s) without instrument -> Gemini")
        if bad_bpm(meta):
            notes.append(f"bpm {meta['bpm']} -> Gemini")
        if notes:
            print(f"{stem.name}  {meta['source']['title']}\n   " + "\n   ".join(notes))


def numbered(lyrics: str) -> str:
    n = 0

    def mark(m):
        nonlocal n
        if m.group(1).strip() in NONSUNG:
            n += 1
            return f"{m.group(0).rstrip()}  <<? {n}>>"
        return m.group(0)
    return TAG.sub(mark, lyrics)


def submit(label: str) -> None:
    from google.genai import types

    state_path = STATE_DIR / f"{label}.fix.json"
    if state_path.exists() and not json.loads(state_path.read_text())["collected"]:
        sys.exit("a fix job is already waiting; run wait first")
    c = client()
    Fix = schema()
    config = types.GenerateContentConfig(
        response_mime_type="application/json", response_schema=Fix, temperature=0.2)
    reqs, uploads, order = [], {}, []
    for stem, meta, lyrics in songs(label):
        if not gaps(lyrics) and not bad_bpm(meta):
            continue
        f = c.files.upload(file=str(stem.with_suffix(".opus")), config={"mime_type": "audio/ogg"})
        uploads[stem.name] = f.name
        order.append(stem.name)
        task = BPM_ASK.format(bpm=meta["bpm"]) if bad_bpm(meta) else BPM_SKIP
        reqs.append(types.InlinedRequest(
            contents=[types.Content(role="user", parts=[
                types.Part.from_uri(file_uri=f.uri, mime_type="audio/ogg"),
                types.Part.from_text(text=PROMPT.format(lyrics=numbered(lyrics), bpm_task=task))])],
            metadata={"stem": stem.name}, config=config))
        print(f"   uploaded {len(order)}  {stem.name}", flush=True)
    if not reqs:
        sys.exit("nothing to fix")
    job = c.batches.create(model=MODEL, src=reqs, config={"display_name": f"acestep-fix-{label}"})
    state_path.write_text(json.dumps({"job": job.name, "order": order, "uploads": uploads,
                                      "collected": False}, indent=1), encoding="utf-8")
    print(f"job {job.name}: {job.state}  ({len(reqs)} songs)")


def collect(label: str) -> None:
    state_path = STATE_DIR / f"{label}.fix.json"
    st = json.loads(state_path.read_text(encoding="utf-8"))
    c = client()
    while True:
        try:
            job = c.batches.get(name=st["job"])
        except Exception as e:
            print(f"   poll failed ({e})"); time.sleep(60); continue
        state = job.state.name
        print(f"{time.strftime('%H:%M:%S')}  {state}", flush=True)
        if state in DONE:
            break
        time.sleep(120)
    Fix = schema()
    for i, item in enumerate(job.dest.inlined_responses or []):
        name = (item.metadata or {}).get("stem") or st["order"][i]
        stem = OUT_ROOT / label / name
        try:
            if item.error:
                raise RuntimeError(item.error)
            fix = Fix.model_validate_json(item.response.text)
        except Exception as e:
            print(f"   {name}: no usable answer ({str(e)[:150]})"); continue
        meta = json.loads(stem.with_suffix(".json").read_text(encoding="utf-8"))
        lyrics = stem.with_suffix(".lyrics.txt").read_text(encoding="utf-8")
        got = {d.n: d.descriptor.strip().lower() for d in fix.descriptors if d.descriptor.strip()}
        n = 0

        def fill(m):
            nonlocal n
            base = m.group(1).strip()
            if base not in NONSUNG:
                return m.group(0)
            n += 1
            return f"[{base} - {got[n]}]" if n in got else m.group(0)
        lyrics2 = TAG.sub(fill, lyrics)
        note = []
        if lyrics2 != lyrics:
            stem.with_suffix(".lyrics.txt").write_text(lyrics2, encoding="utf-8")
            note.append(f"{len(got)} descriptor(s)")
        if bad_bpm(meta) and fix.bpm:
            note.append(f"bpm {meta['bpm']} -> {fix.bpm}")
            meta["bpm"] = fix.bpm
            stem.with_suffix(".json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"   {name}: {', '.join(note) or 'unchanged'}")
    for f in st["uploads"].values():
        try:
            c.files.delete(name=f)
        except Exception:
            pass
    st["collected"] = True
    state_path.write_text(json.dumps(st, indent=1), encoding="utf-8")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) != 3 or sys.argv[1] not in ("check", "clean", "submit", "wait"):
        sys.exit(__doc__)
    cmd, label = sys.argv[1:]
    {"check": lambda: check(label, False), "clean": lambda: check(label, True),
     "submit": lambda: submit(label), "wait": lambda: collect(label)}[cmd]()


if __name__ == "__main__":
    main()
