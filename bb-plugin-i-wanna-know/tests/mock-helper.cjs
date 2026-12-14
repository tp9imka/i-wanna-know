#!/usr/bin/env node
const { createInterface } = require("node:readline");
const { appendFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

if (process.argv.length !== 2) process.exit(2);

const log = join(dirname(__filename), "commands.jsonl");
writeFileSync(log, "");
const send = (event) => process.stdout.write(JSON.stringify(event) + "\r\n");
const state = (status) => send({ type: "state", status });
const base = { type: "segment", id: "cap-1", startMs: 1000, endMs: 1400, language: "hi", speaker: "Speaker 1" };
const partial = { ...base, original: "", english: "Hello", final: false };
const final = { ...base, original: "नमस्ते", english: "Hello there", final: true };

process.stderr.write(JSON.stringify({ ...final, id: "stderr-row" }) + "\n");
state("idle");

createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(log, line + "\n");
  const { cmd } = JSON.parse(line);
  switch (cmd) {
    case "start": {
      send({ type: "clear" });
      state("starting");
      state("listening");
      send(partial);
      break;
    }
    case "pause": {
      const buffer = Buffer.from(JSON.stringify(final) + "\r\n");
      const split = buffer.indexOf(Buffer.from("न")) + 1;
      process.stdout.write(buffer.subarray(0, split));
      setImmediate(() => {
        process.stdout.write(buffer.subarray(split));
        state("paused");
      });
      break;
    }
    case "resume": state("listening"); break;
    case "stop": state("stopped"); break;
    case "clear": send({ type: "clear" }); break;
    case "quit": process.stdout.end(() => process.exit(0)); break;
    case "configure": break;
    case "toggleOverlay": break;
    case "speakerNames": break;
    default: process.exit(2);
  }
});
