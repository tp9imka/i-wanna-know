import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { nativePath } from "../server.ts";
import { Interpreter } from "../src/helper.ts";
import { captionLines, matchesCaption, speakerLabel, visibleSegments } from "../src/captions.ts";
import { exportTranscript, formats, type Format } from "../src/export.ts";
import { cleanSpeakerName, languageName, snapshotSchema, type Segment } from "../src/protocol.ts";

async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = performance.now() + 3000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await setTimeout(15);
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for the helper");
}

test("BB background lifecycle uses the executable idle, sends exact commands, and disposes it", async (t) => {
  const directory = await mkdtemp(join(import.meta.dirname, "../.test-"));
  const path = join(directory, "Mock Interpreter.cjs");
  await copyFile(join(import.meta.dirname, "mock-helper.cjs"), path);
  await chmod(path, 0o755);

  const { bb, harness } = createFakePluginHost({
    pluginId: "i-wanna-know", settings: { nativeHelperPath: path }, dataDir: directory,
  });
  t.after(async () => {
    await harness.lifecycle.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  const readCommands = async () =>
    (await readFile(join(directory, "commands.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const read = async () => snapshotSchema.parse(await harness.behavior.callRpc("snapshot", null));
  const command = (input: unknown) => harness.behavior.callRpc("command", input);
  await plugin(bb);
  const service = harness.behavior.runService("native-helper");
  const idle = await until(read, (value) => value.ready);
  assert.equal(idle.status, "idle");
  assert.deepEqual(await readCommands(), []);
  assert.deepEqual(idle.segments, []);
  assert.deepEqual(idle.options, { language: "auto", hideEnglish: true, speakers: false });
  await assert.rejects(command({ cmd: "start", language: "fr" }));

  assert.deepEqual(await command({ cmd: "configure", language: "hi", speakers: true }), { ok: true });
  assert.deepEqual(await command({ cmd: "start" }), { ok: true });
  const listening = await until(read, (value) => value.status === "listening" && value.segments.length > 0);
  assert.equal(listening.segments[0].original, "");
  assert.equal(listening.segments[0].english, "Hello");
  assert.equal(listening.generation, 1);
  assert.equal((await command({ cmd: "start" }) as { ok: boolean }).ok, false);

  assert.deepEqual(await command({ cmd: "bookmark", id: "cap-1", generation: 1, marked: true }), { ok: true });
  assert.deepEqual((await read()).bookmarks, ["cap-1"]);
  const rename = (name: string, extra = {}) =>
    command({ cmd: "renameSpeaker", speaker: "Speaker 1", name, generation: 1, ...extra }) as Promise<{ ok: boolean; message?: string }>;
  const tooLong = await rename("Secret " + "x".repeat(48));
  assert.equal(tooLong.ok, false);
  assert.doesNotMatch(tooLong.message ?? "", /Secret/);
  assert.equal((await rename("Asha", { generation: 0 })).ok, false);
  assert.equal((await rename("Asha", { speaker: "Speaker 9" })).ok, false);
  await assert.rejects(rename("Asha", { generation: -1 }));
  assert.deepEqual(await rename("  Asha\n\u202E  Rao "), { ok: true });
  assert.deepEqual((await until(read, (value) => "Speaker 1" in value.speakerNames)).speakerNames, { "Speaker 1": "Asha Rao" });
  assert.deepEqual(await rename(""), { ok: true });
  assert.deepEqual((await until(read, (value) => !("Speaker 1" in value.speakerNames))).segments[0].speaker, "Speaker 1");
  assert.deepEqual(await rename("Asha"), { ok: true });

  assert.equal((await command({ cmd: "configure", speakers: false }) as { ok: boolean }).ok, false);
  assert.equal((await command({ cmd: "configure", language: "ta" }) as { ok: boolean }).ok, false);

  assert.deepEqual(await command({ cmd: "pause" }), { ok: true });
  const paused = await until(read, (value) => value.status === "paused");
  assert.equal(paused.segments.length, 1);
  assert.equal(paused.segments[0].original, "नमस्ते");
  assert.equal(paused.segments[0].final, true);

  assert.deepEqual(await command({ cmd: "resume" }), { ok: true });
  await until(read, (value) => value.status === "listening");
  assert.deepEqual(await command({ cmd: "stop" }), { ok: true });
  assert.deepEqual((await until(read, (value) => value.status === "stopped")).segments, paused.segments);
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = directory;
    const saved = await harness.behavior.callRpc("saveTranscript", { generation: listening.generation }) as { ok: boolean; message: string };
    assert.ok(saved.ok);
    const path = join(directory, saved.message.replace(/^Saved ~\//, ""));
    assert.match(await readFile(path, "utf8"), /Asha/);
    const list = await harness.behavior.callRpc("history", { query: "asha" }) as { items: { id: string; bookmarks: number }[] };
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].bookmarks, 1);
    const doc = await harness.behavior.callRpc("readHistory", { id: list.items[0].id }) as { rows: { speaker: string }[] };
    assert.equal(doc.rows[0].speaker, "Asha");
    await assert.rejects(harness.behavior.callRpc("saveTranscript", { generation: 1, path: "elsewhere" }));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  assert.deepEqual(await command({ cmd: "toggleOverlay" }), { ok: true });

  assert.deepEqual(await command({ cmd: "start", language: "ta" }), { ok: true });
  const restarted = await until(read, (value) => value.generation === 2 && value.segments.length > 0);
  assert.equal(restarted.segments[0].final, false);
  assert.deepEqual(restarted.speakerNames, {});
  assert.deepEqual(restarted.bookmarks, []);
  assert.deepEqual(await command({ cmd: "clear" }), { ok: true });
  assert.deepEqual((await until(read, (value) => value.generation === 3)).segments, []);

  service.controller.abort();
  await service.done;
  const commands = await readCommands();
  assert.deepEqual(commands, [
    { cmd: "configure", language: "hi", hideEnglish: true, speakers: true },
    { cmd: "start", language: "hi", hideEnglish: true, speakers: true },
    { cmd: "speakerNames", epoch: 1, names: { "Speaker 1": "Asha Rao" } },
    { cmd: "speakerNames", epoch: 1, names: {} },
    { cmd: "speakerNames", epoch: 1, names: { "Speaker 1": "Asha" } },
    { cmd: "pause" }, { cmd: "resume" }, { cmd: "stop" }, { cmd: "toggleOverlay" },
    { cmd: "start", language: "ta", hideEnglish: true, speakers: true },
    { cmd: "clear" }, { cmd: "quit" },
  ]);
});

test("source and built server resolve the same sibling helper and accept an absolute override", () => {
  const expected = "/repo/native/build/IWannaKnow.app/Contents/MacOS/IWannaKnow";
  assert.equal(nativePath("", "file:///repo/bb-plugin-i-wanna-know/server.ts"), expected);
  assert.equal(nativePath("", "file:///repo/bb-plugin-i-wanna-know/dist/server.js"), expected);
  assert.equal(nativePath("/another checkout/IWannaKnow", "file:///repo/plugin/server.ts"), "/another checkout/IWannaKnow");
});

test("a missing executable reports an error without fabricating a session", async (t) => {
  const helper = new Interpreter("/missing/IWannaKnow", (path) =>
    spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] }), () => {});
  t.after(() => helper.dispose());
  helper.launch();
  const state = await until(async () => helper.snapshot(), (value) => value.status === "error");
  assert.equal(state.ready, false);
  assert.match(state.message ?? "", /missing or cannot be executed/);
  assert.deepEqual(state.segments, []);
  assert.equal(helper.command({ cmd: "start" }).ok, false);
});

test("large and malformed protocol messages yield an honest error and bounded transcript", async (t) => {
  const mock = `process.stdout.write(JSON.stringify({type: 'state', status: 'idle'})+'\\n');
    for (let i = 0; i < 1100; i++) {
      process.stdout.write(JSON.stringify({type: 'segment',id: String(i),startMs: i,endMs: i,language: 'te',original: 'a'.repeat(1024),english: 'b',final: true})+'\\n');
    }
    process.stdin.once('data', () => process.stdout.write('x'.repeat(70000)))`;
  const helper = new Interpreter(process.execPath, (path) =>
    spawn(path, ["-e", mock], { stdio: ["pipe", "pipe", "pipe"] }), () => {});
  t.after(() => helper.dispose());
  helper.launch();
  const retained = await until(async () => helper.snapshot(), (value) => value.segments.at(-1)?.id === "1099");
  assert.equal(retained.omitted, true);
  assert.ok(retained.segments.length < 1000);
  assert.ok(JSON.stringify(retained.segments).length < 132_000);
  assert.equal(helper.complete().segments.length, 1100);
  assert.equal(helper.complete().omitted, false);
  assert.equal(helper.complete().segments[0].id, "0");
  helper.command({ cmd: "toggleOverlay" });
  const state = await until(async () => helper.snapshot(), (value) => value.status === "error");
  assert.match(state.message ?? "", /oversized message/);
  assert.deepEqual(state.segments, retained.segments);
});

test("reports an uncertain source language by name", () => {
  assert.equal(languageName("und"), "Uncertain");
  assert.equal(languageName("kn"), "Kannada");
});

test("hiding English-only speech retains Indian translations in display, search, and every export", () => {
  const hindi: Segment = {
    id: "hi", startMs: 1234, endMs: 2345, language: "hi", original: "नमस्ते", english: "Hello there", final: true,
  };
  const english: Segment = {
    ...hindi, id: "en", language: "en", original: "English-only speech", english: "English-only speech",
  };
  const partial: Segment = { ...hindi, id: "partial", original: "", english: "English partial", final: false };
  const rows = [hindi, english, partial];

  assert.deepEqual(visibleSegments(rows, true), [hindi, partial]);
  assert.deepEqual(visibleSegments(rows, false), rows);
  assert.deepEqual(captionLines(hindi, "bilingual").map(({ text }) => text), ["Hello there", "नमस्ते"]);
  assert.deepEqual(captionLines(partial, "bilingual"), [{ language: "en", text: "English partial" }]);
  assert.equal(matchesCaption(hindi, "hello"), true);
  assert.equal(matchesCaption(partial, "english partial"), true);
  assert.equal(matchesCaption(hindi, "नमस्ते"), true);

  for (const format of Object.keys(formats) as Format[]) {
    const output = exportTranscript(format, rows, true);
    assert.match(output, /Hello there/);
    assert.match(output, /नमस्ते/);
    assert.doesNotMatch(output, /English\\?-only speech|English partial/);
    assert.match(exportTranscript(format, rows, false), /English\\?-only speech/);
  }
  assert.match(exportTranscript("srt", rows, true), /00:00:01,234 --> 00:00:02,345\nHello there\nनमस्ते/);
  assert.match(exportTranscript("vtt", rows, true), /^WEBVTT\n\n1\n00:00:01.234 --> 00:00:02.345/);
  assert.doesNotMatch(exportTranscript("txt", rows, true, "english"), /नमस्ते/);
  assert.doesNotMatch(exportTranscript("json", rows, true, "original"), /Hello there/);
});

test("session speaker names apply to labels, search, and every export while keeping the stable id", () => {
  const first: Segment = { id: "a", startMs: 0, endMs: 900, language: "hi", original: "नमस्ते", english: "Hello", final: true, speaker: "S1" };
  const later: Segment = { ...first, id: "b", startMs: 1000, endMs: 1900, english: "Again" };
  const other: Segment = { ...first, id: "c", startMs: 2000, endMs: 2900, english: "Hi", speaker: "S2" };
  const names = { S1: "Asha" };
  const rows = [first, later, other];

  assert.equal(speakerLabel(later, names), "Asha");
  assert.equal(speakerLabel(other, names), "S2");
  assert.equal(speakerLabel({ ...first, speaker: "constructor" }, names), "constructor");
  assert.equal(matchesCaption(first, "asha", names), true);
  assert.equal(matchesCaption(first, "asha"), false);
  for (const format of Object.keys(formats) as Format[]) {
    const output = exportTranscript(format, rows, true, "bilingual", names);
    assert.equal(output.match(/Asha/g)?.length, 2, format);
    assert.match(output, /S2/);
    assert.doesNotMatch(exportTranscript(format, rows, true), /Asha/);
  }
  assert.deepEqual(JSON.parse(exportTranscript("json", rows, true, "bilingual", names))[0],
    { id: "a", startMs: 0, endMs: 900, language: "hi", final: true, speaker: "Asha", speakerId: "S1", english: "Hello", original: "नमस्ते" });

  assert.equal(cleanSpeakerName("  Dr.\tAsha \u202Eof\u0000 Pune  "), "Dr. Asha of Pune");
  assert.equal(cleanSpeakerName("ആശ\u200d"), "ആശ\u200d");
  assert.equal(cleanSpeakerName(" \n "), "");
  assert.equal(cleanSpeakerName("x".repeat(48)), "x".repeat(48));
  assert.equal(cleanSpeakerName("x".repeat(49)), null);
});

test("opt-in autosave waits for the last caption and runs once per stop", async (t) => {
  const mock = `const send = event => console.log(JSON.stringify(event));
    send({type:"state",status:"idle"});
    process.stdin.once("data", () => {
      send({type:"clear"});
      send({type:"state",status:"starting"});
      send({type:"state",status:"listening"});
      send({type:"state",status:"stopped",finishing:true});
      send({type:"segment",id:"1",startMs:0,endMs:1,language:"hi",english:"final",original:"",final:true});
      send({type:"state",status:"stopped"});
      send({type:"state",status:"stopped"});
    })`;
  const saved: string[] = [];
  const helper = new Interpreter(process.execPath, (path) =>
    spawn(path, ["-e", mock], { stdio: ["pipe", "pipe", "pipe"] }), () => {}, async session => {
      saved.push(session.segments[0].english);
      return { ok: true, message: "Saved" };
    });
  t.after(() => helper.dispose());
  helper.launch();
  await until(async () => helper.snapshot(), state => state.ready);
  helper.command({ cmd: "start" });
  await until(async () => helper.snapshot(), state => state.archiveMessage === "Saved");
  assert.deepEqual(saved, ["final"]);
});

test("opt-in autosave preserves completed text on error or shutdown", async t => {
  for (const error of [false, true]) {
    const mock = `const send = event => console.log(JSON.stringify(event));
      send({type:"state",status:"idle"});
      process.stdin.once("data", () => {
        send({type:"clear"});
        send({type:"state",status:"starting"});
        send({type:"state",status:"listening"});
        send({type:"segment",id:"1",startMs:0,endMs:100,language:"en",original:"ok",english:"ok",final:true});
        if (${error}) send({type:"state",status:"error"});
      })`;
    const saved: string[] = [];
    const helper = new Interpreter(process.execPath, path => spawn(path, ["-e", mock], { stdio: ["pipe","pipe","pipe"] }),
      () => {}, async state => { saved.push(state.status); return { ok:true }; });
    t.after(() => helper.dispose());
    helper.launch();
    await until(async () => helper.snapshot(), state => state.ready);
    helper.command({ cmd:"start" });
    await until(async () => helper.snapshot(), state => state.segments.length === 1 && (!error || state.status === "error"));
    await helper.dispose();
    assert.deepEqual(saved, ["error"]);
  }
});
