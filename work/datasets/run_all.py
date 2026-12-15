"""Run the whole tagging chain for every artist in selected_songs.csv.

Per artist:  batch_tag submit + wait   (Gemini: lyrics, caption, style tags)
             fix_tags clean            (local: singers out of instruments, ...)
             fix_tags submit + wait    (Gemini: missing instrument descriptors)
             modal run measure_audio   (Essentia: BPM and key)

Two artists run at once so the queued batch tokens stay under the 3.8 Flash
limit (3M). Each artist's output goes to <audio root>/_gemini/batches/<label>.run.log.
A rerun skips finished steps (tagged songs are skipped, empty fix passes exit).

  set GEMINI_API_KEY=...   then   python -P run_all.py [label ...]
"""
from __future__ import annotations

import concurrent.futures as cf
import csv
import os
import pathlib
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
LOGS = pathlib.Path(r"E:\ScoreStudio_audio\_gemini\batches")
PY = [sys.executable, "-u", "-P"]
NOTHING = ("nothing to tag", "nothing to fix")

STEPS = [
    ("tag", PY + ["batch_tag.py", "submit"]),
    ("tag-wait", PY + ["batch_tag.py", "wait"]),
    ("clean", PY + ["fix_tags.py", "clean"]),
    ("fix", PY + ["fix_tags.py", "submit"]),
    ("fix-wait", PY + ["fix_tags.py", "wait"]),
    ("measure", ["modal", "run", "measure_audio.py", "--label"]),
]


def pending(label: str, step: str) -> bool:
    """True when an earlier run submitted this step's batch but never collected it."""
    import json
    state = LOGS / (f"{label}.json" if step == "tag" else f"{label}.fix.json")
    return state.exists() and not json.loads(state.read_text(encoding="utf-8")).get("collected")


def run_label(label: str) -> str:
    log = LOGS / f"{label}.run.log"
    skip_wait = set()
    with open(log, "a", encoding="utf-8") as out:
        for name, cmd in STEPS:
            if name in skip_wait:
                continue
            if name in ("tag", "fix") and pending(label, name):
                out.write(f"\n===== {name}: job already submitted, collecting it\n")
                continue
            out.write(f"\n===== {time.strftime('%H:%M:%S')} {name}\n"); out.flush()
            p = subprocess.run(cmd + [label], cwd=HERE, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                               errors="replace", env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            out.write(p.stdout); out.flush()
            if p.returncode:
                if any(n in p.stdout for n in NOTHING):
                    skip_wait.add(name + "-wait")  # nothing submitted, nothing to wait for
                    continue
                return f"{label}: FAILED at {name} (see {log.name})"
    tail = [l for l in log.read_text(encoding="utf-8").splitlines() if l.startswith(f"{label}: wrote")]
    return f"{label}: done  {tail[-1] if tail else ''}"


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    labels = sys.argv[1:] or sorted({r["label"] for r in csv.DictReader(
        open(HERE / "selected_songs.csv", encoding="utf-8-sig"))})
    print(f"{len(labels)} artists: {', '.join(labels)}", flush=True)
    with cf.ThreadPoolExecutor(2) as pool:
        for msg in pool.map(run_label, labels):
            print(time.strftime("%H:%M:%S"), msg, flush=True)


if __name__ == "__main__":
    main()
