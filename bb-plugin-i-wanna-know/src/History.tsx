import { useEffect, useMemo, useRef, useState } from "react";
import { reviewLabel, captionLines, captionViews, matchesCaption, type CaptionView } from "./captions.ts";
import { timecode } from "./export.ts";
import {
  applyEdits, dayKey, dayLabel, durationLabel, groupByDay, insightScope, keepEdits, MAX_INSIGHT_SESSIONS,
  renameSpeaker, setEdit, sortEntries, speakerColor, speakerCounts, type Doc, type Edit, type Edits, type Entry, type Row,
} from "./historyModel.ts";
import { languageName, MAX_SPEAKER_NAME } from "./protocol.ts";
import "./history.css";

export type { Doc, Edit, Entry, Row } from "./historyModel.ts";
export type InsightMode = "summary" | "decisions" | "topics" | "ask" | "digest";
export type HistoryApi = {
  list(query: string): Promise<{ items: Entry[]; failed: number }>;
  read(id: string): Promise<Doc>;
  revise(id: string, revision: string, edits: Edit[]): Promise<Doc>;
  analyze(ids: string[], mode: InsightMode, question: string): Promise<string>;
};

const SEARCH_DELAY_MS = 250;
const docModes = { summary: "Summary", decisions: "Decisions", topics: "Topics" } as const;
const savedTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const savedDate = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

type Insight = { key: string; label: string; text: string; error: boolean; busy: boolean };

/** One answer at a time; a later run or a reset makes earlier replies arrive into nothing. */
function useInsight(analyze: HistoryApi["analyze"]) {
  const [insight, setInsight] = useState<Insight | null>(null);
  const run = useRef(0);
  async function start(key: string, label: string, ids: string[], mode: InsightMode, question = "") {
    const id = ++run.current;
    setInsight({ key, label, text: "", error: false, busy: true });
    try {
      const text = await analyze(ids, mode, question);
      if (id === run.current) setInsight({ key, label, text, error: false, busy: false });
    } catch {
      if (id === run.current) setInsight({ key, label, text: "", error: true, busy: false });
    }
  }
  function reset() {
    run.current++;
    setInsight(null);
  }
  return { insight, start, reset };
}

function InsightOutput({ insight, scopeKey, reset }: { insight: Insight | null; scopeKey: string; reset: () => void }) {
  if (!insight) return null;
  const stale = insight.key !== scopeKey;
  return (
    <section className="iwk-insight" aria-label={insight.label} aria-busy={insight.busy} data-stale={stale}>
      <header>
        <h3>{insight.label}</h3>
        <button type="button" onClick={reset}>{insight.busy ? "Dismiss" : "Clear"}</button>
      </header>
      {stale && <p className="iwk-insight-note">This answer is for an earlier selection.</p>}
      {insight.busy ? <p className="iwk-insight-note" role="status">Thinking…</p>
        : insight.error ? <p className="iwk-insight-note" role="alert">No answer this time. Try again.</p>
          : <p className="iwk-insight-text">{insight.text.trim() || "No answer."}</p>}
    </section>
  );
}

function AskForm({ label, disabled, ask }: { label: string; disabled: boolean; ask: (question: string) => void }) {
  const [question, setQuestion] = useState("");
  return (
    <form className="iwk-ask" onSubmit={(event) => { event.preventDefault(); if (question.trim()) ask(question.trim()); }}>
      <input type="search" maxLength={500} aria-label={label} placeholder={label} value={question} onChange={(event) => setQuestion(event.target.value)} />
      <button type="submit" disabled={disabled || !question.trim()}>Ask</button>
    </form>
  );
}

