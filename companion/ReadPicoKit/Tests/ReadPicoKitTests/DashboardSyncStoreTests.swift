/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：看板同步存储测试：本地/同步双写、云端较新胜出、本地较新胜出、时间相等
 * 保留本地、损坏文件回退与空目录。
 *
 * English: Dashboard sync store tests: local/shared double-write, newer shared wins,
 * newer local wins, ties keep local, corrupt files fall back and empty roots.
 *
 * 冻结：全部写在临时目录；不碰真实用户数据。
 * Frozen: Everything lives in a temporary directory; real user data is untouched.
 */

import Foundation
import XCTest

@testable import ReadPicoKit

final class DashboardSyncStoreTests: XCTestCase {
    private var root: URL!
    private var localURL: URL!
    private var syncRoot: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("DashboardSyncStoreTests-\(UUID().uuidString)", isDirectory: true)
        localURL = root.appendingPathComponent("Local/dashboard-editor.json")
        syncRoot = root.appendingPathComponent("Sync", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func store() -> DashboardSyncStore {
        DashboardSyncStore(localURL: localURL, syncDirectory: syncRoot)
    }

    private func sharedURL() -> URL {
        syncRoot.appendingPathComponent("Dashboard/dashboard.json")
    }

    private func document(_ title: String, updated: String? = nil) -> DashboardDocument {
        DashboardDocument(
            title: title,
            updated: updated,
            blocks: [DashboardDocument.Block(
                type: DashboardDocument.Kind.list.rawValue,
                items: [DashboardDocument.Item(text: "任务-\(title)")]
            )]
        )
    }

    /// 直接写一份 JSON 并指定修改时间，模拟另一台设备的写入。
    /// Write one JSON file with an explicit modification date, standing in for another device.
    private func write(_ document: DashboardDocument, to url: URL, at date: Date) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(document).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
    }

    /* ---- 双写 / Double write ---- */

    func testSaveWritesLocalAndShared() throws {
        let store = self.store()
        store.save(document("双写"))

        XCTAssertTrue(FileManager.default.fileExists(atPath: localURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedURL().path))
        XCTAssertEqual(store.syncFileURL, sharedURL())
        XCTAssertEqual(store.load()?.title, "双写")

        let shared = try DashboardDocument.decode(Data(contentsOf: sharedURL()))
        XCTAssertEqual(shared.title, "双写")
    }

    func testWithoutSyncDirectoryOnlyLocalIsWritten() throws {
        let store = DashboardSyncStore(localURL: localURL)
        store.save(document("仅本地"))

        XCTAssertTrue(FileManager.default.fileExists(atPath: localURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: sharedURL().path))
        XCTAssertNil(store.syncFileURL)
        XCTAssertEqual(store.load()?.title, "仅本地")
        XCTAssertEqual(store.loadSnapshot()?.source, .local)
    }

    /* ---- 时间合并 / Timestamp merge ---- */

    func testNewerSharedWins() throws {
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        let new = Date(timeIntervalSince1970: 1_700_000_100)
        try write(document("本地"), to: localURL, at: old)
        try write(document("云端"), to: sharedURL(), at: new)

        let snapshot = store().loadSnapshot()
        XCTAssertEqual(snapshot?.document.title, "云端")
        XCTAssertEqual(snapshot?.source, .shared)
    }

    func testNewerLocalWins() throws {
        let old = Date(timeIntervalSince1970: 1_700_000_000)
        let new = Date(timeIntervalSince1970: 1_700_000_100)
        try write(document("本地"), to: localURL, at: new)
        try write(document("云端"), to: sharedURL(), at: old)

        let snapshot = store().loadSnapshot()
        XCTAssertEqual(snapshot?.document.title, "本地")
        XCTAssertEqual(snapshot?.source, .local)
    }

