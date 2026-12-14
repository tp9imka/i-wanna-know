import AppKit
import Carbon

/// Long captions keep their newest words visible.
let currentCaptionChars = 240
let priorCaptionChars = 150

/// BB can change these; the defaults are the original look.
struct OverlayStyle {
    /// Current caption point size. Prior captions scale with it (15 pt at 22 pt).
    var font = 22.0
    /// Backdrop alpha.
    var opacity = 0.92
    /// Captions shown: the current one plus `lines - 1` prior ones.
    var lines = 3
}

private final class Backdrop: NSView {
    var opacity = OverlayStyle().opacity { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        NSColor(white: 0.08, alpha: opacity).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 10, yRadius: 10).fill()
    }
}

/// Compact always-on-top caption panel. It never takes focus from the app the user is in.
final class Overlay: NSObject, NSWindowDelegate {
    var onPauseToggle: (() -> Void)?
    var onStop: (() -> Void)?

    private let panel: NSPanel
    private let canShow: Bool
    private let dot = NSTextField(labelWithString: "●")
    private let statusLabel = NSTextField(labelWithString: "Idle")
    private let prior = NSTextField(wrappingLabelWithString: "")
    private let current = NSTextField(wrappingLabelWithString: "")
    private let pauseButton = NSButton(title: "Pause", target: nil, action: nil)
    private let stopButton = NSButton(title: "Stop", target: nil, action: nil)
    private let backdrop = Backdrop()
    var style = OverlayStyle() {
        didSet {
            current.font = .systemFont(ofSize: style.font, weight: .semibold)
            prior.font = .systemFont(ofSize: (style.font * 15 / 22).rounded())
            backdrop.opacity = style.opacity
            prior.maximumNumberOfLines = max(4, style.lines - 1)
            if style.lines != oldValue.lines || style.font != oldValue.font {
                let height = 80 + style.font * (3 + Double(style.lines - 1))
                panel.setContentSize(NSSize(width: panel.frame.width, height: max(200, height)))
            }
        }
    }

    init(canShow: Bool) {
        self.canShow = canShow
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 640, height: 200),
                        styleMask: [.titled, .closable, .resizable, .utilityWindow, .hudWindow, .nonactivatingPanel],
                        backing: .buffered, defer: true)
        super.init()
        panel.title = "I Wanna Know"
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.minSize = NSSize(width: 360, height: 140)
        panel.delegate = self

        statusLabel.font = .systemFont(ofSize: 13, weight: .medium)
        statusLabel.textColor = .white
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        dot.font = .systemFont(ofSize: 13)
        prior.font = .systemFont(ofSize: (style.font * 15 / 22).rounded())
        prior.textColor = NSColor(white: 0.72, alpha: 1)
        prior.maximumNumberOfLines = 4
        current.font = .systemFont(ofSize: style.font, weight: .semibold)
        current.textColor = .white
        current.maximumNumberOfLines = 4
        for label in [prior, current] {
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            label.preferredMaxLayoutWidth = 600
        }
        pauseButton.target = self
        pauseButton.action = #selector(pauseClicked)
        stopButton.target = self
        stopButton.action = #selector(stopClicked)
        for button in [pauseButton, stopButton] { button.controlSize = .small; button.bezelStyle = .rounded }

        let header = NSStackView(views: [dot, statusLabel, NSView(), pauseButton, stopButton])
        header.spacing = 6
        let stack = NSStackView(views: [header, prior, current])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 10, left: 14, bottom: 12, right: 14)
        stack.translatesAutoresizingMaskIntoConstraints = false
        header.translatesAutoresizingMaskIntoConstraints = false

        backdrop.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: backdrop.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: backdrop.trailingAnchor),
            stack.topAnchor.constraint(equalTo: backdrop.topAnchor),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: backdrop.bottomAnchor),
            header.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -28),
        ])
        panel.contentView = backdrop
        render(status: .idle, message: nil, finishing: false, segments: [], hideEnglish: true, speakerNames: [:])
    }

    func show() {
        guard canShow, !panel.isVisible else { return }
        if let screen = NSScreen.main?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: screen.midX - panel.frame.width / 2, y: screen.minY + 60))
        }
        panel.orderFrontRegardless()
    }

    func toggle() {
        if panel.isVisible { panel.orderOut(nil) } else { show() }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        panel.orderOut(nil)
        return false
    }

    func render(status: Status, message: String?, finishing: Bool, segments: [Segment], hideEnglish: Bool,
                speakerNames: [String: String]) {
        let (text, color): (String, NSColor) = switch status {
        case .idle: ("Idle", .systemGray)
        case .starting: ("Starting…", .systemYellow)
        case .listening: ("Listening", .systemGreen)
        case .paused: ("Paused", .systemOrange)
        case .stopped: (finishing ? "Stopped - finishing last words…" : "Stopped", .systemGray)
        case .error: ("Error: \(message ?? "unknown")", .systemRed)
        }
        statusLabel.stringValue = text
        statusLabel.toolTip = text
        dot.textColor = color

        pauseButton.title = status == .paused ? "Resume" : "Pause"
        pauseButton.isEnabled = [.starting, .listening, .paused].contains(status)
        stopButton.isEnabled = pauseButton.isEnabled

        // Captions show only the English translation; BB keeps the original text.
        let visible = segments.filter {
            !(hideEnglish && $0.language == "en") && !$0.english.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard let last = visible.last else {
            prior.stringValue = ""
            current.stringValue = status == .listening ? "Listening for speech…" : ""
            return
        }
        prior.stringValue = visible.dropLast().suffix(style.lines - 1)
            .map { caption($0, limit: priorCaptionChars, names: speakerNames) }.joined(separator: "\n")
        current.stringValue = caption(last, limit: currentCaptionChars, names: speakerNames) + (last.final ? "" : " …")
    }

    private func caption(_ s: Segment, limit: Int, names: [String: String]) -> String {
        var text = s.english.trimmingCharacters(in: .whitespacesAndNewlines)
        if let speaker = s.speaker, !speaker.isEmpty { text = "\(names[speaker] ?? speaker): \(text)" }
        return text.count > limit ? "…" + text.suffix(limit) : text
    }

    @objc private func pauseClicked() { onPauseToggle?() }
    @objc private func stopClicked() { onStop?() }

    /// Test aid: IWK_SNAPSHOT=<path.png> writes the caption view on quit.
    func writeSnapshotIfRequested() {
        guard let path = ProcessInfo.processInfo.environment["IWK_SNAPSHOT"], let view = panel.contentView else { return }
        view.layoutSubtreeIfNeeded()
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    }
}

/// Global Option+Shift+K. Carbon hot keys need no Accessibility permission.
enum HotKey {
    private static var action: (() -> Void)?
    private static var ref: EventHotKeyRef?

    static func register(_ action: @escaping () -> Void) {
        self.action = action
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { HotKey.action?() }
            return noErr
        }, 1, &spec, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x4957_4B4E), id: 1)
        let status = RegisterEventHotKey(UInt32(kVK_ANSI_K), UInt32(optionKey | shiftKey), id,
                                         GetApplicationEventTarget(), 0, &ref)
        if status != noErr { log("global shortcut Option+Shift+K unavailable (\(status))") }
    }
}
