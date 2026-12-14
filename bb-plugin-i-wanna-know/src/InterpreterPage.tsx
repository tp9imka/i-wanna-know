import { experimental_copyToClipboard, experimental_saveFile } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { reviewLabel, captionLines, captionViews, matchesCaption, speakerLabel, visibleSegments, type CaptionView } from "./captions.ts";
import { History, type HistoryApi } from "./History.tsx";
import { formats, timecode, type Format } from "./export.ts";
import { defaults, languageName, languages, MAX_SPEAKER_NAME, type Command, type Options, type Reply, type Snapshot } from "./protocol.ts";

const statusLabels = {
  idle: "Ready",
  starting: "Starting",
  listening: "Listening",
  paused: "Paused",
  stopped: "Stopped",
  error: "Needs attention",
};

const pendingLabels = { start: "Starting…", stop: "Stopping…", pause: "Pausing…", resume: "Resuming…", clear: "Clearing…" };

function Switch({ children, checked, disabled, onChange }: {
  children: ReactNode; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <label className="iwk-switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="iwk-switch-track" aria-hidden="true" />
      {children}
    </label>
  );
}

function CaptureShortcut() {
  return <kbd title="Option + Shift + K starts or stops capture globally" aria-hidden="true">⌥⇧K</kbd>;
}

function speakerColor(speaker: string) {
  let color = 0;
  for (const char of speaker) color = (color * 31 + char.codePointAt(0)!) % 6;
  return color;
}

type Props = {
  snapshot?: Snapshot;
  connectionError: boolean;
  send(command: Command): Promise<Reply>;
  save(generation: number): Promise<Reply>;
  api: HistoryApi;
  catchUp(generation: number): Promise<string>;
  fullExport(generation: number, format: Format, view: CaptionView, hideEnglish: boolean): Promise<string>;
  reconnect(): Promise<Reply>;
};

