"""Offline transcript analysis: one JSON request on stdin, one JSON answer on stdout."""
import json
import re
import sys
from pathlib import Path

MODEL = Path(__file__).resolve().parent / "model"
MODES = {"summary", "decisions", "topics", "ask", "digest", "catchup"}
MAX_INPUT_BYTES = 16 * 1024 * 1024
MAX_ROWS = 100_000
MAX_LINE_CHARS = 400
MAX_QUESTION_CHARS = 500
# Roughly 4 characters per token: keeps a 4B model's prefill to a few seconds.
TRANSCRIPT_BUDGET_CHARS = 10_000
MIN_SESSION_CHARS = 120
MAX_SOURCES = 6
SOURCE_CHARS = 200
BLOCK_ROWS = 6
MAX_ANSWER_TOKENS = 350
NO_EVIDENCE = "The transcript does not say."

SYSTEM = f"""You analyse speech transcripts. Use only facts stated in the transcript lines.
Each line looks like [REF] Speaker: text. REF is a session label and a time, like S1 04:10.
The speaker is the person talking; a name mentioned inside the text is a different person.
After every point, cite the REF of the supporting line in square brackets, for example: - <your point> [S1 04:10]
Never invent names, numbers, currencies, dates or decisions. Write in your own words; do not copy whole lines.
If the transcript does not contain the answer, reply exactly: {NO_EVIDENCE}
Write plain English. Use short "- " bullet points. No headings, no bold, no tables."""

TASKS = {
    "summary": "Summarise the main points in 3 to 7 bullets.",
    "decisions": "List the decisions made and the action items (who does what, by when if stated). "
                 "If there are none, reply exactly: No clear decisions or action items.",
    "topics": "List the topics discussed in the order they came up, one bullet each, citing where each starts.",
    "ask": "Answer the question below using only the transcript. Be brief.",
    "digest": "Write one bullet per session, starting with its label (S1, S2, ...), citing at least one timestamp in square brackets per bullet, "
              "summarising that session in at most two sentences of your own words.",
    "catchup": "The user looked away and wants to catch up. Summarise what happened most recently, "
               "oldest first, in at most 5 bullets, and flag anything addressed to the listener or needing a reply.",
}

REF = re.compile(r"S\d+ \d{2}:\d{2}(?::\d{2})?")
CITATION = re.compile(r"\[([^\[\]\n]*?S\d+ \d{2}:\d{2}[^\[\]\n]*?)\]")
WORD = re.compile(r"[a-z0-9]+")
STOPWORDS = set("""a an and are as at be been but by can could did do does for from had has have he her his how i if in
into is it its me my no not of on or our she so that the their them then there they this to up was we were what when
where which who why will with would you your about said say says talk talked discuss discussed did anyone""".split())


class BadRequest(ValueError):
    pass


