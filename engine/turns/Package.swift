// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Turns",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git",
                 revision: "e2097ea7cca9e1457c927d16e3aea97053f0e3b0", traits: ["Diarizer"])
    ],
    targets: [.executableTarget(name: "Turns", dependencies: ["FluidAudio"])]
)
