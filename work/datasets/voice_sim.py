"""Does the LoRA's singing sound like the right singer?

Vocals are pulled out with Demucs (htdemucs), then each clip gets a voice embedding (WavLM speaker x-vector,
microsoft/wavlm-base-plus-sv) averaged over its loud 4 s windows. Each artist gets a centroid from real songs
that no test uses. A clip is scored by cosine similarity to its own artist's centroid and by whether that is
the nearest of the 21. Real held-back songs give the ceiling, no-LoRA clips the floor.

    modal run voice_sim.py            # embeds anything new under /vol/listen, prints the table
"""
import json, pathlib, random, subprocess, hashlib
import modal

app = modal.App("acestep15-voicesim")
vol = modal.Volume.from_name("acestep-lora")
image = (modal.Image.debian_slim(python_version="3.11").apt_install("ffmpeg")
         .pip_install("torch==2.5.1", "torchaudio==2.5.1", "demucs==4.0.1", "transformers==4.46.3", "numpy<2", "soundfile", "accelerate==1.1.1")
         .env({"TORCH_HOME": "/vol/voicesim/torch", "HF_HOME": "/vol/voicesim/hf"}))

CACHE = "/vol/voicesim/emb"
REF_PER_ARTIST, REF_ADO, REAL_TEST = 6, 20, 2
START, LENGTH = 30, 60  # seconds of each file that are analysed


def _decode(path, sr=44100):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-v", "quiet", "-ss", str(START), "-t", str(LENGTH), "-i", path,
                          "-ac", "2", "-ar", str(sr), "-f", "f32le", "-"], capture_output=True).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, 2).T.copy()


class Embedder:
    def __init__(self):
        import torch
        from demucs.pretrained import get_model
        from transformers import AutoFeatureExtractor, WavLMForXVector
        self.torch = torch
        self.sep = get_model("htdemucs").cuda().eval()
        self.fe = AutoFeatureExtractor.from_pretrained("microsoft/wavlm-base-plus-sv")
        self.sv = WavLMForXVector.from_pretrained("microsoft/wavlm-base-plus-sv").cuda().eval()

    def __call__(self, path):
        import numpy as np
        torch = self.torch
        from demucs.apply import apply_model
        import torchaudio.functional as AF
        wav = _decode(path)
        if wav.shape[1] < 44100 * 8:
            return None
        x = torch.from_numpy(wav)
        ref = x.mean(0)
        x = (x - ref.mean()) / (ref.std() + 1e-8)
        with torch.no_grad():
            src = apply_model(self.sep, x[None].cuda(), split=True, overlap=0.1, progress=False)[0]
        voc = src[self.sep.sources.index("vocals")] * (ref.std() + 1e-8) + ref.mean()
        voc = AF.resample(voc.mean(0).cpu(), 44100, 16000).numpy()
        win, hop = 16000 * 4, 16000 * 2
        segs = [voc[i:i + win] for i in range(0, len(voc) - win + 1, hop)]
        rms = np.array([np.sqrt((s ** 2).mean()) for s in segs])
        keep = [s for s, r in zip(segs, rms) if r > max(0.3 * rms.max(), 0.01)]
        if len(keep) < 2:
            return None
        inp = self.fe(keep, sampling_rate=16000, return_tensors="pt", padding=True)
        with torch.no_grad():
            e = self.sv(**{k: v.cuda() for k, v in inp.items()}).embeddings
        e = torch.nn.functional.normalize(e, dim=-1).mean(0)
        return torch.nn.functional.normalize(e, dim=0).cpu().numpy()


