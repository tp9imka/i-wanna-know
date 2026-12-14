import Foundation

enum Status: String { case idle, starting, listening, paused, stopped, error }

let languages: Set<String> = ["auto", "hi", "ta", "te", "ml", "kn", "en"]
/// How long a stopped engine may take to flush its last segment before it is killed.
let engineDrainTimeout: TimeInterval = 15
/// Audio queued for a stalled engine before the session fails (PCM16 mono 16 kHz = 32000 B/s).
let maxQueuedAudioSeconds = 10
/// Segments kept natively; BB holds the full transcript.
let maxSegments = 100
// Finish the current utterance across a pause. Exceeds the detector's end silence.
let pauseSilence = Data(count: 20 * 512 * 2)
// Streaming diarization needs future context before it confirms the end of a turn.
let speakerPauseSilence = Data(count: 32000 * 2)
/// Bounds for session-local speaker names sent by BB (UTF-16 units, like BB's limit).
let maxSpeakerNames = 32
let maxSpeakerIdLength = 96
let maxSpeakerNameLength = 48
/// Custom vocabulary limit (UTF-16 units). The engine re-checks it.
let maxVocabularyLength = 256
let maxDeviceIdLength = 256
let overlayFontRange = 14.0...32.0
let overlayOpacityRange = 0.5...1.0
let overlayLinesRange = 1...6

struct Segment {
    let id: String
    let startMs: Double
    let endMs: Double
    let language: String
    let original: String
    let english: String
    let final: Bool
    let speaker: String?
    /// The engine skipped the original-script pass to catch up (low power).
    let originalSkipped: Bool
    let confidence: Double?

    init?(_ o: [String: Any]) {
        guard let id = o["id"] as? String, !id.isEmpty,
              let startMs = o["startMs"] as? Double, let endMs = o["endMs"] as? Double,
              let language = o["language"] as? String,
              let original = o["original"] as? String, let english = o["english"] as? String,
              let final = o["final"] as? Bool else { return nil }
        (self.id, self.startMs, self.endMs, self.language) = (id, startMs, endMs, language)
        (self.original, self.english, self.final) = (original, english, final)
        speaker = o["speaker"] as? String
        confidence = o["confidence"] as? Double
        originalSkipped = (o["originalSkipped"] as? Bool) == true
    }

    var json: [String: Any] {
        var o: [String: Any] = ["type": "segment", "id": id, "startMs": startMs, "endMs": endMs,
                                "language": language, "original": original, "english": english, "final": final]
        if let speaker { o["speaker"] = speaker }
        if let confidence, (0...1).contains(confidence) { o["confidence"] = confidence }
        if originalSkipped { o["originalSkipped"] = true }
        return o
    }
}

/// One capture session at a time. All methods run on the main thread.
/// Engine and capture callbacks carry the session number they were created for and are
/// dropped when it no longer matches, so a previous session can never touch the current one.
final class Controller {
    private let engineURL: URL
    private let makeCapture: (String) -> CaptureSource
    private let authorize: (@escaping (Bool) -> Void) -> Void
    let overlay: Overlay?

    private(set) var status = Status.idle
    private var message: String?
    private(set) var segments: [Segment] = []
    private var language = "auto"
    private(set) var hideEnglish = true
    private var speakers = false
    private var lowPower = false
    /// Passed to the engine through its environment, never argv. Memory only, never logged.
    private var vocabulary = ""
    /// Core Audio device UID; empty means the system default input.
    private var deviceId = ""
    /// Display names for speaker ids. Memory only; dropped with the transcript.
    private var speakerNames: [String: String] = [:]
    /// Clear events emitted so far. BB tags names with it, so names for an older transcript are ignored.
    private var clears = 0

    private var session = 0
    private var engine: EngineProcess?
    private var engineReady = false
    private var draining = false
    private var capture: CaptureSource?

    init(engineURL: URL, makeCapture: @escaping (String) -> CaptureSource,
         authorize: @escaping (@escaping (Bool) -> Void) -> Void, overlay: Overlay?) {
        self.engineURL = engineURL
        self.makeCapture = makeCapture
        self.authorize = authorize
        self.overlay = overlay
        overlay?.onPauseToggle = { [unowned self] in status == .paused ? resume() : pause() }
        overlay?.onStop = { [unowned self] in stop() }
    }

    // MARK: Parent commands

