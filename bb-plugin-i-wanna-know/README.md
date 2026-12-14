# I wanna know

A BB navigation page for live interpretation. Open **I wanna know** from BB navigation or the command palette. Use **Compact** or the **I wanna know - Toggle compact captions** palette command to toggle the native window. **Option+Shift+K** starts or stops capture globally.

The helper launches idle with no arguments when BB loads the plugin. Select a language or use auto-detection, then choose **Start listening** to begin. Pause, resume and stop affect the active session. Stop keeps the transcript. A new session or **Clear** discards it and its bookmarks.

The default bilingual view puts the English translation above the original. **Hide English-only speech** is on by default and filters rows whose source language is English. Search matches source text and translations. Bookmarks last for the current session. **Copy** and **Export** use the selected caption view and include finalized rows from the current transcript. Available formats are Markdown, plain text, JSON, SRT, and WebVTT.

The BB process keeps up to 1,000 segments and 128 Ki UTF-16 code units of serialized segment data in memory. Closing or reloading the plugin drops that state. Click a speaker to set a session name or restore its numbered label. Save, Copy and Export include those names. After stopping, **Save full transcript** writes all retained, finalized bilingual captions (including hidden English) to a new owner-only Markdown file in `~/I wanna know/Transcripts` on the BB server. **Save partial transcript** indicates that earlier captions or unfinished drafts are missing. Nothing is saved automatically.

## Native helper path

For a checkout containing sibling `bb-plugin-i-wanna-know/` and `native/`, the default executable is:

```text
../native/build/IWannaKnow.app/Contents/MacOS/IWannaKnow
```

If BB loads the plugin from a relocated or preserved source directory, set **Native helper path** (`nativeHelperPath`) in the installed plugin's settings to the absolute path of the executable and reload the plugin. If the default binary was built after BB loaded the plugin, **Retry helper** launches it without reloading. The executable must run on the machine hosting the BB backend.

## Local verification

With Node 22 and BB SDK 0.6.157:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The lifecycle test launches a mock executable through the BB SDK and uses no microphone. Real microphone permission, shortcut registration and the native compact window require a running native helper.
