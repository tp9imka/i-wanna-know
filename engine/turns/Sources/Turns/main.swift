import CoreML
import FluidAudio
import Foundation

// Core ML can print diagnostics on stdout. Reserve the original pipe for our protocol.
let output = FileHandle(fileDescriptor: dup(STDOUT_FILENO), closeOnDealloc: true)
dup2(STDERR_FILENO, STDOUT_FILENO)

func send<T: Encodable>(_ value: T) throws {
    var line = try JSONEncoder().encode(value)
    line.append(10)
    try output.write(contentsOf: line)
}

func run() throws {
    guard CommandLine.arguments.count == 2 else { exit(2) }
    let config = SortformerConfig.fastV2_1
    let url = URL(fileURLWithPath: CommandLine.arguments[1])
    let core = try MLModel(contentsOf: url, configuration: MLModelConfiguration())
    let diarizer = SortformerDiarizer(config: config)
    diarizer.initialize(models: try SortformerModels(config: config, main: core))
    try send("ready")
    var sent = 0
    while true {
        let data = FileHandle.standardInput.readData(ofLength: 3200)
        if data.isEmpty {
            _ = try diarizer.finalizeSession()
        } else {
            guard data.count.isMultiple(of: 2) else { exit(2) }
            let samples = data.withUnsafeBytes { $0.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
            _ = try diarizer.process(samples: samples)
        }
        let predictions = diarizer.timeline.finalizedPredictions
        try send(Array(predictions.dropFirst(sent)))
        sent = predictions.count
        if data.isEmpty { break }
    }
}

do { try run() } catch { exit(1) }
