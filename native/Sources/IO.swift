import Foundation

let maxLineBytes = 1 << 20

/// Diagnostics go to stderr only; never pass transcript text here.
func log(_ message: String) {
    fputs("IWannaKnow: \(message)\n", stderr)
}

/// Writes one JSON object as a line on stdout. Main thread only.
func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]) else {
        log("could not encode message")
        return
    }
    data.append(10)
    data.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            let n = write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
            if n < 0 {
                if errno == EINTR { continue }
                return
            }
            offset += n
        }
    }
}

/// Reads newline-delimited lines from `fd` on a background thread.
/// Callbacks run on that thread; `onEOF` runs after the last `onLine`.
func readLines(fd: Int32, onLine: @escaping (Data) -> Void, onEOF: @escaping () -> Void) {
    let thread = Thread {
        var pending = Data()
        var chunk = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = read(fd, &chunk, chunk.count)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { break }
            pending.append(contentsOf: chunk[0..<n])
            while let newline = pending.firstIndex(of: 10) {
                let line = Data(pending[pending.startIndex..<newline])
                pending.removeSubrange(pending.startIndex...newline)
                if !line.isEmpty { onLine(line) }
            }
            if pending.count > maxLineBytes {
                log("dropped oversized line (\(pending.count) bytes)")
                pending.removeAll()
            }
        }
        if !pending.isEmpty { onLine(pending) }
        onEOF()
    }
    thread.start()
}

func parseObject(_ line: Data) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: line)) as? [String: Any]
}

/// Serial writer into a pipe that never blocks the caller. Close is ordered after pending
/// writes. When more than `limit` bytes are queued (the reader stalled), new data is
/// dropped and `onOverflow` fires once.
final class PipeWriter {
    private let queue = DispatchQueue(label: "iwannaknow.pcm-writer")
    private var handle: FileHandle?
    private let limit: Int
    private let onOverflow: () -> Void
    private let lock = NSLock()
    private var pending = 0
    private var overflowed = false

    init(_ handle: FileHandle, limit: Int, onOverflow: @escaping () -> Void) {
        self.handle = handle
        self.limit = limit
        self.onOverflow = onOverflow
    }

    func write(_ data: Data) {
        lock.lock()
        let accept = !overflowed && pending + data.count <= limit
        if accept { pending += data.count } else if !overflowed { overflowed = true; onOverflow() }
        lock.unlock()
        guard accept else { return }
        queue.async {
            defer { self.lock.lock(); self.pending -= data.count; self.lock.unlock() }
            guard let handle = self.handle else { return }
            do { try handle.write(contentsOf: data) } catch {
                log("engine input closed")
                try? handle.close()
                self.handle = nil
            }
        }
    }

    func close() {
        queue.async {
            try? self.handle?.close()
            self.handle = nil
        }
    }
}
