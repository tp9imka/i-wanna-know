import Foundation

/// The transcription engine child: PCM16 in on stdin, JSON lines out on stdout.
final class EngineProcess {
    private let process = Process()
    let input: PipeWriter

    /// `onLine` and `onExit` are delivered on the main queue; `onExit` comes only after
    /// stdout hit EOF, so every line the engine flushed is seen before the exit.
    init(executable: URL, arguments: [String], environment: [String: String], inputLimit: Int, onStall: @escaping () -> Void,
         onLine: @escaping (Data) -> Void, onExit: @escaping (Int32) -> Void) throws {
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        process.executableURL = executable
        process.arguments = arguments
        process.environment = environment
        process.currentDirectoryURL = executable.deletingLastPathComponent()
        process.standardInput = stdinPipe
        process.standardOutput = stdoutPipe
        process.standardError = FileHandle.standardError

        let done = DispatchGroup()
        done.enter()
        done.enter()
        process.terminationHandler = { _ in done.leave() }
        try process.run()
        input = PipeWriter(stdinPipe.fileHandleForWriting, limit: inputLimit,
                           onOverflow: { DispatchQueue.main.async { onStall() } })

        let reader = stdoutPipe.fileHandleForReading
        readLines(fd: reader.fileDescriptor,
                  onLine: { line in DispatchQueue.main.async { onLine(line) } },
                  onEOF: { _ = reader; done.leave() })
        let process = self.process
        done.notify(queue: .main) { onExit(process.terminationStatus) }
    }

    /// EOF on stdin asks the engine to flush its last segment and exit.
    func finish() { input.close() }

    func kill() {
        input.close()
        if process.isRunning { process.terminate() }
    }
}