    func handle(_ line: Data) {
        guard let o = parseObject(line), let cmd = o["cmd"] as? String else {
            log("ignored invalid command line (\(line.count) bytes)")
            return
        }
        switch cmd {
        case "start":
            apply(o)
            start()
        case "configure":
            let previous = deviceId
            apply(o)
            if deviceId != previous, capture != nil, status == .listening {
                stopCapture()
                setStatus(.starting)
                beginCapture()
            }
            render()
        case "devices":
            emit(["type": "devices", "devices": inputDevices().map { ["id": $0.uid, "name": $0.name] }])
        case "stop": stop()
        case "pause": pause()
        case "resume": resume()
        case "clear":
            if draining { teardown(); setStatus(.stopped) }
            clearTranscript()
            render()
        case "speakerNames": renameSpeakers(o)
        case "toggleOverlay": overlay?.toggle()
        case "quit": quit()
        default: log("ignored unknown command \(cmd)")
        }
    }

    private func apply(_ o: [String: Any]) {
        if let value = o["language"] as? String {
            if languages.contains(value) { language = value } else { log("ignored unsupported language \(value)") }
        }
        if let value = o["hideEnglish"] as? Bool { hideEnglish = value }
        if let value = o["speakers"] as? Bool { speakers = value }
        if let value = o["lowPower"] as? Bool { lowPower = value }
        if let value = o["vocabulary"] {
            if let text = value as? String, text.utf16.count <= maxVocabularyLength { vocabulary = text }
            else { log("ignored invalid vocabulary") }
        }
        if let value = o["deviceId"] {
            if let id = value as? String, id.utf16.count <= maxDeviceIdLength { deviceId = id }
            else { log("ignored invalid deviceId") }
        }
        var style = overlay?.style ?? OverlayStyle()
        if let value = o["overlayFont"] {
            if let n = number(value), overlayFontRange.contains(n) { style.font = n } else { log("ignored invalid overlayFont") }
        }
        if let value = o["overlayOpacity"] {
            if let n = number(value), overlayOpacityRange.contains(n) { style.opacity = n } else { log("ignored invalid overlayOpacity") }
        }
        if let value = o["overlayLines"] {
            if let n = number(value), n.rounded() == n, let lines = Int(exactly: n), overlayLinesRange.contains(lines) { style.lines = lines }
            else { log("ignored invalid overlayLines") }
        }
        overlay?.style = style
    }