    func testEqualTimestampsKeepLocal() throws {
        let stamp = Date(timeIntervalSince1970: 1_700_000_000)
        try write(document("本地"), to: localURL, at: stamp)
        try write(document("云端"), to: sharedURL(), at: stamp)

        let snapshot = store().loadSnapshot()
        XCTAssertEqual(snapshot?.document.title, "本地")
        XCTAssertEqual(snapshot?.source, .local)
    }

    func testUpdatedLabelBreaksFileDateTie() throws {
        let stamp = Date(timeIntervalSince1970: 1_700_000_000)
        let fileDate = stamp.addingTimeInterval(-86_400)
        let older = DashboardDocument.timestamp(for: stamp)
        let newer = DashboardDocument.timestamp(for: stamp.addingTimeInterval(3600))
        try write(document("本地", updated: older), to: localURL, at: fileDate)
        try write(document("云端", updated: newer), to: sharedURL(), at: fileDate)

        XCTAssertEqual(store().load()?.title, "云端")
    }

    func testUpdatedLabelIsParsed() {
        let date = DashboardSyncStore.parseTimestamp("2026-11-29 09:05")
        XCTAssertNotNil(date)
        XCTAssertEqual(DashboardDocument.timestamp(for: date!), "2026-11-29 09:05")
        XCTAssertNil(DashboardSyncStore.parseTimestamp("not a date"))
        XCTAssertNil(DashboardSyncStore.parseTimestamp("  "))
    }

    /* ---- 损坏与缺失 / Corrupt and missing ---- */

    func testCorruptLocalFallsBackToShared() throws {
        try FileManager.default.createDirectory(
            at: localURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("not json".utf8).write(to: localURL)
        try write(document("云端"), to: sharedURL(), at: Date())

        let snapshot = store().loadSnapshot()
        XCTAssertEqual(snapshot?.document.title, "云端")
        XCTAssertEqual(snapshot?.source, .shared)
    }

    func testCorruptSharedFallsBackToLocal() throws {
        try write(document("本地"), to: localURL, at: Date())
        try FileManager.default.createDirectory(
            at: sharedURL().deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("{broken".utf8).write(to: sharedURL())

        let snapshot = store().loadSnapshot()
        XCTAssertEqual(snapshot?.document.title, "本地")
        XCTAssertEqual(snapshot?.source, .local)
    }

    func testBothCorruptReturnsNil() throws {
        try FileManager.default.createDirectory(
            at: localURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("not json".utf8).write(to: localURL)
        try FileManager.default.createDirectory(
            at: sharedURL().deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("not json".utf8).write(to: sharedURL())

        XCTAssertNil(store().load())
    }

    func testEmptyRootsReturnNil() {
        let store = self.store()
        XCTAssertNil(store.load())
        XCTAssertNil(store.loadSnapshot())
    }

    func testSaveRecoversFromCorruptLocal() throws {
        try FileManager.default.createDirectory(
            at: localURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try Data("not json".utf8).write(to: localURL)

        let store = self.store()
        store.save(document("恢复"))
        XCTAssertEqual(store.load()?.title, "恢复")
        XCTAssertEqual(try DashboardDocument.decode(Data(contentsOf: sharedURL())).title, "恢复")
    }

    func testSwitchSyncDirectory() throws {
        let otherRoot = root.appendingPathComponent("Other", isDirectory: true)
        let store = DashboardSyncStore(localURL: localURL, syncDirectory: syncRoot)
        store.save(document("第一处"))
        store.setSyncDirectory(otherRoot)
        store.save(document("第二处"))

        let otherURL = otherRoot.appendingPathComponent("Dashboard/dashboard.json")
        XCTAssertEqual(try DashboardDocument.decode(Data(contentsOf: otherURL)).title, "第二处")
        XCTAssertEqual(try DashboardDocument.decode(Data(contentsOf: sharedURL())).title, "第一处")

        store.setSyncDirectory(nil)
        XCTAssertNil(store.syncFileURL)
        XCTAssertEqual(store.load()?.title, "第二处")
    }
}
