"""Publish the chosen Ado LoRA checkpoint to its private HF repo with a model card and audio samples.

    modal run hf_release.py --readme <local README.md>

Uploads, in one commit to Reubencf/acestep15-lora-ado (private):
  ado_epoch250/adapter_model.safetensors, adapter_config.json   the recommended LoRA
  samples/<lang>/<song>_take<N>_<prompt>_<lora|nolora>.mp3     100-step clips on original lyrics
  README.md                                                     model card
Everything else already in the repo (v2/ checkpoints, logs) stays.
"""
import json
import pathlib
import shutil

import modal

REPO = "Reubencf/acestep15-lora-ado"
EPOCH = 250
app = modal.App("acestep15-hf-release")
vol = modal.Volume.from_name("acestep-lora")
image = modal.Image.debian_slim(python_version="3.11").pip_install("huggingface_hub")


@app.function(image=image, volumes={"/vol": vol}, secrets=[modal.Secret.from_name("huggingface")], timeout=3600)
def release(readme: str):
    from huggingface_hub import HfApi

    vol.reload()
    stage = pathlib.Path("/tmp/release")
    shutil.rmtree(stage, ignore_errors=True)
    (stage / f"ado_epoch{EPOCH}").mkdir(parents=True)
    ckpt = next(pathlib.Path("/vol/out/ado_v2/checkpoints").glob(f"epoch_{EPOCH}_*"))
    for name in ("adapter_model.safetensors", "adapter_config.json"):
        shutil.copy2(ckpt / name, stage / f"ado_epoch{EPOCH}" / name)

    n = 0
    for run, lang in (("ja100", "japanese"), ("en100", "english")):
        for epoch, tag in ((EPOCH, "lora"), (0, "nolora")):
            d = pathlib.Path(f"/vol/listen/{run}_e{epoch}")
            for r in json.load(open(d / "index.json", encoding="utf-8")):
                song, prompt = r["song"].split("~")
                song = song.split("_", 1)[1]  # drop the en_/ja_ prefix
                prompt = {"ja": "tags", "en": "tags", "jacap": "description"}[prompt]
                out = stage / "samples" / lang / f"{song}_{prompt}_{tag}.mp3"
                out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(d / r["file"], out)
                n += 1
    (stage / "README.md").write_text(readme, encoding="utf-8")

    api = HfApi()
    info = api.repo_info(REPO)
    assert info.private, f"{REPO} is not private; refusing to upload"
    api.upload_folder(repo_id=REPO, folder_path=str(stage),
                      commit_message=f"Ado LoRA: recommended epoch {EPOCH}, model card, {n} audio samples")
    print(f"[hf] {REPO}: ado_epoch{EPOCH}/ + {n} samples + README (private)")


@app.local_entrypoint()
def main(readme: str):
    release.remote(pathlib.Path(readme).read_text(encoding="utf-8"))
