"""Run ACE-Step 1.5's train.py inside its venv, mirroring TensorBoard to W&B.

Usage (inside the Modal container): python lora_runner.py <train.py args...>
Env: TB_LOG_DIR and RUN_NAME turn on W&B when WANDB_API_KEY is set.
"""
import os
import runpy
import sys

os.chdir("/ace")
sys.path.insert(0, "/ace")

log_dir = os.environ.get("TB_LOG_DIR")
use_wandb = bool(log_dir and os.environ.get("WANDB_API_KEY"))
if use_wandb:
    try:
        import wandb

        wandb.tensorboard.patch(root_logdir=log_dir)
        wandb.init(
            project="acestep15-lora",
            name=os.environ["RUN_NAME"],
            id=os.environ["RUN_NAME"],
            resume="allow",
            config={"argv": sys.argv[1:]},
        )
    except Exception as e:  # logging must never stop an unattended run
        print(f"[lora] W&B disabled: {e!r}", flush=True)
        use_wandb = False

def _patch_resume():
    """ACE-Step's LoRA resume loads adapter_model.safetensors with load_state_dict(strict=False), but the
    saved keys lack PEFT's '.default' adapter name, so nothing matches and training silently restarts from
    blank LoRA weights (seen on ado_v2 after the epoch-300 preemption). Reload the weights by normalised
    name after the original resume, and stop the run if any saved tensor is left unmatched."""
    import re
    import torch
    from safetensors.torch import load_file
    import acestep.training_v2.trainer_helpers as th
    import acestep.training_v2.trainer_fixed as tf

    original = th.resume_checkpoint

    def norm(key):
        key = re.sub(r"^(_forward_module\.|base_model\.model\.)+", "", key)
        return key.replace(".default.", ".").replace("._forward_module.", ".")

    def resume_checkpoint(trainer, resume_path, optimizer, scheduler):
        result = yield from original(trainer, resume_path, optimizer, scheduler)
        if result is None:
            return result
        ckpt = os.path.dirname(resume_path) if os.path.isfile(resume_path) else resume_path
        path = next((p for p in (os.path.join(ckpt, "adapter", "adapter_model.safetensors"),
                                 os.path.join(ckpt, "adapter_model.safetensors")) if os.path.exists(p)), None)
        if path is None:
            raise RuntimeError(f"[lora] resume: no adapter_model.safetensors in {ckpt}")
        saved = {norm(k): v for k, v in load_file(path).items()}
        decoder = trainer.module.model.decoder
        live = {norm(k): p for k, p in decoder.named_parameters() if "lora_" in k}
        missing = [k for k in saved if k not in live]
        if missing:
            raise RuntimeError(f"[lora] resume: {len(missing)} saved LoRA tensors have no match, e.g. {missing[:3]}")
        with torch.no_grad():
            for k, v in saved.items():
                live[k].copy_(v.to(live[k].device, live[k].dtype))
        b = sum(float(live[k].float().norm() ** 2) for k in saved if "lora_B" in k) ** 0.5
        print(f"[lora] resume: reloaded {len(saved)} LoRA tensors from {path} (|B|={b:.2f})", flush=True)
        return result

    th.resume_checkpoint = resume_checkpoint
    tf.resume_checkpoint = resume_checkpoint


code = 0
try:
    if sys.argv[1] == "preprocess":
        # train.py's parser demands --dataset-dir/--output-dir even with --preprocess;
        # the standalone fixed entry point does not.
        import logging

        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
        sys.argv = ["train_fixed", "--preprocess", *sys.argv[2:]]
        runpy.run_module("acestep.training_v2.cli.train_fixed", run_name="__main__")
    else:
        # Training refuses paths outside its safe root (the cwd, /ace); all our data is on the Volume.
        from acestep.training.path_safety import set_safe_root

        set_safe_root("/vol")
        _patch_resume()
        sys.argv = ["train.py", *sys.argv[1:]]
        runpy.run_path("/ace/train.py", run_name="__main__")
except SystemExit as e:
    code = e.code or 0
finally:
    if use_wandb:
        wandb.finish(exit_code=code if isinstance(code, int) else 1)
sys.exit(code)
