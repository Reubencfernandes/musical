"""studio.html: one page to listen to and judge the v2 LoRAs.

Tabs: Ado · Whole set · J-pop · Results. Each song is a card with one player; the buttons
(Original / No LoRA / epoch 50 / ...) switch the clip at the same moment, so epochs can be A/B'd instantly.
Run after each new checkpoint:  python -I build_studio.py [report.json] [lyrics.log]
"""
import json, pathlib, re, sys

LISTEN = pathlib.Path(r"E:\ScoreStudio_audio\_lora\listen")
SECTIONS = [
    ("ado", "Ado LoRA", "ado_v2_e", {"tag": "Full prompt", "tagshort": "Short prompt · ado_vocal + genre"}),
    ("all", "Whole set", "all_v2_e", {"atag": "Artist tag + full prompt", "ashort": "Artist tag + genre"}),
    ("jpop", "J-pop", "jpop_e", {"jpop": "Plain J-pop prompt · no artist tag"}),
    ("ja100", "Japanese", "ja100_e", {"jacap": "Ado-style description (like the training captions)", "ja": "Tag-list prompt"}),
    ("en100", "English", "en100_e", {"en": "Full prompt"}),
]


def section(prefix, variants):
    folders = sorted((d for d in LISTEN.glob(prefix + "*") if d.is_dir() and re.search(r"_e\d+$", d.name)),
                     key=lambda d: int(d.name.rsplit("_e", 1)[1]))
    songs, epochs = {}, []
    for d in folders:
        epoch = int(d.name.rsplit("_e", 1)[1])
        if not (d / "plan.json").exists():
            continue
        planj = json.load(open(d / "plan.json", encoding="utf-8"))
        plan = {s["id"]: s for s in planj["songs"]}
        st = {"model": "acestep-v15-base", "steps": 50, "cfg": 7.0, "shift": 1.0, **planj.get("settings", {})}
        idx = {r["file"]: r for r in json.load(open(d / "index.json", encoding="utf-8"))} if (d / "index.json").exists() else {}
        found = False
        for f in sorted(d.glob("*.mp3")):
            sid, _, _ = f.stem.rpartition("__")
            base, _, variant = sid.partition("~")
            if sid not in plan or variant not in variants:
                continue
            s = plan[sid]
            song = songs.setdefault(base, {"id": base, "artist": s["label"], "kind": s.get("kind", ""), "lang": s.get("language"),
                                           "dur": s.get("duration"), "ts": s.get("timesignature"),
                                           "original": f"../../acestep/{s['label']}/{s['filename']}" if s.get("filename") else "",
                                           "lyrics": s.get("raw_lyrics") or "", "bpm": s.get("bpm"),
                                           "key": s.get("keyscale"), "variants": {}})
            if "seen" in s.get("kind", ""):
                song["kind"] = s["kind"]
            v = song["variants"].setdefault(variant, {"name": variants[variant], "caption": s["caption"], "clips": {}})
            v["clips"][str(epoch)] = f"{d.name}/{f.name}"
            r = idx.get(f.name, {})
            v.setdefault("info", {})[str(epoch)] = {
                "model": r.get("model", st["model"]), "steps": r.get("steps", st["steps"]), "cfg": r.get("cfg", st["cfg"]),
                "shift": r.get("shift", st["shift"]), "seed": r.get("seed", s.get("seed")),
                "lora": f"{'Whole-set' if prefix in ('all_v2_e', 'jpop_e') else 'Ado'} LoRA, epoch {epoch}, strength 1.0" if epoch else "none",
                "caption": r.get("caption", s["caption"])}
            found = True
        if found:
            epochs.append(epoch)
    for song in songs.values():
        song["trained"] = "seen" in song["kind"]
        song["variants"] = [dict(key=k, **song["variants"][k]) for k in variants if k in song["variants"]]
    order = sorted(songs.values(), key=lambda s: (s["trained"], s["artist"] != "ado", s["artist"], s["id"]))
    return {"epochs": epochs, "songs": order}


