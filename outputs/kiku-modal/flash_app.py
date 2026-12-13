"""Private ACE Music V1 Flash worker. Launch from outputs/kiku-modal."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import modal

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "kiku-engine-space"
app = modal.App("kiku-flash")
results = modal.Volume.from_name("kiku-flash-results", create_if_missing=True)
models = modal.Volume.from_name("kiku-flash-weights", create_if_missing=True)
image = (modal.Image.debian_slim(python_version='3.12').apt_install('git','libsndfile1')
         .run_commands('git clone -q https://github.com/ACE-Music/ACE-Music-V1-Flash /ace && cd /ace && git checkout 54cc0996633b726a1d01c7cec9e05816ef9b758e && pip install -q /ace torch==2.14.0')
         # Gradio 5 needs Hub 1.x. Flash model subprocesses must keep Hub 2.x.
         .run_commands("pip install -q --target /ui gradio==5.50.0 pydantic==2.12.3 'starlette<1.0'")
         .run_commands("mkdir -p /opt/kiku && mv /ui /opt/kiku/ui")
         .env({"GRADIO_ANALYTICS_ENABLED":"false"})
         .add_local_file(ENGINE / "scores.py", "/root/scores.py")
         .add_local_file(ENGINE / "abc_tools.py", "/root/abc_tools.py"))


def prepare(request):
    import scores
    from acemusic.options import validate_options
    kind = request["kind"]
    if kind not in ("song", "cover", "instrumental", "part", "plan"):
        raise ValueError("Unsupported Flash job")
    play = kind in ("instrumental", "part") or request.get("instrumental", False)
    style = request["style"].strip()
    if not style:
        raise ValueError("Describe the style first.")
    lyrics = "" if play else request.get("lyrics", "").strip()
    if not play and not lyrics:
        raise ValueError("Add lyrics for the singer or choose instrumental.")
    abc = request.get("abc", "")
    if len(abc) > 200000 or (kind == "cover" and not abc):
        raise ValueError("Provide a valid SheetSage2 score.")
    duration = request.get("duration")
    if abc:
        score = scores.read(abc)
        edits = request.get("edits") or {}
        score = scores.edit(score, int(edits.get("transpose", 0)), edits.get("bpm"),
                            {int(i): v for i, v in (edits.get("chords") or {}).items()})
        if request.get("harmony") == "free":
            score = scores.without_chords(score)
        if play:
            score = scores.vocal_to_ins(score)
        abc = scores.write(score)
        duration = score.seconds(score.length)
    if duration and duration > 600:
        raise ValueError("Select a score of ten minutes or less.")
    temp = request.get("temperature", 1)
    return validate_options(dict(caption=("Instrumental only. " if play else "") + style,
        lyrics=lyrics, seed=request.get("seed"), duration=duration, abc=True,
        score=abc or None, music=kind != "plan", fixed_window=True, sampler="ab3", steps=15,
        sampling={stage: {"temperature": temp} for stage in ("plan", "music")},
        cfg_scale=request.get("cfg", 1)))


def generate(request):
    import argparse
    from acemusic.backend import add_model_arguments, worker_commands
    from acemusic.pipeline import Pipeline
    from acemusic.session import Session
    from acemusic.audio_output import committed_pcm, write_wav
    from huggingface_hub import snapshot_download

    opts = prepare(request)
    snapshot_download("ACE-Music/ACE-Music-V1-Flash", local_dir="/weights",
                      allow_patterns=["lm/*", "dit/*", "decoder/*", "drafter/*"])
    models.commit()
    parser = argparse.ArgumentParser()
    add_model_arguments(parser)
    args = parser.parse_args(["--models", "/weights", "--backend", "pytorch",
                              "--lm-backend", "transformers", "--bits", "16"])
    with TemporaryDirectory() as directory:
        session = Session(Path(directory), opts)
        pipe = Pipeline(worker_commands(args), session.directory / "logs", staged=False, quiet=False)
        try:
            pipe.run(session)
        finally:
            pipe.close()
        if session.status != "complete":
            reason = next((e.get("message") for e in reversed(session.events) if e["event"] == "error"), "")
            raise RuntimeError(f"Flash did not complete this request. {reason}")
        abc = opts.get("score") or (session.state or {}).get("abc") or next(
            (e["text"] for e in reversed(session.events) if e["event"] == "abc"), "")
        if not opts["music"] and not abc:
            raise ValueError("Flash did not return a score. Try another prompt.")
        path = None
        if opts["music"]:
            pcm = committed_pcm(session.pcm)
            if not len(pcm):
                raise RuntimeError("Flash returned empty audio.")
            path = Path("/results") / (uuid4().hex + ".wav")
            write_wav(pcm, path)
            results.commit()
        report = {"seed": opts["seed"], "model": "flash"}
        if request["kind"] in ("cover", "part"):
            report["locked"] = False
        return str(path) if path else None, json.dumps(dict(status="ACE Music V1 Flash",
            abc=abc, lyrics=opts["lyrics"], prompt=opts["caption"], seed=opts["seed"], report=report))


def ui():
    import sys
    sys.path.insert(0, "/opt/kiku/ui")
    import gradio as gr
    from fastapi import FastAPI

    def run(payload):
        try:
            return generate(json.loads(payload))
        except ValueError as exc:
            raise gr.Error(str(exc)) from exc

    gr.set_static_paths(paths=["/results"])
    with gr.Blocks() as demo:
        gr.Button("Generate").click(run, gr.Textbox(), [gr.File(), gr.Textbox()],
                                    api_name="flash", concurrency_limit=1)
    return gr.mount_gradio_app(FastAPI(), demo.queue(max_size=8), path="/",
        allowed_paths=["/results"], blocked_paths=["/weights", "/root", "/ace"], ssr_mode=False)


@app.function(image=image, gpu=["A100", "A10G", "L4"], timeout=1200, max_containers=1,
              volumes={"/results": results, "/weights": models})
@modal.asgi_app(requires_proxy_auth=True)
def web():
    return ui()


@app.function(image=image, gpu=["A100", "A10G", "L4"], timeout=900,
              volumes={"/results": results, "/weights": models})
def check(abc):
    import wave
    ui()
    path, data = generate({"kind":"cover", "style":"Acoustic guitar pop", "instrumental":True,
                           "harmony":"free", "abc":abc, "seed":6391})
    with wave.open(path) as wav:
        assert wav.getframerate() == 48000 and wav.getnframes() > 0
        return wav.getnframes(), json.loads(data)["report"]


@app.local_entrypoint()
def smoke(score: str):
    print(check.remote(Path(score).read_text(encoding="utf8")))
