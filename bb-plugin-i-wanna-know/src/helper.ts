import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { cleanSpeakerName, defaults, eventSchema, MAX_NAMED_SPEAKERS, type Command, type Pending, type Reply, type Segment, type Snapshot, type Status, type WireCommand } from "./protocol.ts";

export type SpawnHelper = (path: string) => ChildProcessByStdio<Writable, Readable, Readable>;
const MAX_LINE = 64 * 1024;
const MAX_TRANSCRIPT_CHARS = 128 * 1024;
const MAX_SEGMENTS = 1000;
const REFRESH_MS = 150;
const RESPONSE_MS = 8_000;
const QUIT_MS = 1_500;
const acceptedStates: Record<Exclude<Pending, "clear">, readonly Status[]> = {
  start: ["starting", "listening"],
  stop: ["stopped", "idle"],
  pause: ["paused"],
  resume: ["starting", "listening"],
};

export class Interpreter {
  private child: ReturnType<SpawnHelper> | null = null;
  private closed: Promise<void> = Promise.resolve();
  private shutdown: Promise<void> | null = null;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private responseTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private failed = false;
  private transcript = new Map<string, { segment: Segment; size: number }>();
  private transcriptSize = 0;
  // Only the rolling view is sent on every update. Save and export use the session.
  private session = new Map<string, Segment>();
  private incomplete = new Set<string>();
  private bookmarks = new Set<string>();
  private saving = new Set<Promise<void>>();
  private speakerNames = new Map<string, string>();
  private nativeEpoch = 0;
  private state: Omit<Snapshot, "segments" | "speakerNames"> = {
    status: "idle", ready: false, updatedAt: null, pending: null,
    options: { ...defaults }, generation: 0, omitted: false,
  };

  constructor(
    private readonly path: string,
    private readonly spawn: SpawnHelper,
    private readonly onChange: () => void,
    private readonly autoSave?: (session: Snapshot) => Promise<Reply>,
  ) {}

  snapshot(): Snapshot {
    return {
      ...this.state, autoSave: Boolean(this.autoSave),
      partial: this.incomplete.size > 0 || this.state.status === "error",
      bookmarks: [...this.bookmarks].filter(id => this.transcript.has(id)),
      segments: Array.from(this.transcript.values(), ({ segment }) => segment),
      speakerNames: Object.fromEntries(this.speakerNames),
    };
  }

  complete(): Snapshot {
    return { ...this.snapshot(), segments: [...this.session.values()], bookmarks: [...this.bookmarks], omitted: false };
  }

  private inSession() {
    return this.state.finishing || ["starting", "listening", "paused"].includes(this.state.status);
  }

  private saveOnStop(interrupted = false) {
    if (!this.autoSave || !this.session.size) return;
    const session = this.complete();
    if (interrupted) Object.assign(session, { status: "error", pending: null, finishing: false });
    this.update({ archiveMessage: "Saving transcript…" });
    const task = this.autoSave(session).catch(() => ({ message: "Autosave failed. Save manually." }))
      .then(reply => {
        if (!this.disposed && this.state.generation === session.generation) this.update({ archiveMessage: reply.message });
      });
    this.saving.add(task);
    void task.finally(() => this.saving.delete(task));
  }

  launch(): Reply {
    if (this.disposed) return { ok: false, message: "The interpreter has been closed." };
    if (this.child) return this.failed ? { ok: false, message: "The previous helper is still closing." } : { ok: true };

    this.failed = false;
    this.nativeEpoch = 0;
    this.update({ status: "idle", ready: false, message: undefined });
    try {
      const child = this.spawn(this.path);
      this.child = child;
      this.closed = new Promise((resolve) => {
        child.once("close", (code, signal) => {
          this.child = null;
          this.resetResponseTimer();
          if (!this.failed && !this.disposed) {
            this.fail(`The native helper exited (${signal ?? code ?? "unknown reason"}).`);
          }
          resolve();
        });
      });

      const failLaunch = (error: NodeJS.ErrnoException) => {
        this.fail(error.code === "ENOENT" || error.code === "EACCES"
          ? "The native helper is missing or cannot be executed. Build it or set the Native helper path in plugin settings."
          : "The native helper could not be started.");
      };
      child.on("error", failLaunch);
      child.stdin.on("error", () => this.fail("The native helper stopped accepting commands."));
      child.stdout.on("error", () => this.fail("The native helper output could not be read."));
      child.stderr.on("error", () => {});
      child.stderr.resume();

      let partial = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (this.failed || this.disposed) return;
        let offset = 0;
        let newline = chunk.indexOf("\n", offset);
        while (newline !== -1) {
          if (partial.length + newline - offset > MAX_LINE) {
            this.fail("The native helper sent an oversized message.");
            return;
          }
          this.receive(partial + chunk.slice(offset, newline));
          if (this.failed || this.disposed) return;
          partial = "";
          offset = newline + 1;
          newline = chunk.indexOf("\n", offset);
        }
        if (partial.length + chunk.length - offset > MAX_LINE) {
          this.fail("The native helper sent an oversized message.");
          return;
        }
        partial += chunk.slice(offset);
      });

