import Foundation
import os

/// 把探测结果同时写到 os_log（`log stream` 可见）和 App 沙盒 Documents/ 下的文件（命令行可读）
final class SpikeLog {
    static let shared = SpikeLog()

    var launchCount = 0
    private let logger = Logger(subsystem: "local.spike.ncespike", category: "spike")
    private let queue = DispatchQueue(label: "spike-log")
    let documentsURL: URL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]

    private init() {}

    /// 追加一行到 Documents/spike-log.txt
    func write(_ message: String) {
        logger.log("[SPIKE] \(message, privacy: .public)")
        let line = "\(ISO8601DateFormatter().string(from: Date())) [run\(launchCount)] \(message)\n"
        append(line, to: "spike-log.txt")
    }

    /// 覆盖写一个 JSON 文件到 Documents/
    func writeJSON(_ object: Any, to fileName: String) {
        queue.async {
            do {
                let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: self.documentsURL.appendingPathComponent(fileName), options: .atomic)
            } catch {
                self.logger.error("[SPIKE] writeJSON \(fileName, privacy: .public) failed: \(String(describing: error), privacy: .public)")
            }
        }
    }

    func append(_ text: String, to fileName: String) {
        queue.async {
            let url = self.documentsURL.appendingPathComponent(fileName)
            guard let data = text.data(using: .utf8) else { return }
            if let handle = try? FileHandle(forWritingTo: url) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                do {
                    try data.write(to: url)
                } catch {
                    self.logger.error("[SPIKE] append failed: \(String(describing: error), privacy: .public)")
                }
            }
        }
    }
}
