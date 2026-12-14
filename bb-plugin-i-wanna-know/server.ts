import { saveTranscript } from "./src/archive.ts";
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
    nativeHelperPath: {
      type: "string",
      label: "Native helper path",
      description: "Absolute path to the IWannaKnow executable. Leave blank for the sibling native build. Reload after changing.",
      default: "",
      experimental_schema: z.string().refine((value) => value === "" || isAbsolute(value), "Use an absolute executable path."),
    },
  });
  const { nativeHelperPath } = await settings.get();
  const interpreter = new Interpreter(nativePath(nativeHelperPath), spawnHelper, () =>
    bb.rpc.experimental_invalidate([STATE]),
  );
  bb.rpc.register(rpcContract, {
    snapshot: async () => interpreter.snapshot(),
    command: async (command) => interpreter.command(command),
    saveTranscript: async ({ generation }) => saveTranscript(interpreter.snapshot(), generation),
    reconnect: async () => interpreter.launch(),
  }, { experimental_discoverable: false });
  bb.onDispose(() => interpreter.dispose());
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
