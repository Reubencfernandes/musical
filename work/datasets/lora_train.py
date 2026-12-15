"""ACE-Step 1.5 LoRA training on Modal (workspace konkanillm).

Two LoRAs on the base DiT: "ado" (Ado's songs) and "all" (whole style set).
Volume acestep-lora layout:
  /vol/songs/<label>/*.opus      uploaded from E:\\ScoreStudio_audio\\acestep
  /vol/datasets/*.json           from build_lora_sets.py
  /vol/checkpoints/              ACE-Step 1.5 weights (base, turbo, vae, text encoder)
  /vol/tensors/{all,ado}/        preprocessed .pt files
  /vol/out/<run>/                LoRA checkpoints, final/, runs/ (TensorBoard)

  modal run work/datasets/lora_train.py::download_models
  modal run work/datasets/lora_train.py::preprocess
  modal run --detach work/datasets/lora_train.py::overnight   (wait, train both, push to private HF repos)
  modal run --detach work/datasets/lora_train.py::train --dataset ado --run ado_test --epochs 1
"""
import pathlib
import re
import shutil
import subprocess
import threading
import time

import modal

ACE_COMMIT = "2e59c9d00d62c86ddb3d3b779203a20663f001f7"
VENV_PY = "/ace/.venv/bin/python"
RUNNER = "/root/lora_runner.py"
CKPT = "/vol/checkpoints"
LYRICS_PY = "/ace/acestep/training/dataset_builder_modules/preprocess_lyrics.py"
GPU = "H100"

app = modal.App("acestep15-lora")
vol = modal.Volume.from_name("acestep-lora", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "ffmpeg")
    .pip_install("uv", "huggingface_hub")
    .run_commands(
        "git clone https://github.com/ace-step/ACE-Step-1.5.git /ace",
        f"cd /ace && git checkout {ACE_COMMIT}",
        "cd /ace && uv sync --frozen --no-dev --python /usr/local/bin/python3.11",
        f"uv pip install --python {VENV_PY} wandb",
        # Training caps lyrics at 512 tokens; generation reads up to 2048.
        f"sed -i 's/max_length=512,/max_length=2048,/' {LYRICS_PY}",
        f"grep -q 'max_length=2048,' {LYRICS_PY}",
    )
    .add_local_file(pathlib.Path(__file__).with_name("lora_runner.py"), RUNNER)
    .add_local_file(pathlib.Path(__file__).with_name("lora_listen.py"), "/root/lora_listen.py")
)


def _commit_every(seconds, stop):
    while not stop.wait(seconds):
        vol.commit()


def _run(cmd, env=None, max_hours=None):
    stop = threading.Event()
    threading.Thread(target=_commit_every, args=(600, stop), daemon=True).start()
    start = time.time()
    try:
        subprocess.run(cmd, check=True, env=env, timeout=max_hours * 3600 if max_hours else None)
        return "completed"
    except subprocess.TimeoutExpired:
        print(f"[lora] stopped at the {max_hours} h cap; keeping saved checkpoints")
        return f"stopped at {max_hours} h cap"
    finally:
        stop.set()
        vol.commit()
        print(f"[lora] finished in {(time.time() - start) / 60:.1f} min")


@app.function(image=image, volumes={"/vol": vol}, timeout=3600)
def download_models():
    from huggingface_hub import snapshot_download

    snapshot_download(
        "ACE-Music/Ace-Step1.5", local_dir=CKPT,
        # The 1.7B LM is unused here, but generation's startup check requires it.
        allow_patterns=["vae/*", "Qwen3-Embedding-0.6B/*", "acestep-v15-turbo/*", "acestep-5Hz-lm-1.7B/*"],
    )
    snapshot_download("ACE-Music/acestep-v15-base", local_dir=f"{CKPT}/acestep-v15-base")
    vol.commit()
    for p in sorted(pathlib.Path(CKPT).iterdir()):
        print(p.name, sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) // 2**20, "MB")


TOKEN_STATS = """
import json
from transformers import AutoTokenizer
tok = AutoTokenizer.from_pretrained("/vol/checkpoints/Qwen3-Embedding-0.6B")
rows = json.load(open("/vol/datasets/train_all.json", encoding="utf-8"))["samples"]
n = sorted((len(tok(r["lyrics"]).input_ids), r["id"]) for r in rows)
k = [x for x, _ in n]
print("lyric tokens: median", k[len(k) // 2], "p90", k[int(len(k) * 0.9)], "max", k[-1])
print("over 512:", sum(x > 512 for x in k), "over 2048:", [i for x, i in n if x > 2048])
"""


@app.function(image=image, volumes={"/vol": vol}, timeout=600)
def token_stats():
    subprocess.run([VENV_PY, "-c", TOKEN_STATS], check=True)


