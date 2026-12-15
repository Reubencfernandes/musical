"""One page to hear the Ado v2 LoRA epoch by epoch: original, no LoRA, then every checkpoint side by side."""
import html, json, pathlib, re

LISTEN = pathlib.Path(r"E:\ScoreStudio_audio\_lora\listen")
OUT = LISTEN / "ado_epochs.html"


def main():
    folders = sorted((d for d in LISTEN.glob("ado_v2_e*") if d.is_dir()),
                     key=lambda d: int(re.search(r"e(\d+)$", d.name).group(1)))
    epochs = [int(re.search(r"e(\d+)$", d.name).group(1)) for d in folders]
    plan = json.load(open(folders[0] / "plan.json", encoding="utf-8"))["songs"]
    songs = {}
    for s in plan:
        base, _, variant = s["id"].partition("~")
        songs.setdefault(base, {"label": s["label"], "filename": s["filename"], "kind": s.get("kind", ""), "variants": {}})
        songs[base]["variants"][variant] = s
    head = "".join(f"<th>{'No LoRA' if e == 0 else f'Epoch {e}'}</th>" for e in epochs)
    rows = []
    for i, (base, info) in enumerate(songs.items(), 1):
        trained = "seen" in info["kind"]
        tag = "trained on" if trained else "not trained on"
        orig = f"../../acestep/{info['label']}/{info['filename']}"
        rows.append(f"<h2>{i:02d} · {html.escape(base)} <small>({tag})</small></h2>"
                    f"<p>Original: <audio controls preload=none src='{orig}'></audio></p>"
                    f"<table><tr><th>Prompt</th>{head}</tr>")
        for variant, name in [("tag", "full prompt"), ("tagshort", "short prompt (ado_vocal + genre only)")]:
            if variant not in info["variants"]:
                continue
            cells = []
            for d, e in zip(folders, epochs):
                cond = "none" if e == 0 else f"ado2_e{e}"
                f = d / f"{base}~{variant}__{cond}.mp3"
                cells.append(f"<td><audio controls preload=none src='{d.name}/{f.name}'></audio></td>" if f.exists() else "<td>–</td>")
            rows.append(f"<tr><td>{name}</td>{''.join(cells)}</tr>")
        lyr = info["variants"].get("tag", next(iter(info["variants"].values()))).get("raw_lyrics") or ""
        rows.append(f"</table><details><summary>Lyrics</summary><pre>{html.escape(lyr)}</pre></details>")
    page = f"""<!doctype html><meta charset=utf-8><title>Ado v2 by epoch</title>
<style>body{{font:14px system-ui;margin:24px;background:#111;color:#eee}}table{{border-collapse:collapse}}
td,th{{border:1px solid #333;padding:4px 6px;text-align:left}}audio{{width:200px;height:32px}}
h2{{margin-top:32px}}small{{color:#999;font-weight:normal}}pre{{white-space:pre-wrap;color:#bbb}}</style>
<h1>Ado v2 LoRA, epoch by epoch</h1>
<p>Same prompt and seed in every column. Epochs so far: {', '.join(map(str, epochs[1:]))} of 500.
The short-prompt row is the real test: only the ado_vocal tag can make it sound like Ado.</p>
{''.join(rows)}"""
    OUT.write_text(page, encoding="utf-8")
    print(f"{len(songs)} songs, epochs {epochs} -> {OUT}")


if __name__ == "__main__":
    main()