def _key(path):
    # Content hash, not size: a re-rendered CBR mp3 of the same length has the same size as the old one.
    h = hashlib.sha1(f"{START}:{LENGTH}:".encode())
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def _work():
    """Every file to embed: reference songs, held-back real songs and generated clips (base model only)."""
    listen = pathlib.Path("/vol/listen")
    used, clips = set(), []
    for d in sorted(listen.iterdir()):
        if not d.is_dir() or d.name in ("turbo", "loras") or not (d / "plan.json").exists():
            continue
        plan = {s["id"]: s for s in json.load(open(d / "plan.json", encoding="utf-8"))["songs"]}
        for s in plan.values():
            used.add(s["filename"].rsplit(".", 1)[0])
        for f in sorted(d.glob("*.mp3")):
            sid, _, cond = f.stem.rpartition("__")
            if sid in plan:
                variant = sid.partition("~")[2] or "caption"
                clips.append({"path": str(f), "label": plan[sid]["label"], "song": sid.partition("~")[0],
                              "group": f"{d.name}:{cond}", "variant": variant})
    rng = random.Random(11)
    refs, reals = [], []
    for a in sorted(p for p in pathlib.Path("/vol/songs").iterdir() if p.is_dir()):
        pool = sorted(f for f in a.glob("*.opus") if f.stem not in used)
        rng.shuffle(pool)
        n = REF_ADO if a.name == "ado" else REF_PER_ARTIST
        refs += [{"path": str(f), "label": a.name} for f in pool[:n]]
        reals += [{"path": str(f), "label": a.name, "song": f.stem, "group": "real songs (held back)", "variant": "real"}
                  for f in pool[n:n + REAL_TEST]]
    return refs, reals, clips


@app.function(image=image, gpu="A10G", volumes={"/vol": vol}, timeout=3 * 3600)
def embed_all():
    import numpy as np
    vol.reload()
    refs, reals, clips = _work()
    pathlib.Path(CACHE).mkdir(parents=True, exist_ok=True)
    todo = [r for r in refs + reals + clips if not pathlib.Path(f"{CACHE}/{_key(r['path'])}.npy").exists()]
    print(f"[voicesim] {len(refs)} reference songs, {len(reals)} held-back songs, {len(clips)} clips; {len(todo)} new")
    if todo:
        emb = Embedder()
        for i, r in enumerate(todo, 1):
            e = emb(r["path"])
            np.save(f"{CACHE}/{_key(r['path'])}.npy", e if e is not None else np.zeros(0, np.float32))
            if i % 25 == 0:
                print(f"[voicesim] {i}/{len(todo)}"); vol.commit()
        vol.commit()
    return score(refs, reals, clips)


def score(refs, reals, clips):
    import numpy as np
    def load(r):
        e = np.load(f"{CACHE}/{_key(r['path'])}.npy")
        return e if e.size else None
    by = {}
    for r in refs:
        e = load(r)
        if e is not None:
            by.setdefault(r["label"], []).append(e)
    labels = sorted(by)
    cent = np.stack([v / np.linalg.norm(v) for v in (np.mean(by[l], 0) for l in labels)])
    rows = {}
    for r in reals + clips:
        e = load(r)
        if e is None or r["label"] not in labels:
            continue
        sims = cent @ e
        own = labels.index(r["label"])
        other = np.delete(sims, own).max()
        g = rows.setdefault((r["group"], r["label"] == "ado", r["variant"]), [])
        g.append({"own": float(sims[own]), "margin": float(sims[own] - other), "top1": int(sims.argmax() == own)})
    out = []
    for (group, is_ado, variant), xs in sorted(rows.items()):
        out.append({"group": group, "ado": is_ado, "variant": variant, "n": len(xs),
                    "own_sim": round(float(np.mean([x["own"] for x in xs])), 4),
                    "margin": round(float(np.mean([x["margin"] for x in xs])), 4),
                    "top1": round(float(np.mean([x["top1"] for x in xs])), 3)})
    json.dump(out, open("/vol/voicesim/report.json", "w"), indent=1)
    vol.commit()
    return out


def _norm(t):
    import re
    t = re.sub(r"\[[^\]]*\]", "", t or "")
    return re.sub(r"[\W_]+", "", t).lower()