@app.function(image=image, gpu=GPU, volumes={"/vol": vol}, timeout=8 * 3600)
def preprocess(dataset: str = "train_all", tensors: str = "all"):
    _run([
        VENV_PY, RUNNER, "preprocess",
        "--checkpoint-dir", CKPT, "--model-variant", "base",
        "--dataset-json", f"/vol/datasets/{dataset}.json",
        "--tensor-output", f"/vol/tensors/{tensors}",
        "--max-duration", "600",
    ])
    if tensors != "all":
        print("tensors:", len(list(pathlib.Path(f"/vol/tensors/{tensors}").glob("*.pt"))), tensors)
        return
    ado = pathlib.Path("/vol/tensors/ado")
    ado.mkdir(parents=True, exist_ok=True)
    for pt in pathlib.Path("/vol/tensors/all").glob("ado_*.pt"):
        if not (ado / pt.name).exists():
            shutil.copy2(pt, ado / pt.name)
    vol.commit()
    print("tensors:", len(list(pathlib.Path("/vol/tensors/all").glob("*.pt"))), "all,",
          len(list(ado.glob("*.pt"))), "ado")


@app.function(image=image, secrets=[modal.Secret.from_name("huggingface")], timeout=300)
def hf_check():
    import os

    from huggingface_hub import HfApi

    info = HfApi(token=os.environ["HF_TOKEN"]).whoami()
    tok = info.get("auth", {}).get("accessToken", {})
    print("user ->", info["name"], "role:", tok.get("role"))
    print("scopes ->", tok.get("fineGrained", {}).get("scoped"))
    print("global ->", tok.get("fineGrained", {}).get("global"))


def _preprocess_done():
    all_dir, ado_dir = pathlib.Path("/vol/tensors/all"), pathlib.Path("/vol/tensors/ado")
    if not all_dir.is_dir() or not ado_dir.is_dir() or any(all_dir.glob("*.tmp.pt")):
        return False
    ado_final = [p for p in all_dir.glob("ado_*.pt") if not p.name.endswith(".tmp.pt")]
    return len(ado_final) > 0 and len(list(ado_dir.glob("*.pt"))) == len(ado_final)


HF_USER = "Reubencf"
DATA_REPO = f"{HF_USER}/acestep15-style-data"
LORA_REPOS = {"ado_v1": f"{HF_USER}/acestep15-lora-ado", "all_v1": f"{HF_USER}/acestep15-lora-all"}


def _private_repo(repo_id, repo_type):
    import os

    from huggingface_hub import HfApi

    api = HfApi(token=os.environ["HF_TOKEN"])
    api.create_repo(repo_id, repo_type=repo_type, private=True, exist_ok=True)
    if not api.repo_info(repo_id, repo_type=repo_type).private:
        raise RuntimeError(f"{repo_id} is not private; refusing to upload")
    return api


@app.function(image=image, volumes={"/vol": vol}, secrets=[modal.Secret.from_name("huggingface")],
              timeout=6 * 3600, cpu=4, memory=8192)
def push_data(repo_id: str = DATA_REPO):
    """Songs, dataset JSONs and whole-set tensors to a private HF dataset."""
    vol.reload()
    api = _private_repo(repo_id, "dataset")
    for sub in ("datasets", "songs", "tensors/all"):
        api.upload_folder(repo_id=repo_id, repo_type="dataset", folder_path=f"/vol/{sub}", path_in_repo=sub,
                          commit_message=f"add {sub}")
        print(f"[hf] uploaded {sub}")
    print(f"[hf] data -> https://huggingface.co/datasets/{repo_id} (private)")


@app.function(image=image, volumes={"/vol": vol}, secrets=[modal.Secret.from_name("huggingface")],
              timeout=2 * 3600)
def push_lora(run: str, repo_id: str, path_in_repo: str = ""):
    """LoRA final/ + every checkpoint + TensorBoard logs (no optimizer state) to a private HF model repo."""
    vol.reload()
    out = pathlib.Path(f"/vol/out/{run}")
    if not out.is_dir():
        print(f"[hf] {run}: nothing to push")
        return
    api = _private_repo(repo_id, "model")
    api.upload_folder(repo_id=repo_id, folder_path=str(out), path_in_repo=path_in_repo or None,
                      ignore_patterns=["**/training_state.pt"], commit_message=f"{run} LoRA weights")
    print(f"[hf] {run} -> https://huggingface.co/{repo_id} (private)")


