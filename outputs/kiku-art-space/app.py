"""FLUX 3 Image Klein song artwork for Kiku AI, on ZeroGPU.

FLUX 3 Image Klein takes full scene captions, not short prompts. Black Forest
Labs' own upsampler is a separate 9B model; here the pipeline's Qwen3-VL-4B text
encoder, already in memory, writes the caption with the upsampler's system prompt,
which Black Forest Labs documents for any LLM taking the upsampler's place.

The model is gated: the Space reads it with the HF_TOKEN secret, from an account
that has accepted the FLUX Kommunity License (non-commercial use).
"""
import json
import os
import random
import re
import tempfile

import gradio as gr
import spaces
import torch
from diffusers import ModularPipeline
from huggingface_hub import hf_hub_download

MODEL = "black-forest-labs/flux-3-image-klein"
REVISION = "3b767ff9b5261d71645e2ec49d87d298d955238d"
UPSAMPLER = "black-forest-labs/flux-3-image-klein-pup"
TOKEN = os.environ.get("HF_TOKEN")  # the Space secret; huggingface_hub also reads it itself
# The library stores 768px covers; avoid rendering pixels that would be discarded.
SIZE = 768

with open(hf_hub_download(UPSAMPLER, "system_prompts.json", token=TOKEN), encoding="utf-8") as file:
    SYSTEM = json.load(file)["t2i"]

# The upsampler step is left out: its 9B model would not fit beside the image model.
# Hub calls read the HF_TOKEN secret from the environment.
blocks = ModularPipeline.from_pretrained(MODEL, revision=REVISION).blocks
blocks.sub_blocks.pop("prompt_upsampler")
pipe = blocks.init_pipeline(MODEL)
COMPONENTS = ["text_encoder", "tokenizer", "transformer", "vae"]
pipe.load_components(COMPONENTS, revision=REVISION, dtype={"vae": torch.float32, "default": torch.bfloat16})
# A component that fails to load is only logged by diffusers; stop here instead of at the first request.
missing = [name for name in COMPONENTS if getattr(pipe, name, None) is None]
if missing:
    raise RuntimeError("FLUX 3 Image Klein components did not load: %s" % ", ".join(missing))
# Loaded once at start-up; ZeroGPU attaches the GPU only while a request runs.
pipe.to("cuda")


def request_for(title, style):
    """The short request the caption is written from. Titles and lyrics would be painted
    as lettering, so the title is only a lowercase theme and no wording is given."""
    theme = re.sub(r"\(cover\)\s*$", "", title, flags=re.I)
    theme = re.sub(r"\s+", " ", re.sub(r"[^\w' -]+", " ", theme)).strip().lower()
    return ("TARGET CANVAS: 1:1\n"
            "Square album cover artwork: a painted illustration that fills the frame edge to edge, "
            "with rich colour and cinematic light. The image carries no words, letters, logos, signs or typography. "
            + (f"It evokes the theme of {theme}. " if theme and theme != "untitled song" else "")
            + f"Scene and mood from the song: {style[:1500]}")


@torch.inference_mode()
def caption_for(request):
    """Write the full scene caption with the text encoder, as the upsampler would."""
    messages = [{"role": "system", "content": [{"type": "text", "text": SYSTEM}]},
                {"role": "user", "content": [{"type": "text", "text": request}]}]
    inputs = pipe.tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=True,
                                                return_dict=True, return_tensors="pt").to("cuda")
    out = pipe.text_encoder.generate(**inputs, max_new_tokens=640, do_sample=False)
    caption = pipe.tokenizer.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
    return " ".join(caption.split()).strip('"') or request


@spaces.GPU(duration=75)
@torch.inference_mode()
def paint(request, seed):
    caption = caption_for(request)
    generator = torch.Generator("cuda").manual_seed(seed)
    # The distilled checkpoint carries its own sampling settings: 16 steps, no guidance.
    image = pipe(prompt=caption, height=SIZE, width=SIZE, generator=generator, output="images")[0]
    return image, caption


def cover(title, style, seed):
    title, style = str(title or "").strip(), str(style or "").strip()
    if not style:
        raise gr.Error("Describe the song's style for its cover.")
    if len(title) > 80 or len(style) > 2000:
        raise gr.Error("That title or style is too long.")
    seed = int(seed) if seed is not None and 0 <= int(seed) < 2**31 else random.randrange(2**31)
    image, caption = paint(request_for(title, style), seed)
    print("caption:", caption[:400], flush=True)
    path = tempfile.NamedTemporaryFile(suffix=".webp", delete=False).name
    image.save(path, "WEBP", quality=88)
    return path, seed


with gr.Blocks(title="Kiku Art") as demo:
    gr.Markdown("# Kiku Art\nCover art for Kiku AI songs, painted by FLUX 3 Image Klein.")
    with gr.Row():
        with gr.Column():
            title_box = gr.Textbox(label="Song title", max_length=80)
            style_box = gr.Textbox(label="Style", lines=3, max_length=2000)
            seed_box = gr.Number(label="Seed (-1 for random)", value=-1, precision=0)
            button = gr.Button("Paint", variant="primary")
        with gr.Column():
            image_out = gr.Image(label="Cover", type="filepath", format="webp")
            seed_out = gr.Number(label="Seed used", precision=0)
    button.click(cover, [title_box, style_box, seed_box], [image_out, seed_out], api_name="cover", concurrency_limit=1)

demo.queue(max_size=32).launch()
