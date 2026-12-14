# insights

Offline, on-demand analysis of I wanna know transcripts. Runs a local quantized model with
[mlx-lm](https://github.com/ml-explore/mlx-lm) on Apple Silicon. No cloud, no service, no Ollama.

## Setup

Needs `uv` and `python3.12` on PATH, macOS on Apple Silicon.

```sh
insights/setup
```

This creates `insights/.venv` (pinned `requirements.txt`) and downloads
`mlx-community/Qwen3-4B-Instruct-2507-4bit` (Apache-2.0, about 2.1 GB) into `insights/model`,
pinned to one revision and checked against SHA-256. Both folders are git-ignored. Run setup in the checkout you use. Downloads use curl with
the system trust store.

## Use

```sh
echo '{"mode":"ask","question":"When is the launch?","sessions":[{"id":"s1","rows":[{"startMs":0,"english":"We launch on May 10.","speaker":"Ana"}]}]}' | insights/run
```

- Input: one JSON object on stdin. `mode` is `summary`, `decisions`, `topics`, `ask`, `digest` or
  `catchup`. `question` is required for `ask` and is a focus hint for the other modes. Sessions
  are expected oldest first; `startMs` is the offset from session start.
- Output: one JSON line, `{"text": ...}` (exit 0) or `{"error": ...}` (exit 1). Errors never
  contain transcript text. Nothing is written to disk and stderr is discarded.
- `text` is the answer with `[S1 04:10]` references, then `Sources:` with the exact cited lines
  (at most 6, each cut to 200 characters), then a `Coverage:` line: how many lines were read,
  how they were chosen, the time span, and which session id each `S` label stands for.
- An answer that cites no line it was shown becomes "The transcript does not say."

Long input: up to 10,000 characters of transcript go to the model. Beyond that, `ask` takes
lines that share words with the question (with neighbours), `catchup` takes the latest lines,
`digest` samples every session (latest ~80 sessions when there are more), and the other modes
take evenly spaced blocks. The sampler reserves room for distinctive lines amid repeated patterns. Each caption is limited to 400 characters. Read the coverage line to see which portion was used. Source timestamps and matching words are checks, and cannot establish that a summary is accurate.

## Tests

```sh
cd insights
python3.12 -m unittest test_insights   # fast, no model
python3.12 -m unittest test_smoke      # runs ./run with the real model; fails if setup was not run
```