export function InterpreterPage({ snapshot, connectionError, send, save, reconnect, api, catchUp, fullExport }: Props) {
  const [history, setHistory] = useState(false);
  const [visited, setVisited] = useState(false);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<CaptionView>("bilingual");
  const [format, setFormat] = useState<Format>("md");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const options = snapshot?.options ?? defaults;
  const segments = useMemo(() => visibleSegments(snapshot?.segments ?? [], options.hideEnglish),
    [snapshot?.segments, options.hideEnglish]);
  const finalized = !snapshot?.finishing && (snapshot?.omitted || segments.some(row => row.final));
  const active = snapshot?.status === "starting" || snapshot?.status === "listening" || snapshot?.status === "paused";
  const ready = snapshot?.ready === true && !connectionError;
  const pending = snapshot?.pending;
  const disabled = !ready || busy;
  const sessionLocked = disabled || active || Boolean(pending);
  const status = connectionError ? (snapshot ? "Disconnected" : "Unavailable")
    : snapshot?.finishing ? "Finishing last words…"
    : pending ? pendingLabels[pending]
      : !snapshot || (!ready && snapshot.status !== "error") ? "Connecting"
        : statusLabels[snapshot.status];
  const statusMessage = connectionError ? (snapshot ? "Showing the last available transcript." : "BB could not read the interpreter state.")
    : snapshot?.message ?? (snapshot?.status === "error" ? "The native helper reported an error." : "");

  async function run(action: () => Promise<Reply>) {
    setBusy(true);
    setNotice("");
    try {
      const reply = await action();
      if (reply.message) setNotice(reply.message);
      else if (!reply.ok) setNotice("The action could not be completed.");
    } catch {
      setNotice("BB could not send the command.");
    } finally {
      setBusy(false);
    }
  }

  const execute = (command: Command) => void run(() => send(command));

  async function renameSpeaker(speaker: string, name: string) {
    let renamed = false;
    await run(async () => {
      const reply = await send({ cmd: "renameSpeaker", speaker, name, generation: snapshot?.generation ?? 0 });
      renamed = reply.ok;
      return reply;
    });
    return renamed;
  }

  async function exportRows(copy: boolean) {
    try {
      const output = await fullExport(snapshot!.generation, format, view, options.hideEnglish);
      if (!output.trim() || ["# I wanna know", "WEBVTT", "[]"].includes(output.trim())) { setNotice("No finished captions match this view."); return; }
      if (copy) {
        const copied = await experimental_copyToClipboard({ text: output });
        setNotice(copied ? `Copied as ${formats[format]}.` : "Clipboard access is unavailable.");
        return;
      }
      const type = format === "json" ? "application/json" : format === "vtt" ? "text/vtt" : "text/plain";
      const outcome = await experimental_saveFile({
        fileName: `i-wanna-know.${format}`,
        blob: new Blob([output], { type: `${type};charset=utf-8` }),
      });
      setNotice(outcome === "started" ? `Download started as ${formats[format]}.` : "The download could not be started.");
    } catch {
      setNotice(copy ? "Clipboard access is unavailable." : "The download could not be started.");
    }
  }

  return (
    <main className="iwk" aria-label="I wanna know">
      <div className="iwk-shell">
        <header className="iwk-header">
          <div className="iwk-header-title">
            <span className="iwk-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
            <h1>I wanna know</h1>
          </div>
          <nav className="iwk-tabs" aria-label="Interpreter views">
            <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>Live</button>
            <button type="button" aria-pressed={history} onClick={() => { setVisited(true); setHistory(true); }}>History</button>
          </nav>
          <div className="iwk-status" data-active={ready && snapshot?.status === "listening"}
            data-error={connectionError || snapshot?.status === "error"} role="status">
            <span aria-hidden="true" />
            {status}
          </div>
        </header>

        {visited && <History api={api} active={history} analysisReady={Boolean(snapshot?.analysisReady)} />}
        <div hidden={history} className="iwk-live">
        <section className="iwk-controls" aria-label="Interpreter controls">
          <div className="iwk-control-row">
            <div className="iwk-session-actions">
              {active || pending === "start" ? <>
                <button className="iwk-primary" type="button" disabled={disabled || Boolean(pending) || snapshot?.status === "starting"}
                  onClick={() => execute({ cmd: snapshot?.status === "paused" ? "resume" : "pause" })}>
                  {snapshot?.status === "paused" ? "Resume" : "Pause"}
                </button>
                <button type="button" disabled={disabled || pending === "stop"}
                  aria-keyshortcuts="Alt+Shift+K" onClick={() => execute({ cmd: "stop" })}>Stop <CaptureShortcut /></button>
              </> : snapshot?.status === "error" && !ready ? (
                <button className="iwk-primary" type="button" disabled={busy || connectionError}
                  onClick={() => void run(reconnect)}>Retry helper</button>
              ) : (
                <button className="iwk-primary" type="button" disabled={disabled || Boolean(pending) || snapshot?.finishing}
                  aria-keyshortcuts="Alt+Shift+K" onClick={() => execute({ cmd: "start", ...options })}>
                  <span className="iwk-record-mark" aria-hidden="true" />
                  {snapshot?.status === "stopped" || segments.length ? "Start new session" : "Start listening"}
                  <CaptureShortcut />
                </button>
              )}
              <button type="button" disabled={disabled} onClick={() => execute({ cmd: "toggleOverlay" })}>
                Compact
              </button>
            </div>
            <label className="iwk-language">
              Language
              <select value={options.language} disabled={sessionLocked}
                onChange={(event) => execute({ cmd: "configure", language: event.target.value as Options["language"] })}>
                {Object.entries(languages).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </label>
          </div>
          <div className="iwk-control-row iwk-preferences">
            <div className="iwk-switches">
              <Switch checked={options.hideEnglish} disabled={disabled}
                onChange={(hideEnglish) => execute({ cmd: "configure", hideEnglish })}>Hide English-only speech</Switch>
              <Switch checked={options.speakers} disabled={sessionLocked}
                onChange={(speakers) => execute({ cmd: "configure", speakers })}>Speakers</Switch>
              <Switch checked={Boolean(options.lowPower)} disabled={sessionLocked}
                onChange={lowPower => execute({ cmd: "configure", lowPower })}>Low power</Switch>
              <select aria-label="Caption view" value={view} onChange={(event) => setView(event.target.value as CaptionView)}>
                {Object.entries(captionViews).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
            </div>
            {snapshot?.autoSave && <span className="iwk-updated">Autosave on stop</span>}
            {snapshot?.updatedAt != null && <span className="iwk-updated">
              As of <time dateTime={new Date(snapshot.updatedAt).toISOString()}>{new Date(snapshot.updatedAt).toLocaleTimeString()}</time>
            </span>}
          </div>
          {options.lowPower && <p className="iwk-power">English first. Original text may be skipped when the engine falls behind.</p>}
          <details className="iwk-settings" onToggle={e => { if (e.currentTarget.open && ready) execute({ cmd: "devices" }); }}>
            <summary>Microphone, vocabulary and compact captions</summary>
            <div className="iwk-fields">
              <label>Microphone
                <select value={options.deviceId ?? ""} disabled={disabled || Boolean(pending)}
                  onChange={e => execute({ cmd: "configure", deviceId: e.target.value })}>
                  <option value="">System default</option>
                  {options.deviceId && !snapshot?.devices?.some(d => d.id === options.deviceId) &&
                    <option value={options.deviceId}>Selected microphone unavailable</option>}
                  {snapshot?.devices?.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </label>
              <label>Names and terms
                <input key={options.vocabulary} type="text" defaultValue={options.vocabulary ?? ""} maxLength={256}
                  placeholder="Separate with commas" disabled={sessionLocked}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  onBlur={e => { if (e.target.value !== (options.vocabulary ?? "")) execute({ cmd: "configure", vocabulary: e.target.value }); }} />
              </label>
              <label>Text size
                <select value={options.overlayFont ?? 22} disabled={disabled}
                  onChange={e => execute({ cmd: "configure", overlayFont: Number(e.target.value) })}>
                  {[14, 16, 18, 20, 22, 24, 28, 32].map(n => <option key={n} value={n}>{n} pt</option>)}
                </select>
              </label>
              <label>Opacity
                <select value={options.overlayOpacity ?? .92} disabled={disabled}
                  onChange={e => execute({ cmd: "configure", overlayOpacity: Number(e.target.value) })}>
                  {[.5, .65, .8, .92, 1].map(n => <option key={n} value={n}>{Math.round(n * 100)}%</option>)}
                </select>
              </label>
              <label>Captions
                <select value={options.overlayLines ?? 3} disabled={disabled}
                  onChange={e => execute({ cmd: "configure", overlayLines: Number(e.target.value) })}>
                  {[1, 2, 3, 4, 5, 6].map(n => <option key={n}>{n}</option>)}
                </select>
              </label>
            </div>
          </details>
        </section>

        <div className="iwk-notice" role="status">{[statusMessage, snapshot?.archiveMessage, notice].filter(Boolean).join(" ")}</div>

        <section className="iwk-transcript" aria-label="Transcript">
          <Transcript key={snapshot?.generation ?? 0} segments={snapshot?.segments ?? []} status={snapshot?.status}
            hideEnglish={options.hideEnglish} view={view} query={query} setQuery={setQuery}
            catchUp={snapshot?.analysisReady ? () => catchUp(snapshot.generation) : undefined}
            bookmarks={new Set(snapshot?.bookmarks)}
            bookmark={(id, marked) => execute({ cmd: "bookmark", id, marked, generation: snapshot!.generation })}
            names={snapshot?.speakerNames ?? {}} busy={busy} renameSpeaker={renameSpeaker} />
          <footer className="iwk-export">
            <span className="iwk-export-note">{snapshot?.omitted && "Showing recent captions. Save and export include earlier captions."}</span>
            <div className="iwk-export-actions">
              <select aria-label="Export format" disabled={!finalized} value={format}
                onChange={(event) => setFormat(event.target.value as Format)}>
                {Object.entries(formats).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </select>
              <button type="button" disabled={!finalized} onClick={() => void exportRows(true)}>Copy</button>
              <button type="button" disabled={!finalized} onClick={() => void exportRows(false)}>Export</button>
              {snapshot && !active && snapshot.segments.length > 0 && (
                <button type="button" title="Save all finished captions, including hidden English, to ~/I wanna know/Transcripts"
                  disabled={busy || connectionError || Boolean(pending) || snapshot.finishing || !snapshot.segments.some(row => row.final)}
                  onClick={() => void run(() => save(snapshot.generation))}>
                  {snapshot.partial ? "Save partial transcript" : "Save full transcript"}
                </button>
              )}
              <button className="iwk-clear" type="button" disabled={sessionLocked || snapshot?.finishing || !snapshot?.segments.length}
                onClick={() => execute({ cmd: "clear" })}>Clear</button>
            </div>
          </footer>
        </section>
        </div>
      </div>
    </main>
  );
}

function Transcript({ segments, hideEnglish, view, query, setQuery, status, names, busy, renameSpeaker, bookmarks, bookmark, catchUp }: {
  catchUp?: () => Promise<string>;
  bookmarks: Set<string>; bookmark: (id: string, marked: boolean) => void;
  segments: Snapshot["segments"]; hideEnglish: boolean; view: CaptionView; query: string; setQuery: (query: string) => void; status: Snapshot["status"] | undefined;
  names: Snapshot["speakerNames"]; busy: boolean; renameSpeaker: (speaker: string, name: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<{ row: string; speaker: string; name: string } | null>(null);
  const [recap, setRecap] = useState("");
  const [thinking, setThinking] = useState(false);
  async function recapRecent() {
    setThinking(true);
    try { if (catchUp) setRecap(await catchUp()); }
    catch { setRecap("Local analysis could not finish."); }
    finally { setThinking(false); }
  }
  const [bookmarksOnly, setBookmarksOnly] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const search = query.trim().toLocaleLowerCase();
  const rows = visibleSegments(segments, hideEnglish).filter((row) => {
    if (bookmarksOnly && !bookmarks.has(row.id)) return false;
    return !search || matchesCaption(row, search, names);
  }).sort((a, b) => a.startMs - b.startMs);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (node && follow.current && !search && !bookmarksOnly) node.scrollTop = node.scrollHeight;
  }, [segments, search, bookmarksOnly]);

  return (
    <>
      <header className="iwk-transcript-header">
        <h2>Transcript</h2>
        <div className="iwk-transcript-tools">
          <input type="search" aria-label="Search transcript" placeholder="Search transcript" value={query}
            onChange={(event) => setQuery(event.target.value)} />
          {catchUp && segments.some(row => row.final) && <button type="button" disabled={thinking} onClick={() => void recapRecent()}
            title="Summarize the last three minutes of finished captions on this Mac">{thinking ? "Thinking…" : "Catch me up"}</button>}
          <button type="button" aria-pressed={bookmarksOnly} onClick={() => setBookmarksOnly(!bookmarksOnly)}>Bookmarks</button>
        </div>
      </header>
      {recap && <section className="iwk-insight" aria-label="Recent conversation">
        <header><h3>Last three minutes of captions</h3><button type="button" onClick={() => setRecap("")}>Dismiss</button></header>
        <p className="iwk-insight-text">{recap}</p>
      </section>}
      <div className="iwk-scroll" ref={scroller} onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        follow.current = scrollHeight - scrollTop - clientHeight < 40;
      }}>
        {rows.length ? <ol className="iwk-rows">
          {rows.map((row) => (
            <li className="iwk-row" key={row.id} data-draft={!row.final}>
              <time className="iwk-time">{timecode(row.startMs)}</time>
              <div className="iwk-caption">
                <div className="iwk-caption-meta">
                  {row.speaker && (editing?.row === row.id
                    ? <SpeakerEditor speaker={row.speaker} renamed={Object.hasOwn(names, row.speaker)} busy={busy}
                      name={editing.name} setName={(name) => setEditing({ ...editing, name })} cancel={() => setEditing(null)}
                      save={async (name) => { if (await renameSpeaker(editing.speaker, name)) setEditing(null); }} />
                    : <button type="button" className="iwk-speaker" data-color={speakerColor(row.speaker)}
                      aria-label={`Speaker ${speakerLabel(row, names)}. Rename`} title={`Rename ${row.speaker}`}
                      onClick={() => setEditing({ row: row.id, speaker: row.speaker!, name: speakerLabel(row, names)! })}>
                      {speakerLabel(row, names)}
                    </button>)}
                  <span>{languageName(row.language)}</span>
                    {reviewLabel(row) && <span className="iwk-review" title="Based on the English decoder’s token score. Check names, times and numbers against the original.">{reviewLabel(row)}</span>}
                    {row.originalSkipped && <span>Original skipped</span>}
                  {!row.final && <span>Live</span>}
                </div>
                {captionLines(row, view).map(({ text, language }, index) => text && (
                  <p key={index} className={index === 0 ? undefined : "iwk-original"} dir="auto" lang={language}>{text}</p>
                ))}
              </div>
              <button className="iwk-bookmark" type="button" aria-label={`Bookmark caption at ${timecode(row.startMs)}`}
                title={bookmarks.has(row.id) ? "Remove bookmark" : "Bookmark caption"} aria-pressed={bookmarks.has(row.id)}
                onClick={() => bookmark(row.id, !bookmarks.has(row.id))}><span aria-hidden="true" /></button>
            </li>
          ))}
        </ol> : (
          <div className="iwk-empty">
            <span className="iwk-empty-mark" aria-hidden="true"><i /><i /><i /></span>
            <p>{search ? "No matching captions" : bookmarksOnly ? "No bookmarked captions"
              : status === "listening" ? "Listening for speech" : "No captions yet"}</p>
            {!search && !bookmarksOnly && (status === "idle" || status === "stopped") && <span>Start listening to see captions here.</span>}
          </div>
        )}
      </div>
    </>
  );
}

function SpeakerEditor({ speaker, renamed, busy, name, setName, cancel, save }: {
  speaker: string; renamed: boolean; busy: boolean; name: string;
  setName: (name: string) => void; cancel: () => void; save: (name: string) => Promise<void>;
}) {
  return (
    <form className="iwk-speaker-editor" onSubmit={(event) => { event.preventDefault(); void save(name); }}
      onKeyDown={(event) => { if (event.key === "Escape") cancel(); }}>
      <input aria-label={`Name for ${speaker}, this session only`} value={name} maxLength={MAX_SPEAKER_NAME} autoFocus
        onChange={(event) => setName(event.target.value)} />
      <button type="submit" disabled={busy}>Save</button>
      {renamed && <button type="button" disabled={busy} onClick={() => void save("")}>Restore {speaker}</button>}
      <button type="button" onClick={cancel}>Cancel</button>
    </form>
  );
}
