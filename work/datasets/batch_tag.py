"""Tag a whole artist with the Gemini Batch API (half the price, slower).

Same prompt, schema and output files as tag_songs.py; only the transport
differs. Songs come from selected_songs.csv (run select_songs.py first).

  python -P batch_tag.py submit ado     remux, upload audio, start one batch job
  python -P batch_tag.py wait ado       poll until the job ends, then write files
  python -P batch_tag.py status ado     print the job state once

Songs that already have a .json are skipped on submit, so a rerun after a
partial failure only sends the missing ones. Job and upload names are kept in
<audio root>/_gemini/batches/<label>.json; the uploads are deleted after
the results are written (Gemini also drops them by itself after 48 h).
"""
from __future__ import annotations

import csv
import json
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))  # python -P drops it
from tag_songs import (AUDIO_ROOT, HERE, MODEL, OUT_ROOT, PROMPT, THINKING,
                       find_audio, schema, to_opus, write_outputs)

STATE_DIR = AUDIO_ROOT / "_gemini" / "batches"
DONE = {"JOB_STATE_SUCCEEDED", "JOB_STATE_PARTIALLY_SUCCEEDED", "JOB_STATE_FAILED",
        "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"}


def client():
    from google import genai
    from google.genai import types
    return genai.Client(http_options=types.HttpOptions(timeout=10 * 60 * 1000))


def rows(label: str) -> dict[str, dict]:
    src = HERE / "selected_songs.csv"
    return {r["video_id"]: r for r in csv.DictReader(open(src, encoding="utf-8-sig"))
            if r["label"] == label}


def stem(label: str, vid: str):
    return OUT_ROOT / label / f"{label}_{vid}"


def submit(label: str) -> None:
    from google.genai import types

    state_path = STATE_DIR / f"{label}.json"
    if state_path.exists():
        old = json.loads(state_path.read_text(encoding="utf-8"))
        if not old.get("collected"):
            sys.exit(f"{label} already has job {old['job']} not yet collected; run wait first")
    c = client()
    todo = [r for vid, r in rows(label).items()
            if not stem(label, vid).with_suffix(".json").exists()]
    if not todo:
        sys.exit(f"{label}: nothing to tag")
    print(f"{label}: {len(todo)} songs to tag")

    Tags = schema()
    config = types.GenerateContentConfig(
        response_mime_type="application/json", response_schema=Tags, temperature=0.2,
        thinking_config=(types.ThinkingConfig(thinking_level=THINKING) if THINKING else None))
    uploads, requests = {}, []
    for i, r in enumerate(todo, 1):
        vid = r["video_id"]
        opus = stem(label, vid).with_suffix(".opus")
        to_opus(find_audio(label, vid), opus)
        for attempt in range(5):
            try:
                f = c.files.upload(file=str(opus), config={"mime_type": "audio/ogg"})
                break
            except Exception as e:  # upload hiccups are retried, then fatal
                if attempt == 4:
                    raise
                print(f"   upload {vid} failed ({e}); retrying")
                time.sleep(20)
        uploads[vid] = f.name
        requests.append(types.InlinedRequest(
            contents=[types.Content(role="user", parts=[
                types.Part.from_uri(file_uri=f.uri, mime_type="audio/ogg"),
                types.Part.from_text(text=PROMPT.format(artist=r["label"], title=r["title"]))])],
            metadata={"video_id": vid},
            config=config))
        print(f"   uploaded {i}/{len(todo)}  {vid}")

    job = c.batches.create(model=MODEL, src=requests,
                           config={"display_name": f"acestep-{label}"})
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps({
        "job": job.name, "model": MODEL, "thinking": THINKING,
        "submitted": time.strftime("%Y-%m-%d %H:%M:%S"),
        "order": [r["video_id"] for r in todo], "uploads": uploads, "collected": False,
    }, indent=1), encoding="utf-8")
    print(f"job {job.name}: {job.state}")


def collect(label: str, wait: bool) -> None:
    state_path = STATE_DIR / f"{label}.json"
    st = json.loads(state_path.read_text(encoding="utf-8"))
    c = client()
    while True:
        try:
            job = c.batches.get(name=st["job"])
        except Exception as e:  # a dropped poll is not a failed job
            print(f"   poll failed ({e}); trying again"); time.sleep(60); continue
        state = job.state.name if hasattr(job.state, "name") else str(job.state)
        s = job.completion_stats
        print(f"{time.strftime('%H:%M:%S')}  {state}"
              + (f"  ok {s.successful_count} failed {s.failed_count}" if s else ""), flush=True)
        if state in DONE or not wait:
            break
        time.sleep(120)
    if state not in DONE or st.get("collected"):
        return

    Tags = schema()
    all_rows = rows(label)
    resps = job.dest.inlined_responses if job.dest else []
    ok = bad = 0
    tokens = {"prompt": 0, "output": 0, "thinking": 0}
    for i, item in enumerate(resps or []):
        vid = (item.metadata or {}).get("video_id") or st["order"][i]
        try:
            if item.error:
                raise RuntimeError(item.error)
            resp = item.response
            tags = Tags.model_validate_json(resp.text).model_dump()
            u = resp.usage_metadata
            usage = {"batch": st["job"], "prompt_tokens": u.prompt_token_count,
                     "output_tokens": u.candidates_token_count,
                     "thinking_tokens": getattr(u, "thoughts_token_count", None)}
            write_outputs(stem(label, vid), all_rows[vid], tags, usage, model=st["model"])
            tokens["prompt"] += u.prompt_token_count or 0
            tokens["output"] += u.candidates_token_count or 0
            tokens["thinking"] += usage["thinking_tokens"] or 0
            ok += 1
        except Exception as e:
            bad += 1
            print(f"   {vid}: no usable answer ({str(e)[:200]})")
    print(f"\n{label}: wrote {ok}, failed {bad}; tokens {tokens}")
    if bad:
        print("   rerun 'submit' to resend only the failed songs")

    for name in st["uploads"].values():
        try:
            c.files.delete(name=name)
        except Exception:
            pass
    st["collected"] = True
    st["result"] = {"state": state, "written": ok, "failed": bad, "tokens": tokens}
    state_path.write_text(json.dumps(st, indent=1), encoding="utf-8")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) != 3 or sys.argv[1] not in ("submit", "wait", "status"):
        sys.exit(__doc__)
    cmd, label = sys.argv[1:]
    if cmd == "submit":
        submit(label)
    else:
        collect(label, wait=(cmd == "wait"))


if __name__ == "__main__":
    main()
