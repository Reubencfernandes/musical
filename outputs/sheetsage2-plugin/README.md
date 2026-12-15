# Score Capture

A free VST3 effect for FL Studio and other DAWs. Put it on a vocal (or any
part), play the song, and it writes a backing band that follows what it
heard: **drums, bass, keys and a pad, as MIDI**, on your project's grid.

The audio passes through the plugin untouched. While capturing, it keeps a
mono copy, sends it to SheetSage2 to hear the melody and chords, then writes
the parts on your computer. Changing the feel rewrites the parts at once,
without sending the audio again.

## Using it

1. Put **Score Capture** on the mixer track of the vocal or part.
2. Pick a feel: **Pop**, **Ballad** or **Rock**.
3. Press **Capture**, then play the song in your DAW (up to five minutes).
4. Stop playback. The capture is sent to SheetSage2, and the parts appear after a short wait.
5. Drag a part into the piano roll or playlist. **Drop it at the very start of
   the song (bar 1)**; each file is already placed where your clip played, so
   it lines up.

Files:

| File | What it holds |
| --- | --- |
| `band.mid` | All four parts on separate tracks |
| `drums.mid` | General MIDI drums (kick 36, snare 38/side stick 37, hat 42, crash 49), channel 10 |
| `bass.mid` | Bass following the chord roots |
| `keys.mid` | Chords (an arpeggio in Ballad) |
| `pad.mid` | Held chords over their root |
| `melody.mid` | SheetSage2's melody of your clip, left as sung |

They are saved in `Documents\Score Capture\<date time>\`, with SheetSage2's
own files (its MIDI, `score.abc` and `score.pdf`) in a `SheetSage2` folder
inside. Double-click a file in the plugin to show it in Explorer.

The parts use the project's tempo and time signature. If SheetSage2 hears a
very different tempo (a vocal not sung to the click), the plugin says so:
set the project tempo it suggests and capture again.

**Hugging Face token (optional).** Transcription runs on a ZeroGPU Space
(`Reubencf/Score-Studio-API` by default). Without a token it uses the
anonymous quota, which can run out; paste a read token from
huggingface.co/settings/tokens to use your own. The token is stored in this
computer's settings (`%APPDATA%\Score Capture`), never in your project.

## Licence and credit

Transcription is by **SheetSage2** (`m-a-p/SheetSage2`), whose weights are
licensed **CC BY-NC 4.0**. Score Capture is therefore free and
non-commercial: it must not be sold, put behind a paid tier, or monetised.

Built with [JUCE](https://juce.com), used under the AGPLv3, so this plugin's
source must stay open under a compatible licence when it is distributed.

## Building (Windows)

Needs Visual Studio 2022 with C++ and CMake 3.22 or later.

```sh
git clone --depth 1 https://github.com/juce-framework/JUCE.git external/JUCE
cmake -S . -B build -G "Visual Studio 17 2022" -A x64
cmake --build build --config Release --target ScoreCapture_VST3 -- -m:1 -p:CL_MPCount=2
```

The plugin is `build/ScoreCapture_artefacts/Release/VST3/Score Capture.vst3`.
Copy that folder into `C:\Program Files\Common Files\VST3` (needs
administrator rights), or add its folder in FL Studio under
*Options → Manage plugins → Plugin search paths*, then rescan.

`-m:1 -p:CL_MPCount=2` keeps the build to two cores so the computer stays
usable; drop them for a faster build.

### Checking without a DAW

`ScoreCaptureCheck` runs the same code from a terminal:

```sh
# Send 20 s of a file to SheetSage2 and arrange it (uses HF_TOKEN if set).
build/ScoreCaptureCheck_artefacts/Release/ScoreCaptureCheck.exe song.flac 20 Pop
# Arrange an earlier result again, as if a DAW at 127 BPM began the capture at beat 16.
build/ScoreCaptureCheck_artefacts/Release/ScoreCaptureCheck.exe --arrange <folder> Rock 127 16
```
