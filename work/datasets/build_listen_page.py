"""Build a local side-by-side page for the LoRA listening test.

Reads E:\\ScoreStudio_audio\\_lora\\listen\\{base,turbo,diag}\\index.json (downloaded from the Volume),
_lora\\datasets\\holdout.json and diag\\plan.json, writes _lora\\listen\\index.html. Local only: it
plays the original songs from E:\\ScoreStudio_audio\\acestep.
"""
import html
import json
import pathlib

AUDIO = pathlib.Path(r"E:\ScoreStudio_audio")
LISTEN = AUDIO / "_lora" / "listen"
HOLDOUT = AUDIO / "_lora" / "datasets" / "holdout.json"
ORDER = (["none", "ado_final", "ado_e30", "ado_x2"] + [f"ado2_e{e}" for e in range(50, 501, 50)]
         + ["ado2_final", "all_final", "all_e8", "all_x2"] + [f"all2_e{e}" for e in range(10, 101, 10)])
LABELS = {
    "none": "No LoRA",
    "ado_final": "Ado LoRA (final, epoch 60)",
    "ado_e30": "Ado LoRA (epoch 30)",
    "ado_x2": "Ado LoRA ×2 strength",
    "all_final": "Whole-set LoRA (final, epoch 20)",
    "all_e8": "Whole-set LoRA (epoch 8)",
    "all_x2": "Whole-set LoRA ×2 strength",
    "ado2_final": "Ado v2 (final, epoch 500)",
}
GROUPS = [("ado v2 held out", "Ado v2 · held-out songs (ado_vocal tag + full caption)"),
          ("ado v2 short prompt", "Ado v2 · short prompts (ado_vocal tag + genres)"),
          ("ado v2 seen in training", "Ado v2 · songs it trained on"),
          ("all v2 held out", "Whole-set v2 · held-out songs (artist tag + full caption)"),
          ("all v2 short prompt", "Whole-set v2 · short prompts (artist tag + genres)"),
          ("all v2 seen in training", "Whole-set v2 · songs it trained on"),
          ("plain J-pop prompt", "Whole-set v2 · plain J-pop prompts (no artist tag, held-out lyrics)"),
          ("held out", "Held-out songs (never seen in training)"),
          ("seen in training", "Songs the LoRAs trained on"),
          ("short prompt", "Short genre-only prompts (held-out lyrics)")]

CSS = """
body{font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fafafa}
h1{font-size:1.5rem}section{background:#fff;border:1px solid #e3e3e3;border-radius:10px;padding:1rem 1.25rem;margin:1rem 0}
h2{font-size:1.05rem;margin:.2rem 0}.meta{color:#666;font-size:.85rem}.cap{margin:.5rem 0 .8rem}
table{width:100%;border-collapse:collapse}td{padding:.3rem .4rem;vertical-align:middle}td.l{width:250px;font-size:.9rem}
th{text-align:left;font-size:.8rem;color:#666;font-weight:600;padding:.4rem}audio{width:100%;height:34px}
details{margin:0 0 .8rem}summary{cursor:pointer;color:#0a58ca;font-size:.9rem}
pre.lyr{white-space:pre-wrap;font:14px/1.6 system-ui,sans-serif;background:#f6f6f6;border-radius:8px;padding:.75rem 1rem;max-height:420px;overflow:auto}
"""


def player(src):
    return f"<audio controls preload=none src='{html.escape(src)}'></audio>"


def song_section(s, files):
    orig = f"../../acestep/{s['label']}/{s['filename']}"
    parts = [
        "<section>",
        f"<h2>{html.escape(s['label'])} · {html.escape(s['id'])}</h2>",
        f"<div class=meta>{s['bpm']} BPM · {html.escape(s['keyscale'])} · {s['timesignature']}/4 · "
        f"{s['language']} · {s['duration']} s</div>",
        f"<div class=cap>{html.escape(s['caption'])}</div>",
        f"<details><summary>Lyrics</summary><pre class=lyr>{html.escape(s['raw_lyrics'])}</pre></details>",
        "<table><tr><th></th><th>Base</th><th>Turbo</th></tr>",
        f"<tr><td class=l><b>Original</b></td><td colspan=2>{player(orig)}</td></tr>",
    ]
    extra = sorted({c for (sid, c, _) in files if sid == s["id"] and c not in ORDER})
    for cond in ORDER + extra:
        cells = [files.get((s["id"], cond, v)) for v in ("base", "turbo")]
        if any(cells):
            row = "".join(f"<td>{player(c)}</td>" if c else "<td class=meta>—</td>" for c in cells)
            name, _, epoch = cond.partition("_e")
            label = LABELS.get(cond) or f"{ {'ado2': 'Ado v2', 'all2': 'Whole-set v2'}.get(name, name)} (epoch {epoch})"
            parts.append(f"<tr><td class=l>{label}</td>{row}</tr>")
    parts.append("</table></section>")
    return "\n".join(parts)


def main():
    songs = json.loads(HOLDOUT.read_text(encoding="utf-8"))["samples"]
    for s in songs:
        s["kind"] = "held out"
    folders = sorted(d for d in LISTEN.iterdir() if (d / "index.json").exists() or (d / "plan.json").exists())
    for folder in folders:
        plan = folder / "plan.json"
        if plan.exists():
            known = {s["id"] for s in songs}
            songs += [s for s in json.loads(plan.read_text(encoding="utf-8"))["songs"] if s["id"] not in known]

    files = {}
    for folder in folders:
        idx = folder / "index.json"
        if idx.exists():
            for r in json.loads(idx.read_text(encoding="utf-8")):
                files[(r["song"], r["cond"], r["variant"])] = f"{folder.name}/{r['file']}"

    parts = [f"<!DOCTYPE html><meta charset=utf-8><title>LoRA listening test</title><style>{CSS}</style>",
             "<h1>ACE-Step 1.5 LoRA listening test</h1>",
             "<p class=meta>Same caption, lyrics, BPM, key and seed in every row of a song. "
             "Base = 50 steps, shift 1, CFG 7. Turbo = 8 steps, shift 3.</p>"]
    for kind, title in GROUPS:
        group = [s for s in songs if s.get("kind") == kind]
        if group:
            parts.append(f"<h1 style='margin-top:2.5rem'>{title}</h1>")
            parts.extend(song_section(s, files) for s in group)
    out = LISTEN / "index.html"
    out.write_text("\n".join(parts), encoding="utf-8")
    print(f"{len(files)} clips -> {out}")


if __name__ == "__main__":
    main()
