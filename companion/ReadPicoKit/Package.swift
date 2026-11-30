// swift-tools-version: 5.9
// SPDX-FileCopyrightText: 2026 mindreset
// SPDX-License-Identifier: Apache-2.0
//
// 本地 Swift Package：ReadPicoKit 是 Mac 与 iOS 共用的核心，
// readpico-cli 是打通用命令行工具，测试跑 swift test。
// Local Swift package: ReadPicoKit is the shared core for the Mac and iOS apps,
// readpico-cli is the bring-up command line tool, tests run via swift test.
//
// 冻结：ReadPicoKit 只用 Foundation/CoreGraphics，不依赖 AppKit、UIKit 或 SwiftUI。
// Frozen: ReadPicoKit uses Foundation/CoreGraphics only; no AppKit, UIKit or SwiftUI.

import PackageDescription

let package = Package(
    name: "ReadPicoKit",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [
        .library(name: "ReadPicoKit", targets: ["ReadPicoKit"]),
        .executable(name: "readpico-canvas", targets: ["readpico-cli"]),
    ],
    targets: [
        .target(name: "ReadPicoKit"),
        .executableTarget(name: "readpico-cli", dependencies: ["ReadPicoKit"]),
        .testTarget(name: "ReadPicoKitTests", dependencies: ["ReadPicoKit"]),
    ]
)
