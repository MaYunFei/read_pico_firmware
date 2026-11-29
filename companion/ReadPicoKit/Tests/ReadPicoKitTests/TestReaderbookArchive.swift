/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：测试用最小 .readerbook（ZIP）构造器，只含读取端需要的中央目录与条目。
 *
 * English: Minimal .readerbook (ZIP) builder for tests; it emits only the central
 * directory and entries the reader consumes.
 *
 * 冻结：CRC 写 0，因为读取端不校验；不写注释、不写 ZIP64。
 * Frozen: CRCs stay zero because the reader does not check them; no comments and no ZIP64.
 */

import Compression
import Foundation

@testable import ReadPicoKit

enum TestReaderbookArchive {
    struct File {
        let name: String
        let data: Data
        let deflate: Bool

        init(name: String, data: Data, deflate: Bool = false) {
            self.name = name
            self.data = data
            self.deflate = deflate
        }
    }

    /// 拼一个可被 ReaderbookPackage 读取的包。/ Assemble a package ReaderbookPackage can read.
    static func make(_ files: [File]) throws -> Data {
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

    /// 把包写到临时文件并返回 URL。/ Write the archive to a temporary file and return its URL.
    static func write(_ data: Data, to directory: URL) throws -> URL {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("test.readerbook")
        try data.write(to: url, options: .atomic)
        return url
    }

    private static func rawDeflate(_ data: Data) throws -> Data {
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

    private static func put16(_ bytes: inout [UInt8], _ value: Int) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
    }

    private static func put32(_ bytes: inout [UInt8], _ value: Int) {
        bytes.append(UInt8(value & 0xff))
        bytes.append(UInt8((value >> 8) & 0xff))
        bytes.append(UInt8((value >> 16) & 0xff))
        bytes.append(UInt8((value >> 24) & 0xff))
    }
}
