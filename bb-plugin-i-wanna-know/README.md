# I wanna know

A BB navigation page for live interpretation. Open **I wanna know** from BB navigation or the command palette. Use **Compact** or the **I wanna know - Toggle compact captions** palette command to toggle the native window. **Option+Shift+K** starts or stops capture globally.

The helper launches idle with no arguments when BB loads the plugin. Select a language or use auto-detection, then choose **Start listening** to begin. Pause, resume and stop affect the active session. Stop keeps the transcript. A new session or **Clear** discards it and its bookmarks.

The default bilingual view puts the English translation above the original. **Hide English-only speech** is on by default and filters rows whose source language is English. Search matches source text and translations. Saved transcripts retain bookmarks. **Copy** and **Export** use the selected caption view and include finalized rows from the current transcript. Available formats are Markdown, plain text, JSON, SRT, and WebVTT.

The live window is bounded. BB keeps the whole current session in memory for Save, Copy and Export. **Save full transcript** writes owner-only Markdown to `~/I wanna know/Transcripts`, including hidden English speech. **History** lets authorized BB clients search those files, review bookmarks and save corrections as new copies. Existing v0.2 files are read-only. Autosave on stop is optional and disabled by default. See the [setup and privacy notes](../README.md) for error handling, local analysis, low-power mode and storage limits.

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