def timecode(ms):
    seconds = int(ms // 1000)
    hours, minutes, rest = seconds // 3600, seconds // 60 % 60, seconds % 60
    return f"{hours:02d}:{minutes:02d}:{rest:02d}" if hours else f"{minutes:02d}:{rest:02d}"


def parse(raw):
    if len(raw) > MAX_INPUT_BYTES:
        raise BadRequest("Request is too large.")
    try:
        request = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise BadRequest("Request is not valid JSON.") from None
    if not isinstance(request, dict) or request.get("mode") not in MODES:
        raise BadRequest(f"mode must be one of: {', '.join(sorted(MODES))}.")
    question = request.get("question", "")
    if not isinstance(question, str):
        raise BadRequest("question must be a string.")
    question = " ".join(question.split())[:MAX_QUESTION_CHARS]
    if request["mode"] == "ask" and not question:
        raise BadRequest("question is required for ask.")
    sessions = request.get("sessions")
    if not isinstance(sessions, list):
        raise BadRequest("sessions must be a list.")
    parsed, total = [], 0
    for session in sessions:
        if not isinstance(session, dict) or not isinstance(session.get("id"), str) \
                or not isinstance(session.get("rows"), list):
            raise BadRequest("Each session needs a string id and a rows list.")
        rows = []
        for row in session["rows"]:
            if not isinstance(row, dict) or not isinstance(row.get("english"), str) \
                    or isinstance(row.get("startMs"), bool) or not isinstance(row.get("startMs"), (int, float)) \
                    or not 0 <= row["startMs"] < 2**53 or not isinstance(row.get("speaker", ""), str):
                raise BadRequest("Each row needs startMs (number >= 0), english (string), optional speaker (string).")
            text = " ".join(row["english"].split())
            if text:
                speaker = " ".join(row.get("speaker", "").split())[:40]
                rows.append((row["startMs"], speaker, text[:MAX_LINE_CHARS]))
        total += len(rows)
        if total > MAX_ROWS:
            raise BadRequest("Too many transcript rows.")
        rows.sort(key=lambda r: r[0])
        parsed.append({"id": session["id"], "rows": rows})
    return request["mode"], question, parsed


def lines_of(sessions):
    """Flat list of (session index, row index, ref, rendered line), sessions in given order."""
    out = []
    for s, session in enumerate(sessions):
        for r, (ms, speaker, text) in enumerate(session["rows"]):
            ref = f"S{s + 1} {timecode(ms)}"
            out.append((s, r, ref, f"[{ref}] {speaker or 'Speaker'}: {text}"))
    return out


def size(lines):
    return sum(len(line[3]) + 1 for line in lines)


def even(lines, budget, prioritize=True):
    """Evenly spaced contiguous blocks so every part of the conversation is represented. Never empty."""
    if not lines:
        return []
    # Repeated status lines can crowd out an entire topic between sampled blocks.
    if prioritize and size(lines) > budget:
        patterns = {}
        for index, line in enumerate(lines):
            key = re.sub(r"\d+", "#", line[3].split("] ", 1)[-1].lower())
            if key not in patterns:
                patterns[key] = [index, index]
            patterns[key][1] = index
        distinct = {first for first, last in patterns.values() if first == last}
        key_lines = [lines[i] for i in sorted(distinct)]
        if key_lines and size(key_lines) <= budget // 3:
            rest = [line for i, line in enumerate(lines) if i not in distinct]
            return sorted(key_lines + even(rest, budget - size(key_lines), False))
    if size(lines[:1]) > budget:
        s, r, ref, text = lines[0]
        return [(s, r, ref, text[:max(1, budget - 1)])]
    for rows in (BLOCK_ROWS, 1):  # single lines when whole blocks do not fit
        blocks = [lines[i:i + rows] for i in range(0, len(lines), rows)]
        per_block = max(1, size(lines) // len(blocks))
        want = max(1, min(len(blocks), budget // per_block))
        picked = sorted({round(i * (len(blocks) - 1) / max(1, want - 1)) for i in range(want)})
        chosen = []
        for index in picked:
            if size(chosen) + size(blocks[index]) <= budget:
                chosen += blocks[index]
        if chosen:
            return chosen
    return chosen


def tail(lines, budget):
    chosen = []
    for line in reversed(lines):
        if size(chosen) + len(line[3]) + 1 > budget:
            break
        chosen.append(line)
    return chosen[::-1]


def terms(text):
    words = WORD.findall(text.lower())
    return {w[:6] for w in words if w not in STOPWORDS and len(w) > 1}


def retrieve(lines, question, budget):
    """Lines sharing the most question words, with a neighbour on each side, kept in time order."""
    wanted = terms(question)
    scored = sorted(((len(wanted & terms(line[3])), i) for i, line in enumerate(lines)), key=lambda x: (-x[0], x[1]))
    keep, used = set(), 0
    for score, i in scored:
        if score == 0:
            break
        for j in (i - 1, i, i + 1):
            if 0 <= j < len(lines) and j not in keep and lines[j][0] == lines[i][0]:
                if used + len(lines[j][3]) + 1 > budget:
                    return [lines[k] for k in sorted(keep)], True
                keep.add(j)
                used += len(lines[j][3]) + 1
    return [lines[k] for k in sorted(keep)], bool(keep)


def select(mode, question, lines, budget=TRANSCRIPT_BUDGET_CHARS):
    """Return (chosen lines, how they were chosen). Everything is kept when it fits."""
    if size(lines) <= budget:
        return lines, "all"
    if mode == "catchup":
        return tail(lines, budget), "most recent"
    if mode == "ask":
        chosen, matched = retrieve(lines, question, budget)
        if matched:
            return chosen, "lines matching the question"
        return even(lines, budget), "evenly spaced sample (no lines matched the question words)"
    if mode == "digest":
        sessions = sorted({line[0] for line in lines})[-(budget // MIN_SESSION_CHARS):]
        share = budget // len(sessions)
        chosen = [line for s in sessions for line in even([line for line in lines if line[0] == s], share)]
        return chosen, "evenly spaced sample per session"
    return even(lines, budget), "evenly spaced sample"


def coverage(sessions, lines, chosen, how):
    shown = sorted({line[0] for line in chosen})  # only sessions that were read, so the legend stays short
    names = [f"S{i + 1} = {sessions[i]['id'][:60]}" for i in shown]
    read = len(chosen)
    note = f"Coverage: read {read} of {len(lines)} lines"
    if how != "all":
        span = {}
        for s, _, ref, _ in chosen:
            span.setdefault(s, []).append(ref.split(" ", 1)[1])
        ranges = ", ".join(f"S{s + 1} {v[0]}-{v[-1]}" for s, v in span.items())
        percent = read * 100 // len(lines)
        note += f" ({percent or '<1'}%, {how}; {ranges})"
    return f"{note}. Sessions: {'; '.join(names)}."


def clean(answer, chosen):
    """Drop citations that point at no line the model was shown. Return the answer and the cited lines."""
    known = {line[2] for line in chosen}
    cited = set()

    def keep(match):
        refs = [ref for ref in REF.findall(match.group(1)) if ref in known]
        cited.update(refs)
        return f"[{', '.join(refs)}]" if refs else ""

    kept = []
    for point in answer.splitlines():
        refs = {ref for ref in REF.findall(point) if ref in known}
        if not refs or not CITATION.search(point):
            continue
        # A real timestamp alone is insufficient if the cited words are unrelated.
        claim = terms(CITATION.sub("", point))
        evidence = " ".join(line[3].split("] ", 1)[-1] for line in chosen if line[2] in refs)
        if len(claim) >= 3 and not claim.intersection(terms(evidence)):
            continue
        if point.count("[") != point.count("]"):
            continue
        kept.append(CITATION.sub(keep, point).strip())
    return "\n".join(kept), [line for line in chosen if line[2] in cited]


def sources(cited):
    shown = [line[3] if len(line[3]) <= SOURCE_CHARS else line[3][:SOURCE_CHARS - 3] + "..."
             for line in cited[:MAX_SOURCES]]
    more = f"\n(+{len(cited) - MAX_SOURCES} more cited lines)" if len(cited) > MAX_SOURCES else ""
    return "Sources:\n" + "\n".join(shown) + more if shown else ""


def prompt_for(mode, question, chosen, sessions):
    transcript = "\n".join(line[3] for line in chosen)
    labels = ", ".join(f"S{i + 1}" for i in sorted({line[0] for line in chosen}))
    ask = f"\nQuestion: {question}" if mode == "ask" else (f"\nFocus on: {question}" if question else "")
    return [
        {"role": "system", "content": SYSTEM},
        {"role": "user", "content": f"Sessions (oldest first):\n{labels}\n\nTranscript:\n{transcript}\n\n"
                                    f"Task: {TASKS[mode]}{ask}"},
    ]


def analyse(request_bytes, generate):
    mode, question, sessions = parse(request_bytes)
    lines = lines_of(sessions)
    if not lines:
        return "No transcript lines to analyse."
    chosen, how = select(mode, question, lines)
    answer, cited = clean(generate(prompt_for(mode, question, chosen, sessions)), chosen)
    if not cited:
        answer = NO_EVIDENCE
    note = coverage(sessions, lines, chosen, how)
    if any(len(text) == MAX_LINE_CHARS for session in sessions for _, _, text in session["rows"]):
        note += f" Long lines limited to {MAX_LINE_CHARS} characters."
    parts = [answer or NO_EVIDENCE, sources(cited), note]
    return "\n\n".join(part for part in parts if part)


def mlx_generate(messages):
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_logits_processors, make_sampler

    model, tokenizer = load(str(MODEL))
    prompt = tokenizer.apply_chat_template(messages, add_generation_prompt=True, enable_thinking=False, tokenize=False)
    return generate(model, tokenizer, prompt, max_tokens=MAX_ANSWER_TOKENS, sampler=make_sampler(temp=0.0),
                    logits_processors=make_logits_processors(repetition_penalty=1.05))


def main():
    try:
        result = {"text": analyse(sys.stdin.buffer.read(), mlx_generate)}
    except BadRequest as error:
        result = {"error": str(error)}
    except Exception as error:  # never echo transcript content, only the failure kind
        result = {"error": f"Analysis failed ({type(error).__name__})."}
    sys.stdout.write(json.dumps(result) + "\n")
    return 1 if "error" in result else 0


if __name__ == "__main__":
    sys.exit(main())