@app.function(image=image, volumes={"/vol": vol}, timeout=24 * 3600)
def overnight(ado_epochs: int = 60, all_epochs: int = 20, ado_hours: float = 4.0, all_hours: float = 8.0,
              push_dataset: bool = True):
    """Wait for preprocess, train both LoRAs in parallel (time-capped), push weights and data to HF."""
    deadline = time.time() + 4 * 3600
    while not _preprocess_done():
        if time.time() > deadline:
            raise TimeoutError("preprocess did not finish; nothing trained")
        time.sleep(60)
        vol.reload()
    print("[overnight] preprocess done:", len(list(pathlib.Path("/vol/tensors/all").glob("*.pt"))), "tensors")

    data = push_data.spawn() if push_dataset else None
    jobs = [
        ("ado_v1", train.spawn("ado", "ado_v1", ado_epochs, save_every=10, max_hours=ado_hours)),
        ("all_v1", train.spawn("all", "all_v1", all_epochs, save_every=4, max_hours=all_hours)),
    ]
    for run, call in jobs:
        try:
            print(f"[overnight] {run}:", call.get())
        except Exception as e:  # noqa: BLE001 - still push whatever checkpoints exist
            print(f"[overnight] {run} failed: {e!r}")
        push_lora.remote(run, LORA_REPOS[run])
    if data:
        try:
            data.get()
        except Exception as e:  # noqa: BLE001
            print(f"[overnight] data push failed: {e!r}")


def _listen_plan():
    import json

    held = json.load(open("/vol/datasets/holdout.json", encoding="utf-8"))["samples"]
    for i, s in enumerate(held):
        s["seed"] = 1000 + i
    every = [s["id"] for s in held]
    ado = [s["id"] for s in held if s["label"] == "ado"]

    def ckpt(run, epoch):
        # ACE-Step names the adapter after its folder, and adapter names can't contain "."
        # (checkpoint folders are epoch_N_loss_0.xxxx), so load a dot-free copy.
        src = next(pathlib.Path(f"/vol/out/{run}/checkpoints").glob(f"epoch_{epoch}_*"))
        dst = pathlib.Path(f"/vol/listen/loras/{run}_e{epoch}")
        dst.mkdir(parents=True, exist_ok=True)
        for name in ("adapter_config.json", "adapter_model.safetensors"):
            shutil.copy2(src / name, dst / name)
        return str(dst)

    finals = [
        {"name": "none", "lora": None, "songs": every},
        {"name": "ado_final", "lora": "/vol/out/ado_v1/final", "songs": ado},
        {"name": "all_final", "lora": "/vol/out/all_v1/final", "songs": every},
    ]
    return {
        "songs": held,
        "conditions": {
            "base": finals + [
                {"name": "ado_e30", "lora": ckpt("ado_v1", 30), "songs": ado},
                {"name": "all_e8", "lora": ckpt("all_v1", 8), "songs": every},
            ],
            "turbo": finals,
        },
    }


def _scaled_lora(src, name, factor):
    """Copy a LoRA with lora_alpha multiplied by factor (the app clamps strength at 1.0)."""
    import json

    dst = pathlib.Path(f"/vol/listen/loras/{name}")
    dst.mkdir(parents=True, exist_ok=True)
    shutil.copy2(pathlib.Path(src) / "adapter_model.safetensors", dst / "adapter_model.safetensors")
    cfg = json.loads((pathlib.Path(src) / "adapter_config.json").read_text())
    cfg["lora_alpha"] = cfg["lora_alpha"] * factor
    (dst / "adapter_config.json").write_text(json.dumps(cfg, indent=2))
    return str(dst)


def _diag_plan():
    """Strength x2, songs seen in training, and short genre-only prompts."""
    import json
    import random

    held = json.load(open("/vol/datasets/holdout.json", encoding="utf-8"))["samples"]
    train = json.load(open("/vol/datasets/train_all.json", encoding="utf-8"))["samples"]
    rng = random.Random(7)
    sung = [s for s in train if not s["is_instrumental"] and s["duration"] <= 330]
    seen = rng.sample([s for s in sung if s["label"] == "ado"], 3)
    for label in ("one_ok_rock", "aimer", "kenshi_yonezu", "lisa", "sakanaction"):
        seen.append(rng.choice([s for s in sung if s["label"] == label]))
    short = []
    for s in [h for h in held if h["label"] == "ado"][:2] + [h for h in held if h["label"] != "ado"][:3]:
        meta = json.load(open(f"/vol/songs/{s['label']}/{s['id']}.json", encoding="utf-8"))
        short.append({**s, "id": f"{s['id']}~short", "caption": ", ".join(meta["genres"]) + ", Japanese vocals"})
    for s in seen:
        s["kind"] = "seen in training"
    for s in short:
        s["kind"] = "short prompt"
    for i, s in enumerate(held + seen + short):
        s["seed"] = 1000 + i if s in held else 2000 + i
        s.setdefault("kind", "held out")

    ado_x2 = _scaled_lora("/vol/out/ado_v1/final", "ado_x2", 2)
    all_x2 = _scaled_lora("/vol/out/all_v1/final", "all_x2", 2)
    ids = lambda rows: [r["id"] for r in rows]  # noqa: E731
    is_ado = lambda rows: [r for r in rows if r["label"] == "ado"]  # noqa: E731
    return {
        "songs": held + seen + short,
        "conditions": {"base": [
            {"name": "none", "lora": None, "songs": ids(seen + short)},
            {"name": "ado_final", "lora": "/vol/out/ado_v1/final", "songs": ids(is_ado(seen + short))},
            {"name": "all_final", "lora": "/vol/out/all_v1/final", "songs": ids(seen + short)},
            {"name": "ado_x2", "lora": ado_x2, "songs": ids(is_ado(held + seen + short))},
            {"name": "all_x2", "lora": all_x2, "songs": ids(held[:10] + seen + short)},
        ]},
    }


