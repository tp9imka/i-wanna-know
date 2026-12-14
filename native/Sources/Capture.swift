import AVFoundation
import CoreAudio

struct InputDevice {
    let id: AudioDeviceID
    /// Stable across reboots and reconnects, unlike `id`.
    let uid: String
    let name: String
}

/// Audio devices that have input streams. Listing needs no microphone permission.
func inputDevices() -> [InputDevice] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                             mScope: kAudioObjectPropertyScopeGlobal,
                                             mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.compactMap { id in
        var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams,
                                                 mScope: kAudioDevicePropertyScopeInput,
                                                 mElement: kAudioObjectPropertyElementMain)
        var bytes: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &bytes) == noErr, bytes > 0,
              let uid = stringProperty(id, kAudioDevicePropertyDeviceUID),
              let name = stringProperty(id, kAudioObjectPropertyName) else { return nil }
        return InputDevice(id: id, uid: uid, name: name)
    }
}

private func stringProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                             mElement: kAudioObjectPropertyElementMain)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr, let value else { return nil }
    return value.takeRetainedValue() as String
}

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
    /// Core Audio device UID; empty means the system default input.
    private let deviceId: String
    private var engine: AVAudioEngine?

    init(deviceId: String) { self.deviceId = deviceId }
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
        if !deviceId.isEmpty {
            guard var device = inputDevices().first(where: { $0.uid == deviceId })?.id else {
                throw CaptureError("The selected microphone is not connected. Choose another microphone or the default.")
            }
            // Must happen before the input format is read.
            guard let unit = input.audioUnit,
                  AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                       &device, UInt32(MemoryLayout<AudioDeviceID>.size)) == noErr else {
                throw CaptureError("The selected microphone could not be used. Choose another microphone or the default.")
            }
        }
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
