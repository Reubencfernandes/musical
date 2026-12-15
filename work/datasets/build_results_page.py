"""results.html beside the listening pages: the voice-similarity and lyric-clarity numbers per checkpoint."""
import json, pathlib, re, sys

LISTEN = pathlib.Path(r"E:\ScoreStudio_audio\_lora\listen")


def main(report_path, lyrics_log):
    rep = json.load(open(report_path, encoding="utf-8"))
    def ep(group):
        m = re.search(r"_e(\d+):", group)
        return int(m.group(1)) if m else None
    def table(rows, title, note):
        epochs = sorted({ep(r["group"]) for r in rows})
        variants = sorted({r["variant"] for r in rows})
        h = f"<h2>{title}</h2><p class=n>{note}</p><table><tr><th>prompt</th><th>measure</th>" + "".join(
            f"<th>{'No LoRA' if e == 0 else f'ep {e}'}</th>" for e in epochs) + "</tr>"
        for v in variants:
            for key, name, fmt in (("margin", "lead over closest other singer", "{:+.3f}"), ("top1", "picked out as right singer", "{:.0%}")):
                cells = []
                for e in epochs:
                    r = next((r for r in rows if ep(r["group"]) == e and r["variant"] == v), None)
                    cells.append(f"<td>{fmt.format(r[key]) if r else '–'}</td>")
                h += f"<tr><td>{v}</td><td>{name}</td>{''.join(cells)}</tr>"
        return h + "</table>"
    ado = [r for r in rep if r["group"].startswith("ado_v2_e") and r["ado"]]
    allo = [r for r in rep if r["group"].startswith("all_v2_e") and not r["ado"]]
    alla = [r for r in rep if r["group"].startswith("all_v2_e") and r["ado"]]
    real = {r["ado"]: r for r in rep if r["group"].startswith("real")}
    lyr = re.findall(r"^(\S+(?: songs)?)\s+n=\s*(\d+)\s+lyric match\s+([\d.]+)%", open(lyrics_log, encoding="utf-8", errors="ignore").read(), re.M)
    lt = "<h2>Whole set · plain J-pop prompts · how clearly it sings the Japanese lyrics</h2><table><tr>" + "".join(
        f"<th>{'No LoRA' if g == 'jpop_e0' else g.replace('jpop_e', 'ep ')}</th>" for g, _, _ in lyr) + "</tr><tr>" + "".join(
        f"<td>{s}%</td>" for _, _, s in lyr) + "</tr></table>"
    page = f"""<!doctype html><meta charset=utf-8><title>LoRA results</title>
<style>body{{font:14px system-ui;margin:24px;background:#111;color:#eee;max-width:1100px}}table{{border-collapse:collapse;margin:8px 0 24px}}
td,th{{border:1px solid #333;padding:4px 8px;text-align:right}}td:first-child,td:nth-child(2){{text-align:left}}.n{{color:#aaa}}a{{color:#8cf}}</style>
<h1>LoRA results</h1>
<p><a href="ado_epochs.html">Ado epoch-by-epoch listening page</a> · <a href="index.html">All clips</a></p>
<p class=n>Voice test: Demucs pulls out the vocals, a voice model fingerprints them, and each clip is compared with every artist's real voice.
"Lead" above 0 means the clip sounds more like the intended singer than like any of the other 20. Real songs score:
Ado {real.get(True, {}).get('margin', 0):+.3f} ({real.get(True, {}).get('top1', 0):.0%} right), other artists {real.get(False, {}).get('margin', 0):+.3f} ({real.get(False, {}).get('top1', 0):.0%} right).
Few clips per cell (5–20), so single steps are noisy; look at the trend.</p>
{table(ado, "Ado v2 LoRA", "tag = full song description + ado_vocal; tagshort = ado_vocal + genre only")}
{table(alla, "Whole set v2 · Ado songs (ado_style tag)", "atag = artist tag + full description; ashort = artist tag + genre")}
{table(allo, "Whole set v2 · the other 20 artists", "atag = artist tag + full description; ashort = artist tag + genre")}
{lt}<p class=n>Real songs score {next((s for g, _, s in lyr if g == 'real songs'), '?')}% on the lyric check (the ceiling: Whisper misses some sung Japanese).</p>"""
    (LISTEN / "results.html").write_text(page, encoding="utf-8")
    print("->", LISTEN / "results.html")


if __name__ == "__main__":
    main(*sys.argv[1:3])