ADO_TAG = "ado_vocal"


def _ado_v2_plan(run="ado_v2"):
    """Ado held-out (tagged long + tagged short captions) and seen songs, for the v2 LoRA."""
    songs = _ado_v2_songs()
    every = [s["id"] for s in songs]
    ckpts = pathlib.Path(f"/vol/out/{run}/checkpoints")
    have = sorted(int(p.name.split("_")[1]) for p in ckpts.glob("epoch_*"))
    final = pathlib.Path(f"/vol/out/{run}/final")
    conds = [{"name": "none", "lora": None, "songs": every}]
    conds += [{"name": f"ado2_e{e}", "lora": _ckpt_copy(run, e), "songs": every} for e in (100, 250) if e in have]
    if (final / "adapter_model.safetensors").exists():
        conds.append({"name": "ado2_final", "lora": str(final), "songs": every})
    elif have and have[-1] not in (100, 250):  # stopped at the time cap: use the last checkpoint
        conds.append({"name": f"ado2_e{have[-1]}", "lora": _ckpt_copy(run, have[-1]), "songs": every})
    return {"songs": songs, "conditions": {"base": conds}}


def _ado_v2_songs():
    """The 13 fixed Ado v2 test songs: 5 held out x (tag + full caption, tag + genres) + 3 seen in training."""
    import json

    held = json.load(open("/vol/datasets/holdout.json", encoding="utf-8"))["samples"]
    train = {s["id"]: s for s in json.load(open("/vol/datasets/ado_v2.json", encoding="utf-8"))["samples"]}
    diag = json.load(open("/vol/listen/diag/plan.json", encoding="utf-8"))["songs"]
    songs = []
    for i, s in enumerate(held):
        if s["label"] != "ado":
            continue
        meta = json.load(open(f"/vol/songs/ado/{s['id']}.json", encoding="utf-8"))
        short = ", ".join(meta["genres"]) + ", Japanese vocals"
        songs.append({**s, "id": f"{s['id']}~tag", "seed": 1000 + i, "kind": "ado v2 held out",
                      "caption": f"{ADO_TAG}, {s['caption']}"})
        songs.append({**s, "id": f"{s['id']}~tagshort", "seed": 1000 + i, "kind": "ado v2 short prompt",
                      "caption": f"{ADO_TAG}, {short}"})
    for s in diag:
        if s.get("kind") == "seen in training" and s["label"] == "ado":
            songs.append({**s, "id": f"{s['id']}~tag", "kind": "ado v2 seen in training",
                          "caption": f"{ADO_TAG}, {train[s['id']]['caption']}"})
    return songs


def _safetensors_complete(f):
    """True once the file holds all the tensor bytes its header promises (not a half-committed copy)."""
    import json
    import struct

    try:
        with open(f, "rb") as fh:
            n = struct.unpack("<Q", fh.read(8))[0]
            header = json.loads(fh.read(n))
        end = max(v["data_offsets"][1] for k, v in header.items() if k != "__metadata__")
        return f.stat().st_size >= 8 + n + end
    except Exception:
        return False


def _all_v2_songs():
    """The 30 fixed whole-set v2 test songs: 20 held out (artist tag + full caption), 5 of them again with
    tag + genres, and 5 non-Ado songs seen in training."""
    import json

    def tagged(s, caption):
        return f"{s['label']}_style, {caption}"

    held = json.load(open("/vol/datasets/holdout.json", encoding="utf-8"))["samples"]
    train = {s["id"]: s for s in json.load(open("/vol/datasets/all_v2.json", encoding="utf-8"))["samples"]}
    diag = json.load(open("/vol/listen/diag/plan.json", encoding="utf-8"))["songs"]
    songs = [{**s, "id": f"{s['id']}~atag", "seed": 1000 + i, "kind": "all v2 held out",
              "caption": tagged(s, s["caption"])} for i, s in enumerate(held)]
    for d in diag:
        if d.get("kind") == "short prompt":
            base = next(h for h in songs if h["id"] == d["id"].replace("~short", "~atag"))
            meta = json.load(open(f"/vol/songs/{d['label']}/{base['id'].split('~')[0]}.json", encoding="utf-8"))
            voice = "instrumental" if d["is_instrumental"] else "Japanese vocals" if d["language"] == "ja" else "vocals"
            songs.append({**base, "id": d["id"].replace("~short", "~ashort"), "kind": "all v2 short prompt",
                          "caption": tagged(d, ", ".join(meta["genres"] + [voice]))})
        elif d.get("kind") == "seen in training" and d["label"] != "ado":
            songs.append({**d, "id": f"{d['id']}~atag", "kind": "all v2 seen in training",
                          "caption": tagged(d, train[d["id"]]["caption"])})
    return songs