def _lcs(a, b):
    prev = [0] * (len(b) + 1)
    for ca in a:
        cur = [0]
        for j, cb in enumerate(b):
            cur.append(prev[j] + 1 if ca == cb else max(prev[j + 1], cur[j]))
        prev = cur
    return prev[-1]


@app.function(image=image, gpu="A10G", volumes={"/vol": vol}, timeout=3 * 3600)
def lyrics_check():
    """How clearly the J-pop clips sing their Japanese lyrics: Whisper on the Demucs vocals (30-120 s), then the
    share of transcribed characters that line up with the real lyrics (longest common subsequence / transcript).
    The real songs give the ceiling."""
    import numpy as np, torch
    from demucs.pretrained import get_model
    from demucs.apply import apply_model
    import torchaudio.functional as AF
    from transformers import pipeline
    global START, LENGTH
    START, LENGTH = 30, 90
    vol.reload()
    asr_dir = pathlib.Path("/vol/voicesim/asr"); asr_dir.mkdir(parents=True, exist_ok=True)
    items = []
    folders = sorted(d for d in pathlib.Path("/vol/listen").glob("jpop_e*") if (d / "plan.json").exists())
    for d in folders:
        plan = {s["id"]: s for s in json.load(open(d / "plan.json", encoding="utf-8"))["songs"]}
        for f in sorted(d.glob("*.mp3")):
            sid, _, cond = f.stem.rpartition("__")
            if sid in plan:
                items.append((str(f), plan[sid]["raw_lyrics"], f"{d.name}"))
        if d == folders[0]:
            for s in plan.values():
                items.append((f"/vol/songs/{s['label']}/{s['filename']}", s["raw_lyrics"], "real songs"))
    sep = asr = None
    rows = {}
    for path, lyrics, group in items:
        cache = asr_dir / f"{_key(path)}.txt"
        if not cache.exists():
            if sep is None:
                sep = get_model("htdemucs").cuda().eval()
                asr = pipeline("automatic-speech-recognition", "openai/whisper-large-v3", torch_dtype=torch.float16,
                               device="cuda", chunk_length_s=30)
            wav = _decode(path)
            x = torch.from_numpy(wav); ref = x.mean(0)
            with torch.no_grad():
                src = apply_model(sep, ((x - ref.mean()) / (ref.std() + 1e-8))[None].cuda(), split=True, overlap=0.1,
                                  progress=False)[0]
            voc = (src[sep.sources.index("vocals")] * (ref.std() + 1e-8) + ref.mean()).mean(0).cpu()
            voc = AF.resample(voc, 44100, 16000).numpy().astype(np.float32)
            text = asr(voc, generate_kwargs={"language": "japanese", "task": "transcribe"})["text"]
            cache.write_text(text, encoding="utf-8")
        t, l = _norm(cache.read_text(encoding="utf-8")), _norm(lyrics)
        rows.setdefault(group, []).append(_lcs(t, l) / len(t) if t else 0.0)
    vol.commit()
    return {g: (len(v), round(float(np.mean(v)), 3)) for g, v in rows.items()}


@app.local_entrypoint()
def lyrics():
    for g, (n, s) in sorted(lyrics_check.remote().items(), key=lambda kv: (kv[0] != "real songs", kv[0])):
        print(f"{g:24s} n={n:3d}  lyric match {100 * s:5.1f}%")


@app.local_entrypoint()
def main():
    out = embed_all.remote()
    print(f"\n{'group':38s} {'singer':8s} {'prompt':10s} {'n':>3s} {'sim to own':>10s} {'margin':>7s} {'right artist':>12s}")
    for r in out:
        print(f"{r['group']:38s} {'Ado' if r['ado'] else 'others':8s} {r['variant']:10s} {r['n']:3d} "
              f"{r['own_sim']:10.3f} {r['margin']:7.3f} {100 * r['top1']:11.0f}%")
