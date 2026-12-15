---
title: Kiku Art
emoji: 🎨
colorFrom: red
colorTo: yellow
sdk: gradio
sdk_version: 6.2.0
python_version: "3.12"
app_file: app.py
short_description: FLUX 3 Image Klein song artwork behind Kiku AI
models:
  - black-forest-labs/flux-3-image-klein
license: other
tags:
  - text-to-image
  - zerogpu
---

# Kiku Art

Paints the cover art for songs made in [Kiku AI](https://reubencf-kiku-ai.hf.space) with
[FLUX 3 Image Klein](https://huggingface.co/black-forest-labs/flux-3-image-klein) on ZeroGPU.
Kiku AI calls it from the browser with the signed-in user's own token, so each cover counts
against that user's ZeroGPU allowance.

`/cover` takes a song's title and visual brief/musical style and returns a 768px square WebP
plus the seed it used, the library's stored size.

FLUX 3 Image Klein expects a full scene caption. Black Forest Labs' own prompt upsampler is a
separate 9B model, so the pipeline's Qwen3-VL-4B text encoder writes the caption instead, with
the upsampler's published system prompt (downloaded from `flux-3-image-klein-pup` at start-up).
The distilled checkpoint then paints it in 16 steps without guidance. The title becomes a
lowercase theme and is never quoted, so it is not painted as lettering.

The existing Qwen3 song writer in Kiku-Engine interprets the song's idea, lyrics, mood and
setting into a visual scene before this Space paints it. Only the visual brief, title and
musical style reach this image service.

**Licence and access.** The weights are gated under the FLUX Kommunity License: non-commercial
use, plus commercial output for qualifying users under US$5M revenue. The Space downloads them
with its `HF_TOKEN` secret, which must belong to an account that has accepted the licence.