def _jpop_songs():
    """Plain J-pop prompts with no artist tag: every held-out Japanese vocal song, caption = J-pop + its genres.
    Judges how well the whole-set LoRA does J-pop in general, not one artist."""
    import json

    held = json.load(open("/vol/datasets/holdout.json", encoding="utf-8"))["samples"]
    songs = []
    for i, s in enumerate(held):
        if s.get("language") != "ja" or s.get("is_instrumental"):
            continue
        meta = json.load(open(f"/vol/songs/{s['label']}/{s['id']}.json", encoding="utf-8"))
        genres = [g for g in meta["genres"] if g.lower() not in ("j-pop", "jpop")]
        songs.append({**s, "id": f"{s['id']}~jpop", "seed": 3000 + i, "kind": "plain J-pop prompt",
                      "caption": ", ".join(["J-pop"] + genres + ["Japanese vocals"])})
    return songs


ENGLISH_SONGS = [
    ("paper_crown", 168, "E minor", "J-rock, alternative rock, distorted electric guitars, driving drums, aggressive powerful female vocals, high energy",
     "j-rock, rock",
     """[Intro]

[Verse 1]
They gave me a paper crown and told me how to smile
Painted on a perfect face that only lasts a while
Every voice inside my head is calling out my name
I won't be the puppet dancing in your little game

[Pre-Chorus]
Tear it down, tear it down
Hear the walls begin to shake

[Chorus]
I'm burning brighter than the lies you sold
Screaming louder than the stories told
You can't hold me, can't control me now
I'll wear the fire, not your paper crown

[Verse 2]
Midnight in a neon town, the static in my veins
Every rule you wrote for me is melting in the rain
Laugh until the mirror cracks and shows the other side
There's a monster in the glass and she is wide awake tonight

[Pre-Chorus]
Tear it down, tear it down
Hear the walls begin to shake

[Chorus]
I'm burning brighter than the lies you sold
Screaming louder than the stories told
You can't hold me, can't control me now
I'll wear the fire, not your paper crown

[Outro]
Not your paper crown"""),
    ("last_train", 76, "A minor", "emotional J-pop ballad, gentle piano, soft strings, building to a soaring chorus, expressive female vocals",
     "j-pop, pop ballad",
     """[Intro - piano]

[Verse 1]
Rain on the window of the last train home
City lights are fading and I'm on my own
I kept your letter folded in my coat
Every word you wrote me is a line I know

[Chorus]
If I could turn the stars around
I'd find the night we lost somehow
And I would hold you, I would say
Don't let the morning take you away

[Verse 2]
Empty station, the clock is running slow
All the things I should have said, you'll never know
Still I hear your laughter in the quiet air
Turning every corner, hoping you are there

[Chorus]
If I could turn the stars around
I'd find the night we lost somehow
And I would hold you, I would say
Don't let the morning take you away

[Outro - piano]"""),
    ("glitch_heart", 128, "F# minor", "electropop, dance-pop, punchy synth bass, bright synth leads, four-on-the-floor beat, playful confident female vocals",
     "electropop, dance-pop",
     """[Intro]

[Verse 1]
Wake up in a pixel dream, the colors bleeding through
Every signal in the static says I'm running back to you
Heartbeat on a broken loop, it's skipping every line
Press restart a thousand times, it's still the same design

[Pre-Chorus]
Turn it up, turn it up
Let the speakers break

[Chorus]
Glitch heart, glitch heart
Falling into pieces in the dark
Error in my system, but I won't stop
Dancing till the lights go out, glitch heart

[Verse 2]
Neon running down the walls, a sugar-coated war
Every time you call my name, I want a little more
Download every secret that you never meant to show
Hit delete, but I'm still here, I'm never letting go

[Chorus]
Glitch heart, glitch heart
Falling into pieces in the dark
Error in my system, but I won't stop
Dancing till the lights go out, glitch heart

[Outro]
Glitch heart"""),
]


def _english_songs():
    """Original English lyrics (written for this test) sung with the Ado trigger tag: full prompt and short prompt."""
    songs = []
    for i, (sid, bpm, key, caption, genres, lyrics) in enumerate(ENGLISH_SONGS):
        base = {"label": "ado", "filename": "", "audio_path": "", "lyrics": f"# Languages\nen\n\n# Lyric\n{lyrics}",
                "raw_lyrics": lyrics, "bpm": bpm, "keyscale": key, "timesignature": "4", "language": "en",
                "duration": 150, "is_instrumental": False, "custom_tag": "", "prompt_override": None, "seed": 4000 + i}
        songs.append({**base, "id": f"en_{sid}~en", "kind": "english full prompt",
                      "caption": f"{ADO_TAG}, {caption}, English vocals"})
        songs.append({**base, "id": f"en_{sid}~enshort", "kind": "english short prompt",
                      "caption": f"{ADO_TAG}, {genres}, English vocals"})
    return songs


