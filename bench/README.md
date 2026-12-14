# Speaker checks

Run `engine/setup` and `engine/setup-speakers` from the project root. Use a mono 16 kHz PCM16 WAV and a matching RTTM file. The recording ID defaults to the WAV filename stem.

```sh
engine/.venv/bin/python bench/speakers.py sample.wav sample.rttm
engine/.venv/bin/python bench/replay.py sample.wav --language auto --speakers
```

The first command runs both speaker pipelines without translation. It compares final caption intervals in 10 ms bins and matches predicted IDs to people one-to-one per recording. It reports correctly assigned, wrongly assigned and unassigned time, excluding reference silence and overlapping speech. Extra labels for the same person count against the score. This measure does not test transcription, translation or false positives in silence. The second command times the complete engine.

## Local comparison

The table shows pooled time with the correct speaker and CPU time spent running each speaker pipeline, including loading it once per clip. Values are from a small Apple Silicon test. CPU seconds exclude time spent by external system services such as the Core ML compiler.

| Input | Single-speaker time | WeSpeaker | Sortformer + Silero | WeSpeaker CPU | Sortformer + Silero CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Five annotated recordings | 78.59 s | 48.2% | 74.6% | 5.16 s | 27.01 s |
| Five constructed handoff clips | 64.00 s | 61.8% | 88.8% | 3.95 s | 24.60 s |

Sortformer did worse on both four-person recordings. On `tst01` it correctly attributed only 0.76 s out of 6.10 s. Treat labels as estimates. Sortformer also costs more at startup. For comparison, an isolated streaming model run over 150 seconds in one process used 7.92 CPU seconds. This excludes translation, Silero and the UI.

- [pyannote.audio fixtures](https://github.com/pyannote/pyannote-audio/tree/8edacbbfe59c081a444ea86af2c3bf70ba4a8e1d) include the 30 s sample in `src/pyannote/audio/sample` and `dev00`, `dev01`, `tst00`, `tst01` in `tests/data`. Use the matching `sample.rttm`, `debug.development.rttm` or `debug.test.rttm`. Convert the float WAVs to PCM16 and trim to 30 seconds.
- [Google FLEURS](https://huggingface.co/datasets/google/fleurs) supplied two different recordings per language. To stress rapid switches, alternate the two clips in pairs of 3.4, 1 and 2 seconds per voice, using consecutive portions of each recording. Normalize each recording to peak 8000 in PCM16. Lead with 0.5 seconds of silence and append 0.8 seconds after each pair. The timing reference identifies the active source recording, including its internal pauses. These are constructed cuts, not evidence of natural conversation accuracy.

| Language | Split | First WAV stem | Second WAV stem |
| --- | --- | --- | --- |
| Hindi | dev | 10096022508053277080 | 10003386135529782184 |
| Kannada | dev | 10182506356612950813 | 10042618008895891646 |
| Malayalam | train | 10011421501248766083 | 1000993459620487512 |
| Tamil | dev | 10105741974673023255 | 10229295588311841863 |
| Telugu | dev | 1011590415238839102 | 10224214821985237981 |

## Low power comparison

One local replay of 73.563 seconds of synthetic speech on Apple Silicon with speakers and automatic language detection enabled. Six short utterances in Hindi, Kannada, Telugu, Tamil, mixed Hindi-English and English repeated three times. A Swift helper build ran during each replay. Run the same WAV with and without `--low-power` using `bench/replay.py`.

| Mode | CPU seconds | Median first English from start | Median final after speech | Final captions | Originals skipped |
| --- | ---: | ---: | ---: | ---: | ---: |
| Normal | 11.953 | 4.57 s | 3.44 s | 18 | 0 |
| Low power | 10.997 | 5.05 s | 3.11 s | 18 | 15 |

This run shows lower engine CPU time and an earlier final result, with a slower first preview. The results include startup and exclude system services. They do not establish battery life, build slowdown or natural speech accuracy. A separate short replay produced errors in Kannada and Tamil. Prefer normal mode when keeping the source text matters.
