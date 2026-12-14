# I wanna know

Live English captions for conversations around your Mac. The first version targets Hindi, Kannada, Malayalam, Tamil and Telugu. It can also recognize English and hide English-only turns. Translation and speech processing run locally.

## Try it

Use an Apple Silicon Mac with the Xcode command line tools, Python 3.12, Node 22.18+ with npm, and the BB desktop app with its CLI. Run from the checkout you want to keep.

```sh
engine/setup
# Optional on macOS 14+ with Swift 6.2+
engine/setup-speakers
native/build.sh
npm --prefix bb-plugin-i-wanna-know ci
npm --prefix bb-plugin-i-wanna-know run build
bb plugin install ./bb-plugin-i-wanna-know
bb plugin rpc call i-wanna-know snapshot --json
```

Setup creates a project virtual environment and verifies about 1.1 GB of model weights. The last command should show `ready: true` and `idle` before first use. Installation uses a local path. Keep the three directories together. If the helper is unavailable, see the [BB setup notes](bb-plugin-i-wanna-know/README.md).

1. Get permission from the people around you. Open **I wanna know** in BB. Pick **Auto-detect** or a source language. Enable **Speakers** before starting if you want numbered labels.
2. Press **Option + Shift + K** or **Start listening**. Allow microphone access when prompted. Look for BB or I Wanna Know under System Settings > Privacy & Security > Microphone. Rebuilding the ad hoc signed helper can require another grant.
3. Read live English in the floating panel. Drafts change as more speech arrives. The BB view adds the original after the phrase ends. **Compact** shows or hides the panel. Hiding it leaves the session running.
4. **Pause** releases the mic. Press the shortcut again or choose **Stop** to end capture. Wait for the last words to finish. Choose **Save full transcript** to archive the session or **Export** for a selected format. **Clear** discards the stopped transcript. A new session clears the previous one.

The BB page offers search, bookmarks, bilingual, English or original text, and Markdown, TXT, JSON, SRT and WebVTT export. Export uses the selected language view and English-only filter. Search and bookmarks only change what you see. Turn off **Hide English-only speech** to see spoken English.

## Speaker labels

Turn on **Speakers** before starting. Click a numbered speaker in the BB view to rename them or restore the original label. Names follow that speaker across earlier and later rows, search, the floating panel and exports. Labels reset at the next session. A saved transcript keeps the names you chose.

- The base installation uses WeSpeaker to assign a number to a completed phrase, with up to eight labels. It can merge two speakers when they switch without pausing.
- The optional `engine/setup-speakers` adds [FluidAudio](https://github.com/FluidInference/FluidAudio) and [Sortformer v2.1](https://huggingface.co/FluidInference/diar-streaming-sortformer-coreml) for up to four speakers. It splits speech at sustained changes of voice and shows labels on drafts. Setup builds a Swift helper, downloads the model and warms Core ML. Allow several minutes for the first build. Both engines run locally. The extra model only runs when **Speakers** is enabled.
- [Benchmark and limitations](bench/README.md)

## Local transcripts

**Save full transcript** writes a new Markdown file to `~/I wanna know/Transcripts/` on the Mac running BB. Filenames use the UTC save time. The file contains all retained, finalized bilingual rows, including English-only rows hidden by filters. **Save partial transcript** warns if earlier rows were evicted or drafts remain. Save is explicit. No automatic archive, audio files, summaries or vault integration.

## Privacy and limits

- Use a trusted local BB server. The BB clients connected to it can access the plugin's controls and transcript. The helper starts idle. Audio stays in memory. There is no automatic transcript file or cloud speech API.
- BB keeps a rolling window of up to 1,000 rows or 128 Ki UTF-16 code units of serialized rows, whichever comes first. Save important text before starting again or reloading BB. Saved files, copies and exports leave the app.
- Detection is per phrase. Short clips, overlapping speech, English mixed with another language and distant voices can confuse the model. **Uncertain** is a low-confidence guess. Try a language lock, especially for Malayalam. Translations can omit or invent words.
- Speaker numbers are estimates within one session. A caption shows at most one speaker. Short turns can have no label.
- Timestamps track the audio stream, including a short silence inserted at each pause. Previews are skipped under load. If the engine falls more than ten seconds behind in the helper's queue, capture stops and reports an error.

## How it works

- [engine](engine/) accepts mono 16 kHz signed little-endian PCM16 on stdin. It writes JSON Lines on stdout. Each segment has a stable ID, audio times, language, English, original, final flag and optional speaker. Replace earlier drafts by ID. Close stdin to flush. No BB dependencies.
- [native](native/) owns microphone permission, capture, the global shortcut and the floating panel. It controls the engine and exchanges JSON Lines with its parent. No BB dependencies.
- [bb-plugin-i-wanna-know](bb-plugin-i-wanna-know/) starts the helper, renders the full transcript and handles copy and export. It contains all BB-specific code.

[Whisper large-v3 Q5](https://huggingface.co/ggerganov/whisper.cpp) runs through [pywhispercpp](https://github.com/absadiki/pywhispercpp) with Metal requested and two CPU threads. [Silero VAD](https://huggingface.co/onnx-community/silero-vad) gates inference. Base speaker matching uses [WeSpeaker VoxCeleb ResNet34-LM, ONNX Community conversion](https://huggingface.co/onnx-community/wespeaker-voxceleb-resnet34-LM) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), unchanged. [Model revisions and checksums](engine/fetch_models.py) are pinned. Model files are downloaded separately.

## Check it without a microphone

```sh
engine/.venv/bin/python -m unittest discover -s engine
engine/.venv/bin/python -m unittest bench.test_replay
native/test.sh
npm --prefix bb-plugin-i-wanna-know run typecheck
npm --prefix bb-plugin-i-wanna-know test
engine/.venv/bin/python bench/replay.py /path/to/speech.wav --language auto
```

Use a mono 16 kHz PCM16 WAV containing speech. Replay reports model startup, CPU seconds, first English from phrase start and final bilingual lag from phrase end. It does not score translation quality. Add `--fast` for unpaced replay without latency statistics. Native tests use synthetic input and a test engine.