JAPANESE_SONGS = [
    ("kami_no_oukan", 170, "D minor", "J-rock, alternative rock, distorted electric guitars, driving drums, aggressive powerful female vocals, high energy",
     """[Intro]

[Verse 1]
笑えと言われた 鏡の前で
貼り付けた顔は もう剥がれてく
誰かの言葉で 縛られた夜
本当の声が 胸を叩くの

[Pre-Chorus]
壊して 壊して
この壁ごと

[Chorus]
燃えろ 嘘よりも眩しく
叫べ 誰よりも高く
この手を離して 止められないから
紙の王冠なんて いらない

[Verse 2]
ネオンの街に 雨が降る
決められたルールも 溶けて消えてく
ひび割れた鏡に 映る私は
もう誰の人形でも ないから

[Pre-Chorus]
壊して 壊して
この壁ごと

[Chorus]
燃えろ 嘘よりも眩しく
叫べ 誰よりも高く
この手を離して 止められないから
紙の王冠なんて いらない

[Outro]
いらない"""),
    ("shuuden", 74, "B minor", "emotional J-pop ballad, gentle piano, soft strings, building to a soaring chorus, expressive female vocals",
     """[Intro - piano]

[Verse 1]
窓をたたく雨 終電の灯り
ひとりきりの帰り道
ポケットの手紙 何度も読んだ
君の文字が滲んでく

[Chorus]
もしも星を戻せるなら
あの夜をもう一度
抱きしめて 伝えたい
朝よ まだ来ないで

[Verse 2]
誰もいないホーム 時計は遅く
言えなかった言葉たち
静かな風に 君の笑い声
角を曲がるたび 探してる

[Chorus]
もしも星を戻せるなら
あの夜をもう一度
抱きしめて 伝えたい
朝よ まだ来ないで

[Outro - piano]"""),
    ("bagutta_kokoro", 132, "G minor", "electropop, dance-pop, punchy synth bass, bright synth leads, four-on-the-floor beat, playful confident female vocals",
     """[Intro]

[Verse 1]
目覚めたら ピクセルの夢
色がにじんで 溢れてく
壊れたループの 鼓動のまま
何度リセットしても 同じ答え

[Pre-Chorus]
もっと上げて 上げて
スピーカーが壊れるまで

[Chorus]
バグった心 バグった心
暗闇でバラバラに
エラーだらけでも 止まらない
光が消えるまで 踊るの

[Verse 2]
甘いネオンの 戦争の中
名前を呼ばれるたび 欲しくなる
消したはずの 秘密の続き
削除しても 私はここにいる

[Chorus]
バグった心 バグった心
暗闇でバラバラに
エラーだらけでも 止まらない
光が消えるまで 踊るの

[Outro]
バグった心"""),
]


# The same songs described in sentences, the way the Ado training captions are written.
JAPANESE_CAPTIONS = {
    "kami_no_oukan": "A high-octane J-rock track driven by distorted electric guitar riffs, pounding drums and a driving bass line. "
                     "A dynamic female lead vocalist shifts between tense, low verses, rapid-fire rhythmic singing, soaring chorus "
                     "belts and raspy screams, with Japanese vocals.",
    "shuuden": "A grand, emotive J-pop ballad built on gentle piano and swelling strings. A soaring female vocal delivery moves "
               "from fragile, breathy verses to a powerful, emotional chorus belt, with Japanese vocals.",
    "bagutta_kokoro": "An upbeat electropop and dance-pop track driven by punchy synth bass, sparkling synthesizer leads and a "
                      "four-on-the-floor beat. A youthful female lead vocalist sings with playful, sharp rhythmic phrasing, "
                      "sudden growls and bright chorus belts, with Japanese vocals.",
}


def _japanese_takes():
    """Original Japanese lyrics (written for this test), full prompt with the Ado tag, 3 seeds each (run at 100 steps)."""
    songs = []
    for i, (sid, bpm, key, caption, lyrics) in enumerate(JAPANESE_SONGS):
        base = {"label": "ado", "filename": "", "audio_path": "", "lyrics": f"# Languages\nja\n\n# Lyric\n{lyrics}",
                "raw_lyrics": lyrics, "bpm": bpm, "keyscale": key, "timesignature": "4", "language": "ja",
                "duration": 150, "is_instrumental": False, "custom_tag": "", "prompt_override": None,
                "caption": f"{ADO_TAG}, {caption}, Japanese vocals"}
        for t in range(3):
            songs.append({**base, "id": f"ja_{sid}_take{t + 1}~ja", "seed": 5000 + i + 100 * t, "kind": f"japanese take {t + 1}"})
            songs.append({**base, "id": f"ja_{sid}_take{t + 1}~jacap", "seed": 5000 + i + 100 * t,
                          "kind": f"japanese take {t + 1}", "caption": f"{ADO_TAG}, {JAPANESE_CAPTIONS[sid]}"})
    return songs