    /// JSON numbers only: JSONSerialization also bridges true/false to NSNumber.
    private func number(_ value: Any) -> Double? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }

    private func clearTranscript() {
        segments.removeAll()
        speakerNames.removeAll()
        clears += 1
        emit(["type": "clear"])
    }

    /// Never logs the names themselves.
    private func renameSpeakers(_ o: [String: Any]) {
        guard (o["epoch"] as? Int) == clears else { return }
        guard let names = o["names"] as? [String: String], names.count <= maxSpeakerNames,
              names.allSatisfy({ !$0.key.isEmpty && $0.key.utf16.count <= maxSpeakerIdLength
                  && !$0.value.isEmpty && $0.value.utf16.count <= maxSpeakerNameLength }) else {
            log("ignored invalid speaker names")
            return
        }
        speakerNames = names
        render()
    }

    func start() {
        teardown()
        let current = session
        clearTranscript()
        overlay?.show()

        guard FileManager.default.isExecutableFile(atPath: engineURL.path) else {
            fail("Engine not found at \(engineURL.path).")
            return
        }
        setStatus(.starting)
        var arguments = ["--language", language]
        if speakers { arguments.append("--speakers") }
        if lowPower { arguments.append("--low-power") }
        var environment = ProcessInfo.processInfo.environment
        environment["IWK_VOCABULARY"] = vocabulary.isEmpty ? nil : vocabulary
        do {
            engine = try EngineProcess(
                executable: engineURL, arguments: arguments, environment: environment,
                inputLimit: maxQueuedAudioSeconds * 32000,
                onStall: { [weak self] in
                    guard let self, current == session, engine != nil else { return }
                    fail("Engine is not keeping up: more than \(maxQueuedAudioSeconds) s of audio queued.")
                },
                onLine: { [weak self] line in self?.engineLine(line, session: current) },
                onExit: { [weak self] code in self?.engineExit(code, session: current) })
        } catch {
            fail("Engine could not start: \(error.localizedDescription)")
        }
    }

    func stop() {
        guard let engine, !draining else { return }
        draining = true
        stopCapture()
        engine.finish()
        setStatus(.stopped)
        let current = session
        DispatchQueue.main.asyncAfter(deadline: .now() + engineDrainTimeout) { [weak self] in
            guard let self, current == session, draining, let engine = self.engine else { return }
            log("engine did not exit after stop, killing it")
            engine.kill()
            fail("Timed out finishing the last caption. Earlier captions are still available.")
        }
    }

    /// Global shortcut: stop a running session (also while paused), otherwise start one.
    /// Ignored while the last caption is finishing, so BB sees the final stopped state first.
    func toggleCapture() {
        guard !draining else { return }
        if [.starting, .listening, .paused].contains(status) { stop() } else { start() }
    }

    func pause() {
        guard status == .starting || status == .listening, !draining else { return }
        stopCapture()
        if engineReady { engine?.input.write(speakers ? speakerPauseSilence : pauseSilence) }
        setStatus(.paused)
    }

    func resume() {
        guard status == .paused, engine != nil else { return }
        setStatus(.starting)
        if engineReady { beginCapture() }
    }

    func quit() {
        teardown()
        overlay?.writeSnapshotIfRequested()
        exit(0)
    }

    // MARK: Engine

    private func engineLine(_ line: Data, session current: Int) {
        guard current == session, engine != nil else { return }
        guard let o = parseObject(line), let type = o["type"] as? String else {
            log("ignored invalid engine line (\(line.count) bytes)")
            return
        }
        switch type {
        case "ready":
            engineReady = true
            if status == .starting { beginCapture() }
        case "error":
            fail("Engine error: \((o["message"] as? String) ?? "unknown")")
        case "segment":
            guard let segment = Segment(o) else {
                log("ignored invalid segment (\(line.count) bytes)")
                return
            }
            if let index = segments.firstIndex(where: { $0.id == segment.id }) {
                segments[index] = segment
            } else {
                segments.append(segment)
                if segments.count > maxSegments { segments.removeFirst(segments.count - maxSegments) }
            }
            emit(segment.json)
            render()
        default:
            log("ignored engine message type \(type)")
        }
    }

    private func engineExit(_ code: Int32, session current: Int) {
        guard current == session, engine != nil else { return }
        engine = nil
        stopCapture()
        if draining {
            draining = false
            if code == 0 { setStatus(.stopped) }
            else { fail("The last caption could not be finished. Earlier captions are still available.") }
        } else {
            fail("Engine stopped unexpectedly (exit \(code)).")
        }
    }

    // MARK: Capture

    private func beginCapture() {
        let current = session
        authorize { [weak self] granted in
            guard let self, current == session, status == .starting, let engine else { return }
            guard granted else {
                fail("Microphone access denied. Check BB or I Wanna Know in System Settings > Privacy & Security > Microphone.")
                return
            }
            let source = makeCapture(deviceId)
            let input = engine.input
            do {
                try source.start(
                    onPCM: { input.write($0) },
                    onRouteChange: { DispatchQueue.main.async { [weak self] in
                        self?.routeChanged(source: source, session: current)
                    } })
            } catch {
                fail(error.localizedDescription)
                return
            }
            capture = source
            setStatus(.listening)
        }
    }

    private func routeChanged(source: CaptureSource, session current: Int) {
        guard current == session, capture === source, status == .listening else { return }
        log("audio input changed, restarting capture")
        stopCapture()
        setStatus(.starting)
        beginCapture()
    }

    private func stopCapture() {
        capture?.stop()
        capture = nil
    }

    // MARK: State

    /// Ends the current session at once: mic released, engine killed, late callbacks ignored.
    private func teardown() {
        stopCapture()
        engine?.kill()
        engine = nil
        engineReady = false
        draining = false
        session += 1
    }

    private func fail(_ text: String) {
        stopCapture()
        engine?.kill()
        engine = nil
        engineReady = false
        draining = false
        log(text)
        setStatus(.error, text)
    }

    private func setStatus(_ next: Status, _ text: String? = nil) {
        status = next
        message = text
        var o: [String: Any] = ["type": "state", "status": next.rawValue]
        if draining { o["finishing"] = true }
        if let text { o["message"] = text }
        emit(o)
        render()
    }

    private func render() {
        overlay?.render(status: status, message: message, finishing: draining,
                        segments: segments, hideEnglish: hideEnglish, speakerNames: speakerNames)
    }
}