def results(report_path, lyrics_path):
    out = {}
    if report_path and pathlib.Path(report_path).exists():
        rep = json.load(open(report_path, encoding="utf-8"))
        def series(pred):
            pts = []
            for r in rep:
                m = re.search(r"_e(\d+):", r["group"])
                if m and pred(r) and (LISTEN / r["group"].split(":")[0]).is_dir():
                    pts.append({"x": int(m.group(1)), "y": r["margin"], "top1": r["top1"], "n": r["n"]})
            return sorted(pts, key=lambda p: p["x"])
        real = {r["ado"]: r for r in rep if r["group"].startswith("real")}
        out["ado"] = {"series": [
            {"name": "Full prompt", "pts": series(lambda r: r["group"].startswith("ado_v2") and r["variant"] == "tag")},
            {"name": "Short prompt", "pts": series(lambda r: r["group"].startswith("ado_v2") and r["variant"] == "tagshort")}],
            "ref": {"name": "Real Ado songs", "y": real.get(True, {}).get("margin")}}
        out["all"] = {"series": [
            {"name": "Ado songs", "pts": series(lambda r: r["group"].startswith("all_v2") and r["ado"] and r["variant"] == "atag")},
            {"name": "Other 20 artists", "pts": series(lambda r: r["group"].startswith("all_v2") and not r["ado"] and r["variant"] == "atag")}],
            "ref": {"name": "Real songs, other artists", "y": real.get(False, {}).get("margin")}}
    if lyrics_path and pathlib.Path(lyrics_path).exists():
        rows = re.findall(r"^(\S+(?: songs)?)\s+n=\s*(\d+)\s+lyric match\s+([\d.]+)%",
                          open(lyrics_path, encoding="utf-8", errors="ignore").read(), re.M)
        pts = sorted(({"x": int(g.split("_e")[1]), "y": float(s)} for g, _, s in rows if g.startswith("jpop_e")),
                     key=lambda p: p["x"])
        ref = next((float(s) for g, _, s in rows if g == "real songs"), None)
        out["lyrics"] = {"series": [{"name": "Plain J-pop prompts", "pts": pts}], "ref": {"name": "Real songs", "y": ref}}
    return out


def main():
    data = {key: {"title": title, **section(prefix, variants)} for key, title, prefix, variants in SECTIONS}
    data["results"] = results(*(sys.argv[1:3] + [None, None])[:2])
    html = TEMPLATE.replace("__DATA__", json.dumps(data, ensure_ascii=False).replace("</", "<\\/"))
    (LISTEN / "studio.html").write_text(html, encoding="utf-8")
    print(", ".join(f"{k}: {len(v['songs'])} songs, epochs {v['epochs']}" for k, v in data.items() if k != "results"),
          "->", LISTEN / "studio.html")


