import AppKit

signal(SIGPIPE, SIG_IGN)

let environment = ProcessInfo.processInfo.environment
// Headless tests only: "silence", "fail", or a path to raw s16le 16 kHz mono audio to replay.
let testAudio = environment["IWK_TEST_AUDIO"]
let headless = testAudio != nil

// <root>/native/build/IWannaKnow.app => <root>
let root = Bundle.main.bundleURL.standardizedFileURL
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller = Controller(
    engineURL: root.appendingPathComponent("engine/run"),
    makeCapture: { deviceId in testAudio.map { SyntheticCapture(mode: $0) as CaptureSource } ?? MicCapture(deviceId: deviceId) },
    authorize: headless ? { $0(true) } : MicCapture.authorize,
    overlay: Overlay(canShow: !headless))

if !headless { HotKey.register { controller.toggleCapture() } }

readLines(fd: STDIN_FILENO,
          onLine: { line in DispatchQueue.main.async { controller.handle(line) } },
          onEOF: { DispatchQueue.main.async { controller.quit() } })

emit(["type": "state", "status": "idle"])
app.run()
