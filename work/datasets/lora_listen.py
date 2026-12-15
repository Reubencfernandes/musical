"""Generate listening-test songs with and without the LoRAs (runs in the ACE-Step venv on Modal).

Usage: python lora_listen.py <base|turbo> <out_dir> <plan.json>
Skips songs already in <out_dir>/index.json, so a rerun resumes.
"""
import json
import os
import shutil
import sys
import time

os.environ.setdefault("ACESTEP_CHECKPOINTS_DIR", "/vol/checkpoints")
os.chdir("/ace")
sys.path.insert(0, "/ace")

from acestep.handler import AceStepHandler  # noqa: E402
from acestep.inference import GenerationConfig, GenerationParams, generate_music  # noqa: E402

SETTINGS = {
    "base": {"dir": "acestep-v15-base", "steps": 100, "shift": 1.0, "cfg": 7.0},  # 100 steps since 2026-12-15 (was 50)
    "turbo": {"dir": "acestep-v15-turbo", "steps": 8, "shift": 3.0, "cfg": 1.0},
}


def main():
    variant, out_dir, plan_path = sys.argv[1:4]
    plan = json.load(open(plan_path, encoding="utf-8"))
    s = {**SETTINGS[variant], **plan.get("settings", {})}  # a plan may override steps / cfg / shift
    songs = {x["id"]: x for x in plan["songs"]}

    h = AceStepHandler()
    msg, ok = h.initialize_service(project_root="/ace", config_path=s["dir"], device="cuda",
                                   use_flash_attention=True)
    if not ok:
        raise SystemExit(f"init failed: {msg}")

    tmp = os.path.join(out_dir, "_tmp")
    os.makedirs(tmp, exist_ok=True)
    index_path = os.path.join(out_dir, "index.json")
    index = json.load(open(index_path, encoding="utf-8")) if os.path.exists(index_path) else []
    done = {(r["song"], r["cond"]) for r in index}

    for cond in plan["conditions"][variant]:
        todo = [sid for sid in cond["songs"] if (sid, cond["name"]) not in done]
        if not todo:
            continue
        if cond["lora"]:
            m = h.load_lora(cond["lora"])
            print(f"[listen] {cond['name']}: {m}", flush=True)
            if not m.startswith("✅"):
                raise SystemExit(m)
        for sid in todo:
            x = songs[sid]
            params = GenerationParams(
                task_type="text2music", thinking=False,
                use_cot_metas=False, use_cot_caption=False, use_cot_language=False,
                caption=x["caption"], lyrics=x["raw_lyrics"], bpm=x["bpm"], keyscale=x["keyscale"],
                timesignature=x["timesignature"], vocal_language=x["language"], duration=x["duration"],
                inference_steps=s["steps"], guidance_scale=s["cfg"], shift=s["shift"], seed=x["seed"],
            )
            config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[x["seed"]], audio_format="mp3")
            t0 = time.time()
            res = generate_music(h, None, params=params, config=config, save_dir=tmp)
            if not res.success or not res.audios:
                print(f"[listen] FAIL {sid} {cond['name']}: {res.error or res.status_message}", flush=True)
                continue
            name = f"{sid}__{cond['name']}.mp3"
            shutil.move(res.audios[0]["path"], os.path.join(out_dir, name))
            index.append({"song": sid, "cond": cond["name"], "file": name, "variant": variant, "model": s["dir"],
                          "steps": s["steps"], "cfg": s["cfg"], "shift": s["shift"], "seed": x["seed"],
                          "lora": cond["lora"], "lora_scale": 1.0 if cond["lora"] else None, "caption": x["caption"],
                          "seconds": round(time.time() - t0, 1)})
            json.dump(index, open(index_path, "w", encoding="utf-8"), indent=1)
            print(f"[listen] {variant} {cond['name']} {sid} {time.time() - t0:.0f}s", flush=True)
        if cond["lora"]:
            h.unload_lora()
    shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
