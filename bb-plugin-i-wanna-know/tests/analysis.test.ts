import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { Analysis } from "../src/analysis.ts";
import { defaults, type Snapshot } from "../src/protocol.ts";

test("catch-up sends only recent finalized English to the worker and rejects stale generations", async () => {
  const row = { id: "1", startMs: 0, endMs: 1200, speaker: "S1", english: "Old", original: "source", final: true, language: "hi" };
  const state: Snapshot = { status: "listening", pending: null, ready: true, generation: 1, updatedAt: null,
    speakerNames: { S1: "Asha" }, options: defaults, omitted: false, segments: [
      row, { ...row, id:"2", startMs: 200000, endMs: 201200, english:"Recent" },
      { ...row, id:"3", startMs: 202000, endMs: 203200, english:"Draft", final: false },
    ] };
  const worker = new Analysis(process.execPath, path => spawn(path, ["-e", `
    let input = "";
    process.stdin.on("data", chunk => input += chunk).on("end", () =>
      console.log(JSON.stringify({text: JSON.stringify(JSON.parse(input).sessions[0].rows)})))`],
    { stdio: ["pipe", "pipe", "pipe"] }));
  const request = { mode: "catchup", ids: [], generation: 1, question: "" };
  assert.match(await worker.run({ ...request, generation: 0 }, () => state), /changed/);
  const response = worker.run(request, () => state);
  assert.match(await worker.run(request, () => state), /busy/);
  assert.deepEqual(JSON.parse(await response), [{ startMs: 200000, english:"Recent", speaker:"Asha" }]);
  worker.close();
});
