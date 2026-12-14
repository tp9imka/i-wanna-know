---
name: i-wanna-know
description: Use the I wanna know live interpreter and point BB at its native helper.
---

Open **I wanna know** in BB navigation or the command palette. Start listening explicitly. Stop keeps the current transcript. Clear or starting a new session discards it. The Compact button and palette command toggle the native caption window. **Option+Shift+K** starts or stops capture globally.

The default helper is the executable at `../native/build/IWannaKnow.app/Contents/MacOS/IWannaKnow` relative to the plugin. For a relocated plugin, set **Native helper path** to the absolute executable path and reload.

Hide English-only speech filters English source rows. Translation remains visible for other source languages. Use the Copy or Export controls to save finalized captions in the selected format and caption view.

Click a speaker label in the transcript to name that speaker for the current session, or restore the original label. The name applies to all rows of that speaker, search, copy, exports and the compact captions. Clear, a new session or a plugin reload resets names. Saved files retain them.

After stopping, Save full transcript writes a dated Markdown file with all finished captions and bookmarks, including hidden English, in `~/I wanna know/Transcripts` on the Mac running BB. Save partial transcript means that the session ended with an error, drafts remain or low power skipped originals. Autosave on stop is off by default. Only save when explicitly requested. No automatic vault writes.

Open History to search by text, speaker, day or bookmarks. Correct edits speaker assignments and text. Save as new copy keeps earlier versions. Older files are read only. Do not read or change saved conversations without a user request.

With insights/setup installed, Catch me up summarizes recent captions. History offers Summary, Decisions, Topics, questions and a Daily digest for a selected day. These run locally on request. Long inputs are sampled. Check the source lines and coverage before relying on an answer.
