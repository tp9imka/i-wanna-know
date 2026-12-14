import { existsSync } from "node:fs";
import { Analysis } from "./src/analysis.ts";
import { exportTranscript } from "./src/export.ts";
import { saveTranscript, listHistory, readHistory, reviseHistory } from "./src/archive.ts";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { experimental_spawnHostProcess } from "@get-bb/plugin-sdk/process";
import { z } from "zod";
import { Interpreter, type SpawnHelper } from "./src/helper.ts";
import { rpcContract, STATE } from "./src/rpc.ts";

export function nativePath(configured: string, entry = import.meta.url) {
  if (configured) return configured;
  const entryDir = dirname(fileURLToPath(entry));
  const pluginDir = basename(entryDir) === "dist" ? dirname(entryDir) : entryDir;
  return resolve(pluginDir, "../native/build/IWannaKnow.app/Contents/MacOS/IWannaKnow");
}

const spawnHelper: SpawnHelper = (path) =>
  experimental_spawnHostProcess(path, [], { stdio: ["pipe", "pipe", "pipe"] });

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    autoSave: {
      type: "boolean",
      label: "Save transcripts when listening stops",
      description: "Save finished captions on stop, error or an active reload, including hidden English, in ~/I wanna know/Transcripts. Reload after changing.",
      default: false,
    },
    nativeHelperPath: {
      type: "string",
      label: "Native helper path",
      description: "Absolute path to the IWannaKnow executable. Leave blank for the sibling native build. Reload after changing.",
      default: "",
      experimental_schema: z.string().refine((value) => value === "" || isAbsolute(value), "Use an absolute executable path."),
    },
  });
  const { nativeHelperPath, autoSave } = await settings.get();
  const executable = nativePath(nativeHelperPath);
  const insights = resolve(dirname(executable), "../../../../../insights");
  const analysisReady = ["run", ".venv/bin/python", "model/model.safetensors", "model/chat_template.jinja"]
    .every(path => existsSync(resolve(insights, path)));
  const analysis = new Analysis(resolve(insights, "run"), spawnHelper);
  const interpreter = new Interpreter(executable, spawnHelper, () =>
    bb.rpc.experimental_invalidate([STATE]),
    autoSave ? (session) => saveTranscript(session, session.generation) : undefined,
  );
  bb.rpc.register(rpcContract, {
    snapshot: async () => ({ ...interpreter.snapshot(), analysisReady }),
    command: async (command) => interpreter.command(command),
    saveTranscript: async ({ generation }) => saveTranscript(interpreter.complete(), generation),
    history: async ({ query }) => listHistory(query),
    readHistory: async ({ id }) => readHistory(id),
    reviseHistory: async ({ id, revision, edits }) => reviseHistory(id, revision, edits),
    fullExport: async ({ generation, format, view, hideEnglish }) => {
      const current = interpreter.complete();
      if (current.generation !== generation || current.finishing) throw new Error("Session changed.");
      return exportTranscript(format, current.segments, hideEnglish, view, current.speakerNames);
    },
    analyze: async (request, context) => analysisReady
      ? analysis.run(request, () => interpreter.complete(), context.experimental_signal)
      : "Install the local model with insights/setup and reload.",
    reconnect: async () => interpreter.launch(),
  }, { experimental_discoverable: false });
  bb.onDispose(() => { analysis.close(); return interpreter.dispose(); });
  bb.background.service("native-helper", {
    start(signal) {
      if (signal.aborted) return;
      interpreter.launch();
      return new Promise<void>((done, reject) => {
        signal.addEventListener("abort", () => void interpreter.dispose().then(done, reject), { once: true });
      });
    },
  });
}