def _english_takes():
    """The English songs with the full prompt only, 3 seeds each (run at 100 steps)."""
    songs = []
    for s in _english_songs():
        if not s["id"].endswith("~en"):
            continue
        base = s["id"].split("~")[0]
        for t in range(3):
            songs.append({**s, "id": f"{base}_take{t + 1}~en", "seed": s["seed"] + 100 * t, "kind": f"english take {t + 1}"})
    return songs


# run name -> (clip condition prefix, test songs, run whose checkpoints are used)
RUNS = {"ado_v2": ("ado2", _ado_v2_songs, "ado_v2"), "all_v2": ("all2", _all_v2_songs, "all_v2"),
        "jpop": ("all2", _jpop_songs, "all_v2"), "english": ("ado2", _english_songs, "ado_v2"),
        "en100": ("ado2", _english_takes, "ado_v2"), "ja100": ("ado2", _japanese_takes, "ado_v2")}


@app.function(image=image, gpu=GPU, volumes={"/vol": vol}, timeout=2 * 3600)
def listen_epoch(run: str, epoch: int, steps: int = 0):
    """The fixed test clips of a v2 run for one checkpoint (epoch 0 = no LoRA), into /vol/listen/<run>_e<epoch>."""
    import json

    prefix, song_list, src = RUNS[run]
    songs = song_list()
    ids = [s["id"] for s in songs]
    index = pathlib.Path(f"/vol/listen/{run}_e{epoch}/index.json")
    if index.exists():
        name = "none" if epoch == 0 else f"{prefix}_e{epoch}"
        have = {r["song"] for r in json.load(open(index, encoding="utf-8")) if r["cond"] == name}
        if set(ids) <= have:
            return f"{run} e{epoch}: all {len(ids)} clips already made"
    cond = ({"name": "none", "lora": None, "songs": ids} if epoch == 0
            else {"name": f"{prefix}_e{epoch}", "lora": _ckpt_copy(src, epoch), "songs": ids})
    out = f"/vol/listen/{run}_e{epoch}"
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    plan = f"{out}/plan.json"
    settings = {"steps": steps or 100}
    json.dump({"songs": songs, "conditions": {"base": [cond]}, "settings": settings},
              open(plan, "w", encoding="utf-8"), ensure_ascii=False)
    vol.commit()
    return _run([VENV_PY, "/root/lora_listen.py", "base", out, plan], max_hours=3.0)


@app.function(image=image, volumes={"/vol": vol}, timeout=6 * 3600)
def relisten(run: str, epochs: str):
    """Regenerate one run's clips for several checkpoints in parallel (e.g. after a steps change): epochs="0,50,100"."""
    calls = [listen_epoch.spawn(run, int(e)) for e in epochs.split(",")]
    for c in calls:
        print(f"[relisten] {run}:", c.get(), flush=True)


@app.function(image=image, volumes={"/vol": vol}, timeout=17 * 3600)
def watch_epochs(run: str = "ado_v2", total: int = 500):
    """While training runs, make listening clips for each checkpoint as soon as it is fully saved."""
    import time

    src = RUNS[run][2]
    done, jobs = set(), [listen_epoch.spawn(run, 0)]
    deadline = time.time() + 16.5 * 3600
    while time.time() < deadline and total not in done:
        vol.reload()
        for d in sorted(pathlib.Path(f"/vol/out/{src}/checkpoints").glob("epoch_*")):
            epoch = int(d.name.split("_")[1])
            if epoch in done or not (d / "adapter_config.json").exists():
                continue
            if _safetensors_complete(d / "adapter_model.safetensors"):
                done.add(epoch)
                print(f"[watch] epoch {epoch}: generating clips", flush=True)
                jobs.append(listen_epoch.spawn(run, epoch))
        if pathlib.Path(f"/vol/out/{src}/final/adapter_model.safetensors").exists():
            break  # training ended (all epochs, or the time cap); every checkpoint was handled above
        time.sleep(120)
    for job in jobs:
        print("[watch] clips:", job.get(), flush=True)