TEMPLATE = r"""<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>LoRA studio</title>
<style>
:root{color-scheme:dark;--bg:#111214;--card:#1a1b1e;--card2:#212226;--line:#2c2d32;--text:#efefef;--muted:#9c9c9c;--faint:#6b6c72;
--accent:#338ced;--s1:#338ced;--s2:#e76624;--ok:#0aac23;--radius:12px}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
header{position:sticky;top:0;z-index:5;background:rgba(17,18,20,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.bar{max-width:1180px;margin:0 auto;padding:12px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
h1{font-size:16px;margin:0;font-weight:650;letter-spacing:.2px}h1 span{color:var(--muted);font-weight:400}
nav{display:flex;gap:4px;background:var(--card);padding:4px;border-radius:10px}
nav button{all:unset;cursor:pointer;padding:6px 14px;border-radius:7px;color:var(--muted);font-weight:550}
nav button.on{background:var(--card2);color:var(--text);box-shadow:0 0 0 1px var(--line)}
.tools{margin-left:auto;display:flex;gap:8px;align-items:center}
select,input[type=search]{background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:inherit}
main{max-width:1180px;margin:0 auto;padding:20px}
.intro{color:var(--muted);margin:0 0 16px;max-width:820px}
.grid{display:grid;gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:14px 16px}
.card.playing{border-color:#3a5f8f;box-shadow:0 0 0 1px #3a5f8f}
.top{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.num{color:var(--faint);font-variant-numeric:tabular-nums}.title{font-weight:650}
.badge{font-size:12px;padding:1px 8px;border-radius:99px;border:1px solid var(--line);color:var(--muted)}
.badge.held{color:#9fd3ff;border-color:#24496f}.badge.seen{color:#f3c38f;border-color:#6b4520}
.meta{color:var(--faint);font-size:12px;margin-left:auto}
.row{margin-top:12px}.vname{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;margin-bottom:6px;display:flex;gap:8px}
.cap{color:var(--faint);text-transform:none;letter-spacing:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:720px;cursor:pointer}
.cap.open{white-space:normal}
.seg{display:flex;flex-wrap:wrap;gap:4px}
.seg button{all:unset;cursor:pointer;min-width:44px;text-align:center;padding:6px 10px;border-radius:7px;background:var(--card2);
 color:var(--text);font-variant-numeric:tabular-nums;font-size:13px;border:1px solid transparent}
.seg button:hover{border-color:var(--line)}.seg button.orig{color:#f3c38f}.seg button.none{color:var(--muted)}
.seg button.on{background:var(--accent);color:#fff}.seg button:disabled{opacity:.25;cursor:default}
.player{display:flex;gap:10px;align-items:center;margin-top:12px}
.play{all:unset;cursor:pointer;width:34px;height:34px;border-radius:50%;background:var(--text);color:#111;display:grid;place-items:center;flex:none}
.play svg{width:14px;height:14px}
.scrub{flex:1;accent-color:var(--accent)}
.dl{all:unset;cursor:pointer;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;color:var(--muted);border:1px solid var(--line);flex:none}
.dl:hover{color:var(--text);border-color:var(--muted)}.dl.off{opacity:.3;pointer-events:none}.dl svg{width:15px;height:15px}.time{color:var(--muted);font-variant-numeric:tabular-nums;font-size:12px;min-width:92px;text-align:right}
.now{font-size:12px;color:var(--muted);min-width:110px}
.ab{all:unset;cursor:pointer;padding:0 12px;height:34px;border-radius:17px;border:1px solid var(--line);color:var(--text);font-weight:650;font-size:12.5px;flex:none}
.ab:hover{border-color:var(--muted)}.ab.lora{background:#3a2a12;border-color:#a8692a;color:#f3c38f}
.info{margin-top:10px;background:var(--card2);border-radius:9px;padding:10px 12px;font-size:12.5px}
.info .p{color:var(--text);white-space:pre-wrap}.info .k{color:var(--faint);text-transform:uppercase;letter-spacing:.5px;font-size:11px;margin-bottom:3px;display:flex;gap:8px;align-items:center}
.info .chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.info .chips span{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:2px 7px;color:var(--muted)}
.info .chips b{color:var(--text);font-weight:600}.copy{all:unset;cursor:pointer;color:var(--accent);text-transform:none;letter-spacing:0;font-size:12px}
.info.lora{box-shadow:inset 3px 0 0 #a8692a}
details{margin-top:10px}summary{cursor:pointer;color:var(--muted);font-size:12px}pre{white-space:pre-wrap;color:#bdbdbd;font:13px/1.5 inherit;margin:8px 0 0}
.hint{color:var(--faint);font-size:12px;margin-top:20px}kbd{border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:0 5px;font-size:11px}
/* results */
.charts{display:grid;grid-template-columns:1fr;gap:14px;max-width:980px}
.chart h3{margin:0 0 2px;font-size:15px}.chart p{margin:0 0 10px;color:var(--muted);font-size:12.5px}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-bottom:6px}
.legend i{display:inline-block;width:14px;height:2px;vertical-align:middle;margin-right:6px;border-radius:2px}
.legend i.dash{background:repeating-linear-gradient(90deg,var(--muted) 0 4px,transparent 4px 7px)}
svg.c{width:100%;height:auto;display:block;overflow:visible}svg.c text{fill:var(--muted);font-size:12.5px}
.tip{position:fixed;pointer-events:none;background:#000c;border:1px solid var(--line);border-radius:8px;padding:6px 9px;font-size:12px;display:none;z-index:9}
table.t{border-collapse:collapse;margin-top:10px;font-size:12.5px;width:100%}table.t td,table.t th{border-top:1px solid var(--line);padding:4px 6px;text-align:right;font-variant-numeric:tabular-nums}
table.t td:first-child,table.t th:first-child{text-align:left;color:var(--muted)}
</style>
<header><div class=bar><h1>LoRA studio <span>· ACE-Step 1.5 · private</span></h1><nav id=tabs></nav>
<div class=tools><input type=search id=q placeholder="Filter songs or artists"></div></div></header>
<main id=main></main><div class=tip id=tip></div>
<script>
const D = __DATA__;
const TABS = Object.keys(D).filter(k => k !== "results" && D[k].songs.length).map(k => [k, D[k].title]).concat([["results","Results"]]);
const INTRO = {
 ado: "Each card is one song. Pick Original, No LoRA or an epoch: the player keeps your place, so you hear the same moment from each checkpoint. The short-prompt row is the real test: only the ado_vocal tag can make it sound like Ado. Training was stopped after epoch 300 (later checkpoints were lost to a resume bug and deleted).",
 all: "Whole-set LoRA (21 artists). Each song is prompted with its artist's tag. Switch epochs to hear the style move towards the artist.",
 jpop: "Plain J-pop prompts with no artist tag, on lyrics the LoRA never trained on: does the LoRA make ordinary J-pop sound better?",
 ja100: "Original Japanese lyrics written for this test, full prompt with the ado_vocal tag, 100 steps, 3 takes (seeds) per song. Press A/B (or the B key) to flip between No LoRA and the epoch-250 LoRA at the same moment.",
 en100: "Original English lyrics written for this test, full prompt with the ado_vocal tag, 100 steps, 3 takes (seeds) per song. Press A/B (or the B key) to flip between No LoRA and the epoch-250 LoRA at the same moment. Prompt and every setting are shown under each player.",
 english: "Original English lyrics written for this test, sung with the ado_vocal tag. There is no original recording, so compare No LoRA with the epoch-250 LoRA.",
 results: "Voice test: vocals are separated and fingerprinted, then compared with every artist's real voice. 'Lead' above 0 means the clip sounds more like the intended singer than any of the other 20. Few clips per point, so read the trend, not single steps."};
let tab = location.hash.slice(1) || "ado", current = null;
const $ = (s, el=document) => el.querySelector(s);
const fmt = t => isFinite(t) ? `${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,"0")}` : "0:00";
const PLAY = '<svg viewBox="0 0 14 14"><path d="M3 1.5v11l9-5.5z" fill="currentColor"/></svg>';
const PAUSE = '<svg viewBox="0 0 14 14"><path d="M3 1.5h3v11H3zM8 1.5h3v11H8z" fill="currentColor"/></svg>';
const DL = '<a class="dl off" title="Download this version" aria-label="Download this version"><svg viewBox="0 0 16 16"><path d="M8 1.5v9m0 0L4.5 7M8 10.5 11.5 7M2.5 13.5h11" fill=none stroke=currentColor stroke-width=1.6 stroke-linecap=round stroke-linejoin=round /></svg></a>';
const slug = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));

function renderTabs(){ $("#tabs").innerHTML = TABS.map(([k,n]) => `<button data-k=${k} class="${k===tab?"on":""}">${n}</button>`).join("");
  $("#q").style.display = tab === "results" ? "none" : ""; }
$("#tabs").onclick = e => { const k = e.target.dataset.k; if (k) { tab = k; location.hash = k; stopAll(); render(); } };
$("#q").oninput = () => filter();

function render(){ renderTabs(); const m = $("#main");
  if (tab === "results") { m.innerHTML = `<p class=intro>${INTRO.results}</p>` + resultsHTML(); bindCharts(); return; }
  const S = D[tab]; const eps = S.epochs;
  m.innerHTML = `<p class=intro>${INTRO[tab]}</p><div class=grid>` + S.songs.map((s,i) => card(s,i,eps)).join("") + `</div>
   <p class=hint><kbd>Space</kbd> play/pause · <kbd>←</kbd> <kbd>→</kbd> previous/next epoch · <kbd>B</kbd> A/B No LoRA vs LoRA · epochs so far: ${eps.filter(e=>e).join(", ")}</p>`;
  m.querySelectorAll(".card").forEach(bindCard); filter(); }

function card(s, i, eps){
  const badge = !s.original ? `<span class="badge held">new ${s.lang === "ja" ? "Japanese" : "English"} song</span>` : s.trained ? '<span class="badge seen">trained on</span>' : '<span class="badge held">never trained on</span>';
  const meta = [s.bpm && `${s.bpm} BPM`, s.key].filter(Boolean).join(" · ");
  const rows = s.variants.map((v, r) => `<div class=row data-r=${r}><div class=vname>${esc(v.name)}<span class=cap title="Click to show the whole prompt">${esc(v.caption)}</span></div>
     <div class=seg>${s.original ? `<button class=orig data-src="${esc(s.original)}" data-l="Original">Original</button>` : ""}${eps.map(e =>
       `<button class="${e?"":"none"}" data-src="${esc(v.clips[e]||"")}" data-l="${e?"Epoch "+e:"No LoRA"}" ${v.clips[e]?"":"disabled"}>${e?e:"No LoRA"}</button>`).join("")}</div></div>`).join("");
  return `<section class=card data-id="${esc(s.id)}" data-song="${esc(slug(s.artist + "_" + s.id))}" data-text="${esc((s.id+" "+s.artist+" "+s.variants.map(v=>v.caption).join(" ")).toLowerCase())}">
   <div class=top><span class=num>${String(i+1).padStart(2,"0")}</span><span class=title>${esc(s.artist)}</span><span class=num>${esc(s.id)}</span>${badge}<span class=meta>${esc(meta)}</span></div>
   ${rows}<div class=player><button class=play aria-label="Play">${PLAY}</button><span class=now>pick a version</span>
   <input class=scrub type=range min=0 max=1000 value=0><span class=time>0:00 / 0:00</span>${eps.length > 1 ? `<button class=ab title="Flip between No LoRA and the LoRA (B key)">A/B</button>` : ""}${DL}</div>
   <div class=info><div class=k>Prompt <button class=copy>Copy</button></div><div class=p>${esc(s.variants[0].caption)}</div><div class=chips><span>pick a version to see its settings</span></div></div>
   <audio preload=none></audio><details><summary>Lyrics</summary><pre>${esc(s.lyrics)}</pre></details></section>`; }

function bindCard(c){
  const a = $("audio", c), btn = $(".play", c), scrub = $(".scrub", c), time = $(".time", c), now = $(".now", c);
  const pick = (b, keepTime=true) => {
    const t = keepTime && !b.classList.contains("orig") && a.dataset.kind !== "orig" ? a.currentTime : 0;
    const playing = !a.paused || !a.src;
    c.querySelectorAll(".seg button").forEach(x => x.classList.toggle("on", x === b));
    a.dataset.kind = b.classList.contains("orig") ? "orig" : "gen"; a.src = b.dataset.src;
    a.addEventListener("loadedmetadata", () => { if (t && t < a.duration) a.currentTime = t; if (playing) a.play(); }, {once:true});
    a.load(); const vn = $(".vname", b.closest(".row")).firstChild.textContent; now.textContent = b.dataset.l + " · " + vn; current = c;
    const dl = $(".dl", c), src = b.dataset.src, ext = src.split(".").pop();
    dl.href = src; dl.classList.remove("off"); showInfo(c, b);
    dl.download = [c.dataset.song, b.classList.contains("orig") ? "original" : slug(vn.split("·")[0]) + "_" + slug(b.dataset.l)].join("_") + "." + ext; };
  c.querySelectorAll(".seg button").forEach(b => b.onclick = () => pick(b));
  $(".cap", c) && c.querySelectorAll(".cap").forEach(x => x.onclick = () => x.classList.toggle("open"));
  btn.onclick = () => { current = c; if (!a.src) { const first = c.querySelector(".seg button:not(.orig):not(:disabled)"); pick(first, false); return; }
    a.paused ? a.play() : a.pause(); };
  a.onplay = () => { document.querySelectorAll("audio").forEach(x => x !== a && x.pause()); btn.innerHTML = PAUSE; c.classList.add("playing"); };
  a.onpause = () => { btn.innerHTML = PLAY; c.classList.remove("playing"); };
  a.ontimeupdate = () => { if (a.duration) scrub.value = 1000 * a.currentTime / a.duration; time.textContent = `${fmt(a.currentTime)} / ${fmt(a.duration)}`; };
  scrub.oninput = () => { if (a.duration) a.currentTime = scrub.value / 1000 * a.duration; };
  const ab = $(".ab", c); if (ab) ab.onclick = e => { e.stopPropagation(); current = c; if (!a.src) { const n = c.querySelector(".seg button.none"); pick(n, false); return; } abFlip(c); };
  $(".copy", c).onclick = e => { e.stopPropagation(); navigator.clipboard.writeText($(".p", c).textContent); e.target.textContent = "Copied"; setTimeout(() => e.target.textContent = "Copy", 1200); };
  c.onclick = () => current = c; }

function showInfo(c, b){
  const S = D[tab], song = S.songs.find(x => x.id === c.dataset.id), r = +b.closest(".row").dataset.r, v = song.variants[r];
  const box = $(".info", c), ab = $(".ab", c);
  if (b.classList.contains("orig")) { $(".p", box).textContent = "Real recording (no prompt)"; $(".chips", box).innerHTML = "<span>original song</span>"; box.classList.remove("lora"); if (ab) ab.className = "ab"; return; }
  const ep = b.dataset.l === "No LoRA" ? "0" : b.dataset.l.replace("Epoch ", ""), i = (v.info || {})[ep] || {};
  $(".p", box).textContent = i.caption || v.caption;
  const chip = (k, val) => val == null || val === "" ? "" : `<span>${k} <b>${esc(val)}</b></span>`;
  $(".chips", box).innerHTML = [chip("LoRA", i.lora), chip("model", (i.model||"").replace("acestep-v15-", "ACE-Step 1.5 ")), chip("steps", i.steps), chip("CFG", i.cfg), chip("shift", i.shift), chip("seed", i.seed),
     chip("BPM", song.bpm), chip("key", song.key), chip("time", song.ts && song.ts + "/4"), chip("language", song.lang), chip("length", song.dur && song.dur + " s"), chip("LM thinking", "off")].join("");
  box.classList.toggle("lora", ep !== "0"); if (ab) ab.className = "ab" + (ep !== "0" ? " lora" : ""); }

function abFlip(c){ const on = $(".seg button.on", c); const row = on ? on.closest(".seg") : $(".seg", c);
  const none = row.querySelector("button.none:not(:disabled)"), loras = [...row.querySelectorAll("button:not(.orig):not(.none):not(:disabled)")];
  const target = on && on !== none ? none : (loras.find(x => x.dataset.l === "Epoch 250") || loras[loras.length-1]); if (target) target.click(); }

function stopAll(){ document.querySelectorAll("audio").forEach(a => a.pause()); }
function filter(){ const q = $("#q").value.trim().toLowerCase();
  document.querySelectorAll(".card").forEach(c => c.style.display = !q || c.dataset.text.includes(q) ? "" : "none"); }

document.addEventListener("keydown", e => {
  if (!current || e.target.tagName === "INPUT") return; const a = $("audio", current);
  if (e.code === "Space") { e.preventDefault(); $(".play", current).click(); }
  if (e.key === "b" || e.key === "B") { const ab = $(".ab", current); if (ab) ab.click(); }
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault();
    const on = $(".seg button.on", current); const row = on ? on.closest(".seg") : $(".seg", current);
    const bs = [...row.querySelectorAll("button:not(:disabled)")]; let i = bs.indexOf(on) + (e.key === "ArrowRight" ? 1 : -1);
    if (!on) i = 1; i = Math.max(0, Math.min(bs.length-1, i)); bs[i].click(); } });

/* ---------- results ---------- */
const COLORS = ["var(--s1)","var(--s2)"];
function chart(id, title, note, R, yfmt, ylabel){
  if (!R) return `<div class="card chart"><h3>${title}</h3><p>No data yet.</p></div>`;
  const xs = R.series.flatMap(s => s.pts.map(p => p.x)), ys = R.series.flatMap(s => s.pts.map(p => p.y)).concat(R.ref.y ?? []);
  const W=900,H=300,L=60,Rr=150,T=14,B=32, x0=Math.min(...xs), x1=Math.max(...xs);
  let y0=Math.min(...ys), y1=Math.max(...ys); const pad=(y1-y0)*.12||1; y0-=pad; y1+=pad;
  const X = x => L + (x-x0)/(x1-x0||1)*(W-L-Rr), Y = y => T + (y1-y)/(y1-y0)*(H-T-B);
  const ticks = 4, grid = [...Array(ticks+1)].map((_,i) => y0 + (y1-y0)*i/ticks);
  let g = grid.map(v => `<line x1=${L} x2=${W-Rr} y1=${Y(v)} y2=${Y(v)} stroke="#2c2d32"/><text x=${L-6} y=${Y(v)+4} text-anchor=end>${yfmt(v)}</text>`).join("");
  const xt = [...new Set(xs)].sort((a,b)=>a-b);
  g += xt.map(x => `<text x=${X(x)} y=${H-10} text-anchor=middle>${x===0?"none":x}</text>`).join("");
  if (y0 < 0 && y1 > 0 && ylabel==="lead") g += `<line x1=${L} x2=${W-Rr} y1=${Y(0)} y2=${Y(0)} stroke="#555"/>`;
  if (R.ref.y != null) g += `<line x1=${L} x2=${W-Rr} y1=${Y(R.ref.y)} y2=${Y(R.ref.y)} stroke="#9c9c9c" stroke-dasharray="4 3"/><text x=${W-Rr+6} y=${Y(R.ref.y)+4}>${esc(R.ref.name.replace(/,.*/,""))}</text>`;
  const ends = [];
  R.series.forEach((s,i) => { if (!s.pts.length) return; const d = s.pts.map((p,j) => `${j?"L":"M"}${X(p.x)},${Y(p.y)}`).join("");
    g += `<path d="${d}" fill=none stroke="${COLORS[i]}" stroke-width=2 stroke-linejoin=round />` +
      s.pts.map(p => `<circle cx=${X(p.x)} cy=${Y(p.y)} r=4 fill="${COLORS[i]}" stroke="var(--card)" stroke-width=2 />`).join("");
    const last = s.pts[s.pts.length-1]; ends.push({x: X(last.x)+10, y: Y(last.y)+4, name: s.name}); });
  ends.sort((a,b) => a.y - b.y); for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k-1].y < 16) ends[k].y = ends[k-1].y + 16;
  g += ends.map(e => `<text x=${e.x} y=${e.y} style="fill:var(--text)">${esc(e.name)}</text>`).join("");
  g += `<line class=xh x1=0 x2=0 y1=${T} y2=${H-B} stroke="#777" stroke-dasharray="2 3" style="display:none"/><rect class=hit x=${L} y=${T} width=${W-L-Rr} height=${H-T-B} fill=transparent />`;
  const legend = R.series.map((s,i) => `<span><i style="background:${COLORS[i]}"></i>${esc(s.name)}</span>`).join("") + (R.ref.y!=null?`<span><i class=dash></i>${esc(R.ref.name)}</span>`:"");
  const table = `<details><summary>Table</summary><table class=t><tr><th>epoch</th>${xt.map(x=>`<th>${x||"none"}</th>`).join("")}</tr>${R.series.map(s =>
     `<tr><td>${esc(s.name)}</td>${xt.map(x => { const p = s.pts.find(p=>p.x===x); return `<td>${p?yfmt(p.y)+(p.top1!=null?` · ${Math.round(p.top1*100)}%`:""):"–"}</td>`; }).join("")}</tr>`).join("")}</table></details>`;
  return `<div class="card chart" data-id=${id}><h3>${title}</h3><p>${note}</p><div class=legend>${legend}</div>
    <svg class=c viewBox="0 0 ${W} ${H}" data-x0=${x0} data-x1=${x1} data-l=${L} data-w=${W-L-Rr}>${g}</svg>${table}</div>`; }

function resultsHTML(){ const R = D.results || {};
  const lead = v => (v>=0?"+":"") + v.toFixed(3), pct = v => v.toFixed(0) + "%";
  return `<div class=charts>${chart("ado","Ado LoRA · how much the voice sounds like Ado","Lead over the closest other singer, per checkpoint. Higher is better; above 0 = sounds most like Ado.",R.ado,lead,"lead")}
   ${chart("all","Whole set · sounds like the right artist?","Lead over the closest other singer, clips prompted with their artist tag.",R.all,lead,"lead")}
   ${chart("lyrics","J-pop · how clearly it sings the lyrics","Share of Whisper's transcript that matches the real lyrics (plain J-pop prompts).",R.lyrics,pct,"pct")}</div>`; }

function bindCharts(){ const tip = $("#tip");
  document.querySelectorAll(".chart").forEach(ch => { const id = ch.dataset.id, R = D.results[id], svg = $("svg", ch); if (!svg) return;
    const hit = $(".hit", svg), xh = $(".xh", svg); const xs = [...new Set(R.series.flatMap(s=>s.pts.map(p=>p.x)))].sort((a,b)=>a-b);
    const x0=+svg.dataset.x0, x1=+svg.dataset.x1, L=+svg.dataset.l, W=+svg.dataset.w;
    hit.onmousemove = e => { const r = svg.getBoundingClientRect(), vx = (e.clientX - r.left) / r.width * svg.viewBox.baseVal.width;
      const xv = x0 + (vx - L) / W * (x1 - x0); const x = xs.reduce((a,b) => Math.abs(b-xv) < Math.abs(a-xv) ? b : a);
      const px = L + (x-x0)/(x1-x0||1)*W; xh.setAttribute("x1",px); xh.setAttribute("x2",px); xh.style.display="";
      const fmtv = id==="lyrics" ? v=>v.toFixed(1)+"%" : v=>(v>=0?"+":"")+v.toFixed(3);
      tip.innerHTML = `<b>${x?"Epoch "+x:"No LoRA"}</b><br>` + R.series.map((s,i) => { const p = s.pts.find(p=>p.x===x); return p ?
        `<span style="color:${["#338ced","#e76624"][i]}">●</span> ${esc(s.name)}: ${fmtv(p.y)}${p.top1!=null?` · right singer ${Math.round(p.top1*100)}% (n=${p.n})`:""}` : ""; }).filter(Boolean).join("<br>");
      tip.style.display="block"; tip.style.left = e.clientX + 14 + "px"; tip.style.top = e.clientY + 14 + "px"; };
    hit.onmouseleave = () => { tip.style.display="none"; xh.style.display="none"; }; }); }

window.onhashchange = () => { const k = location.hash.slice(1); if (k && k !== tab) { tab = k; render(); } };
render();
</script></html>
"""

if __name__ == "__main__":
    main()