      this.expectResponse("The native helper did not report its initial state.");
      return { ok: true };
    } catch {
      this.fail("The native helper could not be started. Check the Native helper path in plugin settings.");
      return { ok: false, message: "The native helper could not be started." };
    }
  }

  command(command: Command): Reply {
    if (command.cmd === "bookmark") {
      if (this.disposed || command.generation !== this.state.generation || !this.session.has(command.id)) {
        return { ok: false, message: "That caption is unavailable." };
      }
      if (command.marked) this.bookmarks.add(command.id);
      else this.bookmarks.delete(command.id);
      this.update({});
      return { ok: true };
    }
    if (command.cmd === "renameSpeaker") return this.renameSpeaker(command);
    if (!this.state.ready || !this.child || this.failed || this.disposed) {
      return { ok: false, message: "The native helper is unavailable." };
    }

    const { cmd } = command;
    const { status, pending } = this.state;
    if (cmd === "start" || cmd === "configure") {
      const { cmd: _, ...patch } = command;
      const options = { ...this.state.options, ...patch };
      if (cmd === "configure" && (pending || ["starting", "listening", "paused"].includes(status)) &&
          (options.language !== this.state.options.language || options.speakers !== this.state.options.speakers ||
           options.lowPower !== this.state.options.lowPower || options.vocabulary !== this.state.options.vocabulary)) {
        return { ok: false, message: "Stop listening before changing speech settings." };
      }
      if (cmd === "start" && (this.state.finishing || pending || !["idle", "stopped", "error"].includes(status))) {
        return { ok: false, message: "A session is already active." };
      }
      if (!this.write({ cmd, ...options })) return { ok: false, message: "The command could not be sent." };
      this.update({ options });
      if (cmd === "start") this.waitFor("start");
      return { ok: true };
    }

    if (cmd === "toggleOverlay" || cmd === "devices") {
      return this.write(command) ? { ok: true } : { ok: false, message: "The command could not be sent." };
    }
    if (this.state.finishing || (pending && cmd !== "stop") ||
        (cmd === "pause" && status !== "listening") ||
        (cmd === "resume" && status !== "paused") ||
        (cmd === "stop" && pending !== "start" && !["starting", "listening", "paused"].includes(status))) {
      return { ok: false, message: "That action is unavailable in the current session state." };
    }
    if (!this.write(command)) return { ok: false, message: "The command could not be sent." };
    this.waitFor(cmd);
    return { ok: true };
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    if (this.inSession()) this.saveOnStop(true);
    this.disposed = true;
    clearTimeout(this.publishTimer);
    this.resetResponseTimer();
    this.session.clear();
    this.incomplete.clear();
    this.bookmarks.clear();
    this.transcript.clear();
    this.transcriptSize = 0;
    this.speakerNames.clear();
    const child = this.child;
    if (!child) return Promise.all(this.saving).then(() => {});

    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), QUIT_MS);
      void this.closed.then(() => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end(`${JSON.stringify({ cmd: "quit" })}\n`);
    });
    this.shutdown = Promise.all([closed, ...this.saving]).then(() => {});
    return this.shutdown;
  }

  private receive(line: string) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.fail("The native helper sent invalid JSON Lines output.");
      return;
    }
    const result = eventSchema.safeParse(raw);
    if (!result.success) {
      this.fail("The native helper sent a message that does not match its protocol.");
      return;
    }
    const event = result.data;
    if (event.type === "devices") {
      this.update({ devices: event.devices });
      return;
    }
    if (event.type === "state") {
      const { pending, ready, options } = this.state;
      const ended = this.inSession() && (event.status === "error" || (event.status === "stopped" && !event.finishing));
      const acknowledged = event.status === "error" ||
        (pending && pending !== "clear" && acceptedStates[pending].includes(event.status));
      if (!ready || acknowledged) this.resetResponseTimer();
      this.update({
        status: event.status, finishing: event.finishing ?? false, message: event.message, ready: true,
        pending: acknowledged ? null : pending,
      });
      if (ended) this.saveOnStop();
      if (!ready && this.speakerNames.size) this.syncSpeakerNames();
      if (!ready && Object.keys(options).some(k => options[k as keyof typeof options] !== defaults[k as keyof typeof options])) this.write({ cmd: "configure", ...options });
      return;
    }
    if (event.type === "clear") {
      this.session.clear();
      this.incomplete.clear();
      this.bookmarks.clear();
      this.transcript.clear();
      this.transcriptSize = 0;
      this.speakerNames.clear();
      this.nativeEpoch++;
      if (this.state.pending === "clear") {
        this.resetResponseTimer();
        this.state.pending = null;
      }
      this.update({ generation: this.state.generation + 1, omitted: false, archiveMessage: undefined });
      return;
    }
    const { type: _, ...segment } = event;
    this.session.set(segment.id, segment);
    if (segment.originalSkipped || !segment.final) this.incomplete.add(segment.id);
    else this.incomplete.delete(segment.id);
    this.transcriptSize -= this.transcript.get(segment.id)?.size ?? 0;
    const size = JSON.stringify(segment).length;
    this.transcript.set(segment.id, { segment, size });
    this.transcriptSize += size;
    let omitted = this.state.omitted;
    while (this.transcript.size > MAX_SEGMENTS || this.transcriptSize > MAX_TRANSCRIPT_CHARS) {
      const id = this.transcript.keys().next().value!;
      this.transcriptSize -= this.transcript.get(id)!.size;
      this.transcript.delete(id);
      omitted = true;
    }
    this.update({ omitted });
  }

  // Messages never echo the name, so a rejected edit cannot leak it into status text.
  private renameSpeaker({ speaker, name, generation }: Extract<Command, { cmd: "renameSpeaker" }>): Reply {
    if (this.disposed) return { ok: false, message: "The interpreter has been closed." };
    if (generation !== this.state.generation) {
      return { ok: false, message: "The transcript changed. Rename the speaker again." };
    }
    if (!Array.from(this.session.values()).some((segment) => segment.speaker === speaker)) {
      return { ok: false, message: "That speaker is no longer in the transcript." };
    }
    const cleaned = cleanSpeakerName(name);
    if (cleaned === null) return { ok: false, message: "The name is too long." };
    if (!cleaned || cleaned === speaker) this.speakerNames.delete(speaker);
    else if (!this.speakerNames.has(speaker) && this.speakerNames.size >= MAX_NAMED_SPEAKERS) {
      return { ok: false, message: "Too many renamed speakers in this session." };
    } else this.speakerNames.set(speaker, cleaned);
    this.update({});
    // When the helper is down, the first state after relaunch sends the names.
    if (this.state.ready && this.child && !this.failed) this.syncSpeakerNames();
    return { ok: true };
  }

  private syncSpeakerNames() {
    this.write({ cmd: "speakerNames", epoch: this.nativeEpoch, names: Object.fromEntries(this.speakerNames) });
  }

  private waitFor(cmd: Pending) {
    this.update({ pending: cmd });
    this.expectResponse(`The native helper did not acknowledge ${cmd}.`);
  }

  private expectResponse(message: string) {
    this.resetResponseTimer();
    this.responseTimer = setTimeout(() => this.fail(message), RESPONSE_MS);
  }

  private resetResponseTimer() {
    clearTimeout(this.responseTimer);
    this.responseTimer = undefined;
  }

  private write(command: WireCommand): boolean {
    const stdin = this.child?.stdin;
    if (!stdin?.writable || stdin.writableNeedDrain) {
      this.fail("The native helper stopped accepting commands.");
      return false;
    }
    stdin.write(`${JSON.stringify(command)}\n`, (error) => {
      if (error) this.fail("The native helper stopped accepting commands.");
    });
    return true;
  }

  private fail(message: string) {
    if (this.disposed || this.failed) return;
    if (this.inSession()) this.saveOnStop(true);
    this.failed = true;
    this.resetResponseTimer();
    this.update({ status: "error", message, finishing: false, ready: false, pending: null });
    this.child?.kill("SIGKILL");
  }

  private update(changes: Partial<Omit<Snapshot, "segments" | "speakerNames">>) {
    this.state = { ...this.state, ...changes, updatedAt: Date.now() };
    if (this.state.archiveMessage === undefined) delete this.state.archiveMessage;
    if (this.state.message === undefined) delete this.state.message;
    if (this.publishTimer === undefined) {
      this.publishTimer = setTimeout(() => {
        this.publishTimer = undefined;
        this.onChange();
      }, REFRESH_MS);
    }
  }
}