def _ckpt_copy(run, epoch):
    import time

    # A freshly spawned container can mount the Volume before the trainer's checkpoint commit is visible.
    for _ in range(30):
        src = next(pathlib.Path(f"/vol/out/{run}/checkpoints").glob(f"epoch_{epoch}_*"), None)
        if src and _safetensors_complete(src / "adapter_model.safetensors"):
            break
        time.sleep(20)
        vol.reload()
    else:
        raise FileNotFoundError(f"no complete checkpoint for {run} epoch {epoch}")
    dst = pathlib.Path(f"/vol/listen/loras/{run}_e{epoch}")
    dst.mkdir(parents=True, exist_ok=True)
    for name in ("adapter_config.json", "adapter_model.safetensors"):
        shutil.copy2(src / name, dst / name)
    return str(dst)


@app.function(image=image, gpu=GPU, volumes={"/vol": vol}, timeout=4 * 3600)
def listen(variant: str, diag: bool = False, plan_name: str = ""):
    import json

    folder = plan_name or ("diag" if diag else variant)
    out = f"/vol/listen/{folder}"
    pathlib.Path(out).mkdir(parents=True, exist_ok=True)
    plan = f"{out}/plan.json"
    data = _ado_v2_plan() if plan_name == "ado_v2" else _diag_plan() if diag else _listen_plan()
    json.dump(data, open(plan, "w", encoding="utf-8"), ensure_ascii=False)
    vol.commit()
    return _run([VENV_PY, "/root/lora_listen.py", variant, out, plan], max_hours=3.5)


@app.function(image=image, volumes={"/vol": vol}, timeout=14 * 3600)
def ado_v2(epochs: int = 500):
    """Re-encode Ado with the trigger tag, train attention+MLP LoRA, push to HF (v2/), make listening clips.

    500 epochs at 1e-4 follows the ACE-Step 1.5 LoRA tutorial (~100 songs -> 500 epochs).
    """
    print("[ado_v2] preprocess:", preprocess.remote("ado_v2", "ado_v2"))
    print("[ado_v2] train:", train.remote(
        "ado_v2", "ado_v2", epochs, save_every=50, lr=1e-4, max_hours=10.0,
        targets="q_proj k_proj v_proj o_proj gate_proj up_proj down_proj"))
    push_lora.remote("ado_v2", LORA_REPOS["ado_v1"], "v2")
    print("[ado_v2] listen:", listen.remote("base", plan_name="ado_v2"))


@app.function(image=image, volumes={"/vol": vol}, timeout=20 * 3600)
def all_v2(epochs: int = 100):
    """Whole set with per-artist tags: re-encode, train attention+MLP LoRA, push to HF (v2/).

    100 epochs x 950 songs gives about as many updates as Ado v2's 500 x 145. Clips come from watch_epochs.
    """
    print("[all_v2] preprocess:", preprocess.remote("all_v2", "all_v2"))
    print("[all_v2] train:", train.remote(
        "all_v2", "all_v2", epochs, save_every=10, lr=1e-4, max_hours=13.0,
        targets="q_proj k_proj v_proj o_proj gate_proj up_proj down_proj"))
    push_lora.remote("all_v2", LORA_REPOS["all_v1"], "v2")


@app.function(image=image, volumes={"/vol": vol}, timeout=5 * 3600)
def listen_all():
    calls = {v: listen.spawn(v) for v in ("base", "turbo")}
    for v, c in calls.items():
        try:
            print(f"[listen] {v}:", c.get())
        except Exception as e:  # noqa: BLE001
            print(f"[listen] {v} failed: {e!r}")


def _latest_checkpoint(out):
    found = []
    for d in (out / "checkpoints").glob("epoch_*"):
        m = re.match(r"epoch_(\d+)", d.name)
        if m and d.is_dir():
            found.append((int(m.group(1)), d))
    return max(found)[1] if found else None


@app.function(
    image=image, gpu=GPU, volumes={"/vol": vol}, timeout=24 * 3600,
    secrets=[modal.Secret.from_name("wandb")],
)
def train(dataset: str, run: str, epochs: int, save_every: int = 5, rank: int = 64, alpha: int = 128,
          lr: float = 1e-4, max_hours: float = 20.0, targets: str = "q_proj k_proj v_proj o_proj"):
    import os

    out = pathlib.Path(f"/vol/out/{run}")
    cmd = [
        VENV_PY, RUNNER, "--yes", "--plain", "fixed",
        "--checkpoint-dir", CKPT, "--model-variant", "base",
        "--dataset-dir", f"/vol/tensors/{dataset}",
        "--output-dir", str(out), "--log-dir", str(out / "runs"),
        "--epochs", str(epochs), "--save-every", str(save_every),
        "--rank", str(rank), "--alpha", str(alpha), "--lr", str(lr),
        "--target-modules", *targets.split(),
        "--batch-size", "1", "--gradient-accumulation", "4",
        "--shift", "1.0", "--num-inference-steps", "50",
    ]
    last = _latest_checkpoint(out)
    if last:
        print("[lora] resuming from", last)
        cmd += ["--resume-from", str(last)]
    env = {**os.environ, "TB_LOG_DIR": str(out / "runs"), "RUN_NAME": run}
    return _run(cmd, env, max_hours)
