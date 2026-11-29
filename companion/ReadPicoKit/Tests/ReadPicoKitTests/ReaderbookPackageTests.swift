/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：.readerbook（ZIP）只读访问测试。测试里手工拼一个小包，覆盖 stored、
 * deflate、按名字取条目和 manifest 解码；不读真实书籍。
 *
 * English: Read-only .readerbook (ZIP) tests. A small package is assembled by hand to
 * cover stored and deflated entries, lookup by name and manifest decoding; no real
 * books are read.
 *
 * 冻结：CRC 写 0，因为读取端不校验；测试包只含最小 JSON。
 * Frozen: CRCs stay zero because the reader does not check them; the package holds minimal JSON only.
 */

import Compression
import Foundation
import XCTest

@testable import ReadPicoKit

final class ReaderbookPackageTests: XCTestCase {
    private struct File {
        let name: String
        let data: Data
        let deflate: Bool
    }

    private func put16(_ bytes: inout [UInt8], _ value: Int) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
    }

    private func put32(_ bytes: inout [UInt8], _ value: Int) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
        bytes.append(UInt8((value >> 16) & 0xff))
        bytes.append(UInt8((value >> 24) & 0xff))
    }

    private func rawDeflate(_ data: Data) throws -> Data {
        let capacity = data.count + 4096
        var output = Data(count: capacity)
        let written = output.withUnsafeMutableBytes { destination -> Int in
            data.withUnsafeBytes { source -> Int in
                guard let dst = destination.bindMemory(to: UInt8.self).baseAddress,
                      let src = source.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return compression_encode_buffer(dst, capacity, src, data.count, nil, COMPRESSION_ZLIB)
            }
        }
        guard written > 0 else { throw ReaderbookError.decompression("test deflate failed") }
        return output.prefix(written)
    }

    private func archive(_ files: [File]) throws -> Data {
        var bytes: [UInt8] = []
        var central: [UInt8] = []
        for file in files {
            let name = Array(file.name.utf8)
            let stored = file.deflate ? try rawDeflate(file.data) : file.data
            let offset = bytes.count
            put32(&bytes, 0x0403_4b50)
            put16(&bytes, 20)
            put16(&bytes, 0)
            put16(&bytes, file.deflate ? 8 : 0)
            put16(&bytes, 0)
            put16(&bytes, 0)
            put32(&bytes, 0)
            put32(&bytes, stored.count)
            put32(&bytes, file.data.count)
            put16(&bytes, name.count)
            put16(&bytes, 0)
            bytes.append(contentsOf: name)
            bytes.append(contentsOf: stored)

            put32(&central, 0x0201_4b50)
            put16(&central, 20)
            put16(&central, 20)
            put16(&central, 0)
            put16(&central, file.deflate ? 8 : 0)
            put16(&central, 0)
            put16(&central, 0)
            put32(&central, 0)
            put32(&central, stored.count)
            put32(&central, file.data.count)
            put16(&central, name.count)
            put16(&central, 0)
            put16(&central, 0)
            put16(&central, 0)
            put16(&central, 0)
            put32(&central, 0)
            put32(&central, offset)
            central.append(contentsOf: name)
        }
        let centralOffset = bytes.count
        bytes.append(contentsOf: central)
        put32(&bytes, 0x0605_4b50)
        put16(&bytes, 0)
        put16(&bytes, 0)
        put16(&bytes, files.count)
        put16(&bytes, files.count)
        put32(&bytes, central.count)
        put32(&bytes, centralOffset)
        put16(&bytes, 0)
        return Data(bytes)
    }

    private func write(_ data: Data) throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("readerbook-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("book.readerbook")
        try data.write(to: url)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return url
    }

    private static let metaJSON = """
    {"book_id":"b1","title":"书名","author":"作者","version":1,"total_chapters":1,
     "chapters":[{"id":"ch01","index":1,"title":"第一章","audio_file":"audio/ch01.m4a",
                  "text_file":"chapters/ch01.json","sync_file":"sync/ch01_sync.json","duration_sec":12.5}]}
    """

    private static let chapterJSON = """
    {"chapter_id":"ch01","title":"第一章","paragraphs":[
      {"id":"p1","sentences":[{"id":"s1","text":"你好。"},{"id":"s2","text":"再见。"}]}]}
    """

    private static let syncJSON = """
    [{"sentence_id":"s1","start":0,"end":1.2},{"sentence_id":"s2","start":1.2,"end":2.5}]
    """

    private func package() throws -> ReaderbookPackage {
        let url = try write(try archive([
            File(name: "meta.json", data: Data(Self.metaJSON.utf8), deflate: false),
            File(name: "chapters/ch01.json", data: Data(Self.chapterJSON.utf8), deflate: true),
            File(name: "sync/ch01_sync.json", data: Data(Self.syncJSON.utf8), deflate: false),
        ]))
        return try ReaderbookPackage(url: url)
    }

    func testCentralDirectoryAndMethods() throws {
        let package = try package()
        XCTAssertEqual(package.entryNames, ["meta.json", "chapters/ch01.json", "sync/ch01_sync.json"])
        XCTAssertEqual(package.entries["meta.json"]?.method, 0)
        XCTAssertEqual(package.entries["chapters/ch01.json"]?.method, 8)
        XCTAssertEqual(package.entries["chapters/ch01.json"]?.uncompressedSize,
                       Self.chapterJSON.utf8.count)
    }

    func testDecodesMetaChapterAndSync() throws {
        let package = try package()
        let meta = try package.meta()
        XCTAssertEqual(meta.bookID, "b1")
        XCTAssertEqual(meta.title, "书名")
        XCTAssertEqual(meta.chapters.count, 1)
        let info = try XCTUnwrap(meta.chapters.first)
        XCTAssertEqual(info.textFile, "chapters/ch01.json")

        let chapter = try package.chapter(info)
        XCTAssertEqual(chapter.paragraphs.first?.sentences?.count, 2)

        let byID = try package.chapter(id: "ch01")
        XCTAssertEqual(byID, chapter)

        let sync = try package.sync(info)
        XCTAssertEqual(sync.count, 2)
        XCTAssertEqual(sync[1].sentenceID, "s2")
        XCTAssertEqual(try package.sync(id: "ch01"), sync)
    }

    func testEntryDataIsByteExact() throws {
        let package = try package()
        XCTAssertEqual(try package.data(for: "chapters/ch01.json"),
                       Data(Self.chapterJSON.utf8))
        XCTAssertEqual(try package.data(for: "sync/ch01_sync.json"),
                       Data(Self.syncJSON.utf8))
    }

    func testMissingEntry() throws {
        let package = try package()
        XCTAssertThrowsError(try package.data(for: "missing.json")) { error in
            XCTAssertEqual(error as? ReaderbookError, .missing("missing.json"))
        }
        XCTAssertThrowsError(try package.chapter(id: "ch99"))
    }

    func testNotAZIP() throws {
        let url = try write(Data("plain text, definitely not a zip".utf8))
        XCTAssertThrowsError(try ReaderbookPackage(url: url)) { error in
            XCTAssertEqual(error as? ReaderbookError, .notAZIP)
        }
    }

    func testUnsupportedMethod() throws {
        var bytes = try archive([File(name: "a.json", data: Data("{}".utf8), deflate: false)])
        // 中央目录第一个条目的压缩方法在 EOCD 之前；这里改的是本地头，读取端以中央目录为准。
        // The central directory drives the reader; patch its method field for the first entry.
        let centralOffset = Int(bytes[bytes.count - 6]) | (Int(bytes[bytes.count - 5]) << 8)
            | (Int(bytes[bytes.count - 4]) << 16) | (Int(bytes[bytes.count - 3]) << 24)
        bytes[centralOffset + 10] = 99
        let url = try write(Data(bytes))
        let package = try ReaderbookPackage(url: url)
        XCTAssertThrowsError(try package.data(for: "a.json")) { error in
            guard case .unsupported = error as? ReaderbookError else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }

    func testBadJSONIsReported() throws {
        let url = try write(try archive([
            File(name: "meta.json", data: Data("not json".utf8), deflate: false),
        ]))
        let package = try ReaderbookPackage(url: url)
        XCTAssertThrowsError(try package.meta()) { error in
            guard case .decoding = error as? ReaderbookError else {
                return XCTFail("unexpected error \(error)")
            }
        }
    }
}
