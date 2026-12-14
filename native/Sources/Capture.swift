import AVFoundation

struct CaptureError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

protocol CaptureSource: AnyObject {
    /// `onPCM` gets signed little-endian PCM16, 16 kHz mono, on an audio thread.
    /// `onRouteChange` fires (any thread) when the input device setup changed and capture stopped.
    func start(onPCM: @escaping (Data) -> Void, onRouteChange: @escaping () -> Void) throws
    func stop()
}

let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

final class MicCapture: CaptureSource {
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?

    /// Calls back on the main queue.
    static func authorize(_ done: @escaping (Bool) -> Void) {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: done(true)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { ok in DispatchQueue.main.async { done(ok) } }
        default: done(false)
        }
    }

    func start(onPCM: @escaping (Data) -> Void, onRouteChange: @escaping () -> Void) throws {
        // A fresh engine per start picks up the current default input device.
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else {
            throw CaptureError("No microphone input device is available.")
        }
        guard let converter = AVAudioConverter(from: inFormat, to: pcmFormat) else {
            throw CaptureError("Microphone format \(inFormat) is not supported.")
        }
        converter.downmix = true
        let ratio = pcmFormat.sampleRate / inFormat.sampleRate

        input.installTap(onBus: 0, bufferSize: 4096, format: inFormat) { buffer, _ in
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: capacity) else { return }
            var consumed = false
            var error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if consumed { status.pointee = .noDataNow; return nil }
                consumed = true
                status.pointee = .haveData
                return buffer
            }
            if error == nil, out.frameLength > 0, let samples = out.int16ChannelData {
                onPCM(Data(bytes: samples[0], count: Int(out.frameLength) * 2))
            }
        }
        observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in onRouteChange() }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            stopEngine(engine)
            throw CaptureError("Microphone could not start: \(error.localizedDescription)")
        }
        self.engine = engine
    }

    func stop() {
        if let engine { stopEngine(engine) }
        engine = nil
    }

    private func stopEngine(_ engine: AVAudioEngine) {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

/// Test-only source (IWK_TEST_AUDIO): "fail" simulates a missing device, "silence" streams
/// zeros, any other value is a raw s16le 16 kHz mono file replayed in real time, then silence.
final class SyntheticCapture: CaptureSource {
    static let chunkMs = 100
    private let mode: String
    private var timer: DispatchSourceTimer?

    init(mode: String) { self.mode = mode }

    func start(onPCM: @escaping (Data) -> Void, onRouteChange: @escaping () -> Void) throws {
        if mode == "fail" { throw CaptureError("No microphone input device is available.") }
        var audio = Data()
        if mode != "silence" {
            guard let file = FileManager.default.contents(atPath: mode) else {
                throw CaptureError("Test audio file not readable: \(mode)")
            }
            audio = file.prefix(file.count & ~1)
        }
        let chunkBytes = 16000 * 2 * Self.chunkMs / 1000
        var offset = 0
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "iwannaknow.synthetic"))
        timer.schedule(deadline: .now(), repeating: .milliseconds(Self.chunkMs))
        timer.setEventHandler {
            var chunk = audio.subdata(in: min(offset, audio.count)..<min(offset + chunkBytes, audio.count))
            offset += chunk.count
            if chunk.count < chunkBytes { chunk.append(Data(count: chunkBytes - chunk.count)) }
            onPCM(chunk)
        }
        timer.resume()
        self.timer = timer
    }

    func stop() {
        timer?.cancel()
        timer = nil
    }
}
