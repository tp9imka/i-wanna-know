# I wanna know

Live English captions for conversations around your Mac. The first version targets Hindi, Kannada, Malayalam, Tamil and Telugu. It can also recognize English and hide English-only turns. Translation and speech processing run locally.

## Try it

Use an Apple Silicon Mac with the Xcode command line tools, Python 3.12, Node 22.18+ with npm, and the BB desktop app with its CLI. Run from the checkout you want to keep.

```sh
engine/setup
# Optional on macOS 14+ with Swift 6.2+
engine/setup-speakers
# Optional local summaries and questions, requires uv and Python 3.12
insights/setup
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

Expand **Microphone, vocabulary and compact captions** to select an input, enter names or terms (up to 256 characters), and change caption size, opacity and count. Input and display changes apply immediately. Choose vocabulary, language, speaker detection and **Low power** before starting. Settings for the current helper stay in memory until the plugin reloads.

**Low power** uses one CPU thread for Whisper and drops previews sooner. With half a second of audio waiting, it skips the second pass for the original text. English still appears. Choose normal mode for bilingual records. **Check wording** flags a low English token score (below 0.5). This is a review hint. A high score can still accompany an incorrect translation.

The BB page offers search, bookmarks, bilingual, English or original text, and Markdown, TXT, JSON, SRT and WebVTT export. Export uses the selected language view and English-only filter. Search and bookmarks only change what you see. Turn off **Hide English-only speech** to see spoken English.

## Speaker labels

Turn on **Speakers** before starting. Click a numbered speaker in the BB view to rename them or restore the original label. Names follow that speaker across earlier and later rows, search, the floating panel and exports. Labels reset at the next session. A saved transcript keeps the names you chose.

- The base installation uses WeSpeaker to assign a number to a completed phrase, with up to eight labels. It can merge two speakers when they switch without pausing.
- The optional `engine/setup-speakers` adds [FluidAudio](https://github.com/FluidInference/FluidAudio) and [Sortformer v2.1](https://huggingface.co/FluidInference/diar-streaming-sortformer-coreml) for up to four speakers. It splits speech at sustained changes of voice and shows labels on drafts. Setup builds a Swift helper, downloads the model and warms Core ML. Allow several minutes for the first build. Both engines run locally. The extra model only runs when **Speakers** is enabled.
- [Benchmark and limitations](bench/README.md)

## Local transcripts

**Save full transcript** writes a dated, owner-only Markdown file to `~/I wanna know/Transcripts/` on the Mac running BB. It includes finalized bilingual rows, hidden English-only rows, speaker names and bookmarks. **Save partial transcript** indicates a capture error, unfinished captions or originals skipped in low power. No audio is archived.

Autosave is off by default. To opt in, enable **Save transcripts when listening stops** in BB plugin settings and reload while idle. It waits for the last caption on Stop and tries to save finished text as a partial transcript on errors or orderly shutdown during capture. A crash, failed write or forced exit may still lose unsaved text. Check the save notice before starting again.

**History** searches saved text and speakers. Filter by local date or bookmarks. Open a transcript and choose **Correct** to edit either language, change one speaker or merge a speaker into another. **Save as new copy** keeps the previous text. Earlier copies remain searchable and must be removed separately in Finder if no longer needed. Older v0.2 files open read-only. Keep the Markdown structure intact for History to read it.

## On-demand analysis

Install [insights](insights/) and reload BB to enable these controls. A separate local Qwen3 4B process starts only on request and exits after answering. It reads finished English captions, including hidden speech. It can compete with live translation for GPU time.

- **Catch me up** covers the last three minutes of the caption timeline.
- In History, open a conversation for **Summary**, **Decisions**, **Topics** or a question. Unsaved edits are excluded.
- Select a day for **Daily digest**, or ask across the current search results. Analysis uses up to 20 recent conversations and the latest matching copy of each.
- Answers include coverage and available source timestamps. Long transcripts are sampled. Questions use matching words to select passages. Check important details against the original. The model can miss actions and invent details.

## Privacy and limits

- Use a trusted local BB server. Authorized BB clients can use the plugin controls, read the live transcript and browse or revise the archive. Only use it with clients you trust. The helper starts idle. Audio stays in memory. The plugin uses no cloud speech or analysis service and never writes to a vault.
- The live view refreshes up to 1,000 rows or 128 Ki UTF-16 code units. The full session stays in memory for saving and export. History accepts files up to 64 MiB. Save important text before starting again or reloading BB. Saved files, copies and exports leave the app.
- Auto-detection uses the last language as a tie-breaker on short phrases. Ambiguous Indian and English speech stays visible. Detection is per phrase. Short clips, overlapping speech, English mixed with another language and distant voices can confuse the model. **Uncertain** is a low-confidence guess. Try a language lock, especially for Malayalam. Translations can omit or invent words.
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
engine/.venv/bin/python -m unittest bench.test_replay bench.test_speakers
native/test.sh
npm --prefix bb-plugin-i-wanna-know run typecheck
npm --prefix bb-plugin-i-wanna-know test
engine/.venv/bin/python bench/replay.py /path/to/speech.wav --language auto
```

Use a mono 16 kHz PCM16 WAV containing speech. Replay reports model startup, CPU seconds, first English from phrase start and final bilingual lag from phrase end. It does not score translation quality. Add `--fast` for unpaced replay without latency statistics. Native tests use synthetic input and a test engine.