export function History({ api, active, analysisReady }: { api: HistoryApi; active: boolean; analysisReady: boolean }) {
  // The parent may pass a fresh object each render; reading through a ref keeps effects from refiring.
  const apiRef = useRef(api);
  apiRef.current = api;
  const [query, setQuery] = useState("");
  const [day, setDay] = useState("");
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [list, setList] = useState<{ items: Entry[]; failed: number } | null>(null);
  const [listState, setListState] = useState<"loading" | "ready" | "error">("loading");
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState("");
  const scope = useInsight((...args) => apiRef.current.analyze(...args));

  useEffect(() => {
    if (!active) return;
    let live = true;
    setListState("loading");
    const timer = setTimeout(() => {
      apiRef.current.list(query.trim()).then(
        (result) => { if (live) { setList(result); setListState("ready"); } },
        () => { if (live) setListState("error"); });
    }, query.trim() ? SEARCH_DELAY_MS : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [query, reload, active]);

  const items = useMemo(() => sortEntries(list?.items ?? [])
    .filter((entry) => (!day || dayKey(entry.savedAt) === day) && (!bookmarkedOnly || entry.bookmarks > 0)),
  [list, day, bookmarkedOnly]);
  const groups = useMemo(() => groupByDay(items), [items]);
  const { ids: scopeIds, total } = insightScope(items);
  const scopeKey = `${query.trim()}|${day}|${bookmarkedOnly}|${scopeIds.join(",")}`;
  const dayName = day && dayLabel(day);
  const scopeName = day ? `from ${/^(Today|Yesterday)$/.test(dayName) ? dayName.toLowerCase() : dayName}`
    : query.trim() ? "matching the search" : "in the list";

  function open(id: string) {
    if (id === selected) return;
    if (dirty) { setNotice("Save or discard your changes first."); return; }
    setNotice("");
    setSelected(id);
  }

  return (
    <section className="iwk-history" hidden={!active} aria-label="Transcript history" data-open={selected !== null}>
      <aside className="iwk-history-list" aria-label="Saved conversations">
        <div className="iwk-history-filters">
          <input type="search" maxLength={512} aria-label="Search all transcripts" placeholder="Search all transcripts" value={query}
            onChange={(event) => setQuery(event.target.value)} />
          <div className="iwk-history-filter-row">
            <label className="iwk-history-day">
              <span>Day</span>
              <input type="date" value={day} onChange={(event) => setDay(event.target.value)} />
            </label>
            {day && <button type="button" onClick={() => setDay("")}>All days</button>}
            <button type="button" aria-pressed={bookmarkedOnly} onClick={() => setBookmarkedOnly(!bookmarkedOnly)}>Bookmarked</button>
          </div>
          <p className="iwk-history-meta" role="status">
            {listState === "error" ? "History could not be loaded."
              : listState === "loading" && !list ? "Loading history…"
                : `${plural(items.length, "transcript")}${listState === "loading" ? " · updating…" : ""}`}
            {list && list.failed > 0 && ` · ${plural(list.failed, "file")} could not be read`}
            {listState === "error" && <button type="button" className="iwk-link" onClick={() => setReload(reload + 1)}>Retry</button>}
          </p>
        </div>

        <div className="iwk-history-scroll">
          {groups.length ? groups.map((group) => (
            <section key={group.day} className="iwk-history-day-group" aria-label={dayLabel(group.day)}>
              <h3>{dayLabel(group.day)}</h3>
              <ul>
                {group.entries.map((entry) => (
                  <li key={entry.id}>
                    <button type="button" className="iwk-history-item" aria-current={entry.id === selected || undefined}
                      onClick={() => open(entry.id)}>
                      <span className="iwk-history-item-meta">
                        <time dateTime={entry.savedAt}>{savedTime(entry.savedAt)}</time>
                        {[durationLabel(entry.durationMs), entry.languages.map(languageName).join(", "),
                          plural(entry.count, "caption")].filter(Boolean).map((text) => <span key={text}>{text}</span>)}
                        {entry.conversation && <span className="iwk-badge">Edited copy</span>}
                        {entry.bookmarks > 0 && <span className="iwk-badge">{plural(entry.bookmarks, "bookmark")}</span>}
                        {entry.partial && <span className="iwk-badge" data-tone="warn">Partial</span>}
                      </span>
                      <span className="iwk-history-preview" dir="auto">{entry.preview || "No preview"}</span>
                      {entry.speakers.length > 0 && <span className="iwk-history-speakers">{entry.speakers.join(", ")}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )) : list && (
            <div className="iwk-empty">
              <span className="iwk-empty-mark" aria-hidden="true"><i /><i /><i /></span>
              <p>{query.trim() || day || bookmarkedOnly ? "No matching conversations" : "No saved conversations yet"}</p>
              {!query.trim() && !day && !bookmarkedOnly && <span>Saved transcripts appear here.</span>}
            </div>
          )}
        </div>

        {analysisReady && <section className="iwk-history-insights" aria-label="Insights across conversations">
          <p className="iwk-history-meta">
            {total > MAX_INSIGHT_SESSIONS ? `Insights use the ${MAX_INSIGHT_SESSIONS} newest of ${total} conversations ${scopeName}.`
              : `Insights use ${plural(total, "conversation")} ${scopeName}.`}
          </p>
          <div className="iwk-history-actions">
            <button type="button" disabled={listState !== "ready" || !day || !scopeIds.length || scope.insight?.busy}
              title={day ? undefined : "Pick a day first"}
              onClick={() => void scope.start(scopeKey, `Digest · ${dayLabel(day)}`, scopeIds, "digest")}>Daily digest</button>
          </div>
          <AskForm label="Ask across conversations" disabled={listState !== "ready" || !scopeIds.length || Boolean(scope.insight?.busy)}
            ask={(question) => void scope.start(scopeKey, `Answer · ${question}`, scopeIds, "ask", question)} />
          <InsightOutput insight={scope.insight} scopeKey={scopeKey} reset={scope.reset} />
        </section>}
      </aside>

      <div className="iwk-history-reader">
        <div className="iwk-notice" role="status">{notice}</div>
        {selected ? <Reader analysisReady={analysisReady} key={selected} id={selected} api={apiRef} setDirty={setDirty}
          close={() => { if (dirty) setNotice("Save or discard your changes first."); else setSelected(null); }}
          saved={(doc) => {
            setDirty(false);
            setNotice("Saved as a new copy. The earlier version is still in history.");
            setSelected(doc.entry.id);
            setReload((count) => count + 1);
          }} /> : (
          <div className="iwk-empty iwk-history-placeholder">
            <span className="iwk-empty-mark" aria-hidden="true"><i /><i /><i /></span>
            <p>Pick a conversation</p>
            <span>Read, search, bookmark and correct a saved transcript.</span>
          </div>
        )}
      </div>
    </section>
  );
}

function Reader({ id, api, setDirty, close, saved, analysisReady }: {
  analysisReady: boolean;
  id: string; api: { current: HistoryApi }; setDirty: (dirty: boolean) => void; close: () => void; saved: (doc: Doc) => void;
}) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [edits, setEdits] = useState<Edits>({});
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState("");
  const [bookmarksOnly, setBookmarksOnly] = useState(false);
  const [view, setView] = useState<CaptionView>("bilingual");
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const insights = useInsight((...args) => api.current.analyze(...args));

  useEffect(() => {
    let live = true;
    setFailed(false);
    api.current.read(id).then((next) => {
      if (!live) return;
      setDoc(next);
      setEdits((previous) => keepEdits(next.rows, previous));
      if (matchMedia("(max-width: 48rem)").matches) heading.current?.focus();
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, id, attempt]);

  const changes = Object.keys(edits).length;
  useEffect(() => setDirty(changes > 0), [changes, setDirty]);
  useEffect(() => () => setDirty(false), [setDirty]);

  const rows = useMemo(() => applyEdits(doc?.rows ?? [], edits), [doc, edits]);
  const speakers = useMemo(() => speakerCounts(rows), [rows]);
  const needle = search.trim().toLocaleLowerCase();
  const shown = rows.filter((row) => (!bookmarksOnly || row.bookmarked) && (!needle || matchesCaption(row, needle)))
    .sort((a, b) => a.startMs - b.startMs);
  const readOnly = !doc || doc.legacy || saving;
  const docKey = doc ? `${doc.entry.id}@${doc.revision}` : "";
  const original = (rowId: string) => doc!.rows.find((row) => row.id === rowId)!;

  async function save() {
    if (!doc) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      const next = await api.current.revise(doc.entry.id, doc.revision, Object.values(edits));
      setEdits({});
      setDoc(next);
      saved(next);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  if (!doc) {
    return (
      <div className="iwk-empty" role={failed ? "alert" : "status"}>
        <p>{failed ? "This transcript could not be opened." : "Opening transcript…"}</p>
        {failed && <div className="iwk-history-actions">
          <button type="button" onClick={() => setAttempt(attempt + 1)}>Retry</button>
          <button type="button" onClick={close}>Back</button>
        </div>}
      </div>
    );
  }

  return (
    <article className="iwk-reader" aria-labelledby="iwk-reader-title">
      <header className="iwk-reader-header">
        <button type="button" className="iwk-history-back" onClick={close}>‹ All conversations</button>
        <h2 id="iwk-reader-title" ref={heading} tabIndex={-1}>{savedDate(doc.entry.savedAt)}</h2>
        <p className="iwk-history-meta">
          {[durationLabel(doc.entry.durationMs), doc.entry.languages.map(languageName).join(", "),
            plural(doc.rows.length, "caption"), doc.entry.speakers.join(", ")].filter(Boolean).join(" · ")}
        </p>
        {doc.legacy && <p className="iwk-reader-flag">Older format, read only. Corrections and bookmarks are off.</p>}
        {doc.entry.partial && <p className="iwk-reader-flag" data-tone="warn">Partial transcript. Some text may be missing.</p>}
      </header>

      <div className="iwk-transcript-header">
        <div className="iwk-transcript-tools">
          <input type="search" aria-label="Search this transcript" placeholder="Search this transcript" value={search}
            onChange={(event) => setSearch(event.target.value)} />
          <button type="button" aria-pressed={bookmarksOnly} onClick={() => setBookmarksOnly(!bookmarksOnly)}>Bookmarks</button>
          <select aria-label="Caption view" value={view} onChange={(event) => setView(event.target.value as CaptionView)}>
            {Object.entries(captionViews).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
          {!doc.legacy && <button type="button" aria-pressed={editing} onClick={() => setEditing(!editing)}>Correct</button>}
        </div>
      </div>

      {analysisReady && <section className="iwk-reader-insights" aria-label="Insights for this conversation">
        <div className="iwk-history-actions">
          {Object.entries(docModes).map(([mode, label]) => (
            <button key={mode} type="button" disabled={insights.insight?.busy}
              onClick={() => void insights.start(docKey, label, [doc.entry.id], mode as InsightMode)}>{label}</button>
          ))}
          <AskForm label="Ask about this conversation" disabled={Boolean(insights.insight?.busy)}
            ask={(question) => void insights.start(docKey, `Answer · ${question}`, [doc.entry.id], "ask", question)} />
        </div>
        {changes > 0 && insights.insight && <p className="iwk-insight-note">Insights read the saved version, without unsaved changes.</p>}
        <InsightOutput insight={insights.insight} scopeKey={docKey} reset={insights.reset} />
      </section>}

      {editing && !doc.legacy && speakers.length > 0 && (
        <SpeakerMerge speakers={speakers} disabled={readOnly}
          rename={(from, to) => setEdits(renameSpeaker(doc.rows, edits, from, to))} />
      )}

      <datalist id="iwk-history-speakers">{speakers.map(([name]) => <option key={name} value={name} />)}</datalist>
      <div className="iwk-scroll iwk-reader-scroll">
        {shown.length ? <ol className="iwk-rows">
          {shown.map((row) => (
            <li className="iwk-row" key={row.id} data-edited={Boolean(edits[row.id])}>
              <time className="iwk-time">{timecode(row.startMs)}</time>
              {editing && !doc.legacy ? (
                <RowEditor row={row} disabled={readOnly} change={(patch) => setEdits(setEdit(edits, original(row.id), patch))} />
              ) : (
                <div className="iwk-caption">
                  <div className="iwk-caption-meta">
                    {row.speaker && <span className="iwk-speaker" data-color={speakerColor(row.speaker)}>{row.speaker}</span>}
                    <span>{languageName(row.language)}</span>
                    {reviewLabel(row) && <span className="iwk-review" title="Based on the English decoder’s token score. Check names, times and numbers against the original.">{reviewLabel(row)}</span>}
                    {row.originalSkipped && <span>Original skipped</span>}
                    {edits[row.id] && <span>Edited</span>}
                  </div>
                  {captionLines(row, view).map(({ text, language }, index) => text && (
                    <p key={index} className={index === 0 ? undefined : "iwk-original"} dir="auto" lang={language}>{text}</p>
                  ))}
                </div>
              )}
              <button className="iwk-bookmark" type="button" disabled={readOnly}
                aria-label={`Bookmark caption at ${timecode(row.startMs)}`} aria-pressed={row.bookmarked}
                title={doc.legacy ? "Older transcripts are read only" : row.bookmarked ? "Remove bookmark" : "Bookmark caption"}
                onClick={() => setEdits(setEdit(edits, original(row.id), { bookmarked: !row.bookmarked }))}>
                <span aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol> : (
          <div className="iwk-empty"><p>{needle ? "No matching captions" : bookmarksOnly ? "No bookmarked captions" : "No captions"}</p></div>
        )}
      </div>

      {!doc.legacy && (
        <footer className="iwk-export iwk-reader-save" data-visible={changes > 0 || saveFailed}>
          <span className="iwk-export-note" role="status">
            {saveFailed ? "Not saved. It may have changed since you opened it. Reload keeps your changes where the rows still exist."
              : changes > 0 ? `${plural(changes, "unsaved change")}. Saving keeps both copies.` : ""}
          </span>
          <div className="iwk-export-actions">
            {saveFailed && <button type="button" onClick={() => { setSaveFailed(false); setAttempt(attempt + 1); }}>Reload</button>}
            <button type="button" disabled={!changes || saving} onClick={() => { setEdits({}); setSaveFailed(false); }}>Discard</button>
            <button type="button" className="iwk-primary" disabled={!changes || saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save as new copy"}
            </button>
          </div>
        </footer>
      )}
    </article>
  );
}

function RowEditor({ row, disabled, change }: { row: Row; disabled: boolean; change: (patch: Omit<Edit, "id">) => void }) {
  const at = timecode(row.startMs);
  return (
    <div className="iwk-caption iwk-row-editor">
      <label>
        <span>Speaker</span>
        <input list="iwk-history-speakers" value={row.speaker ?? ""} maxLength={MAX_SPEAKER_NAME} disabled={disabled}
          placeholder="No speaker" aria-label={`Speaker at ${at}`} onChange={(event) => change({ speaker: event.target.value })} />
      </label>
      <label>
        <span>English</span>
        <textarea maxLength={8192} value={row.english} disabled={disabled} rows={2} dir="auto" lang="en" aria-label={`English at ${at}`}
          onChange={(event) => change({ english: event.target.value })} />
      </label>
      <label>
        <span>{languageName(row.language)}</span>
                    {reviewLabel(row) && <span className="iwk-review" title="Based on the English decoder’s token score. Check names, times and numbers against the original.">{reviewLabel(row)}</span>}
                    {row.originalSkipped && <span>Original skipped</span>}
        <textarea maxLength={8192} value={row.original} disabled={disabled} rows={2} dir="auto" lang={row.language} aria-label={`Original at ${at}`}
          onChange={(event) => change({ original: event.target.value })} />
      </label>
    </div>
  );
}

function SpeakerMerge({ speakers, disabled, rename }: {
  speakers: [string, number][]; disabled: boolean; rename: (from: string, to: string) => void;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const source = speakers.some(([name]) => name === from) ? from : speakers[0][0];
  const target = to.trim();
  return (
    <form className="iwk-speaker-merge" aria-label="Rename or merge a speaker everywhere"
      onSubmit={(event) => { event.preventDefault(); rename(source, target); setTo(""); }}>
      <label>
        <span>Every line by</span>
        <select value={source} disabled={disabled} onChange={(event) => setFrom(event.target.value)}>
          {speakers.map(([name, count]) => <option key={name} value={name}>{name} ({count})</option>)}
        </select>
      </label>
      <label>
        <span>becomes</span>
        <input list="iwk-history-speakers" value={to} maxLength={MAX_SPEAKER_NAME} disabled={disabled}
          placeholder="Name, or an existing speaker to merge" onChange={(event) => setTo(event.target.value)} />
      </label>
      <button type="submit" disabled={disabled || target === source}>{target ? "Apply" : "Clear speaker"}</button>
    </form>
  );
}
