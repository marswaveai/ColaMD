import CryptoKit
import Foundation

enum DocumentCodec {
    enum Encoding: Equatable, Sendable {
        case utf8, utf16LittleEndian, utf16BigEndian

        fileprivate var foundation: String.Encoding {
            switch self {
            case .utf8: .utf8
            case .utf16LittleEndian: .utf16LittleEndian
            case .utf16BigEndian: .utf16BigEndian
            }
        }

        fileprivate var bom: [UInt8] {
            switch self {
            case .utf8: [0xEF, 0xBB, 0xBF]
            case .utf16LittleEndian: [0xFF, 0xFE]
            case .utf16BigEndian: [0xFE, 0xFF]
            }
        }
    }

    enum LineEnding: Equatable, Sendable {
        case lf, crlf, cr, mixed
    }

    struct Snapshot: Sendable {
        let text: String
        let encoding: Encoding
        let hasBOM: Bool
        let lineEnding: LineEnding
        let digest: SHA256.Digest
        let data: Data
        fileprivate let endings: [LineEnding]
    }

    static func decode(_ data: Data) throws -> Snapshot {
        let markedEncoding: Encoding? = [.utf8, .utf16LittleEndian, .utf16BigEndian]
            .first { data.starts(with: $0.bom) }
        let encoding = markedEncoding ?? unmarkedEncoding(data)
        let body = data.dropFirst(markedEncoding?.bom.count ?? 0)
        guard let decoded = String(data: body, encoding: encoding.foundation),
              decoded.data(using: encoding.foundation) == body else {
            throw ReaderError.unsupportedEncoding
        }

        let (text, endings) = normalize(decoded)
        let styles = Set(endings)
        return Snapshot(
            text: text, encoding: encoding, hasBOM: markedEncoding != nil,
            lineEnding: styles.count > 1 ? .mixed : endings.first ?? .lf,
            digest: SHA256.hash(data: data), data: data, endings: endings
        )
    }

    static func encode(_ text: String, matching snapshot: Snapshot) throws -> Data {
        let (normalized, _) = normalize(text)
        if normalized.utf8.elementsEqual(snapshot.text.utf8) {
            return snapshot.data
        }

        let old = lines(snapshot.text)
        let new = lines(normalized)
        let endings = projectedEndings(old: old, new: new, original: snapshot.endings)
        var bytes = Data()
        bytes.reserveCapacity(normalized.utf8.count)
        for (index, line) in new.enumerated() {
            bytes.append(line)
            guard index < endings.count else { continue }
            switch endings[index] {
            case .crlf: bytes.append(contentsOf: [13, 10])
            case .cr: bytes.append(13)
            case .lf, .mixed: bytes.append(10)
            }
        }

        var result = Data(snapshot.hasBOM ? snapshot.encoding.bom : [])
        if snapshot.encoding == .utf8 {
            result.append(bytes)
        } else {
            let decoded = String(decoding: bytes, as: UTF8.self)
            guard let encoded = decoded.data(using: snapshot.encoding.foundation) else {
                throw ReaderError.unsupportedEncoding
            }
            result.append(encoded)
        }
        return result
    }

    static func normalize(_ text: String) -> (String, [LineEnding]) {
        let bytes = Array(text.utf8)
        var normalized: [UInt8] = []
        var endings: [LineEnding] = []
        normalized.reserveCapacity(bytes.count)
        var index = 0
        while index < bytes.count {
            switch bytes[index] {
            case 13:
                if index + 1 < bytes.count, bytes[index + 1] == 10 {
                    endings.append(.crlf)
                    index += 1
                } else {
                    endings.append(.cr)
                }
                normalized.append(10)
            case 10:
                endings.append(.lf)
                normalized.append(10)
            default:
                normalized.append(bytes[index])
            }
            index += 1
        }
        return (String(decoding: normalized, as: UTF8.self), endings)
    }

    private static func unmarkedEncoding(_ data: Data) -> Encoding {
        guard data.count >= 2, data.count.isMultiple(of: 2) else { return .utf8 }
        var evenZeros = 0
        var oddZeros = 0
        for (index, byte) in data.prefix(4096).enumerated() where byte == 0 {
            if index.isMultiple(of: 2) {
                evenZeros += 1
            } else {
                oddZeros += 1
            }
        }
        if oddZeros > 3 * evenZeros { return .utf16LittleEndian }
        if evenZeros > 3 * oddZeros { return .utf16BigEndian }
        return .utf8
    }

    private static func lines(_ text: String) -> [Data] {
        if text.isEmpty { return [Data()] }
        return text.utf8.split(separator: 10, omittingEmptySubsequences: false).map { Data(Array($0)) }
    }

    private static func projectedEndings(old: [Data], new: [Data], original: [LineEnding]) -> [LineEnding] {
        let fallback = original.first ?? .lf
        guard new.count > 1 else { return [] }
        guard original.contains(where: { $0 != fallback }) else {
            return Array(repeating: fallback, count: new.count - 1)
        }

        let matches = lineMatches(old: old, new: new)
        var endings = Array(repeating: fallback, count: new.count - 1)
        var oldStart = 0
        var newStart = 0
        for (oldIndex, newIndex) in matches + [(old.count, new.count)] {
            // Pair replacement lines in order. Extra lines adopt the adjacent style.
            for index in min(newStart, endings.count)..<min(newIndex, endings.count) {
                let oldOffset = min(oldStart + index - newStart, max(oldStart, oldIndex - 1))
                endings[index] = original[min(oldOffset, original.count - 1)]
            }
            if newIndex < endings.count {
                endings[newIndex] = original[min(oldIndex, original.count - 1)]
            }
            oldStart = oldIndex + 1
            newStart = newIndex + 1
        }
        return endings
    }

    private static func lineMatches(old: [Data], new: [Data]) -> [(Int, Int)] {
        var first = 0
        while first < min(old.count, new.count), old[first] == new[first] { first += 1 }
        var oldEnd = old.count
        var newEnd = new.count
        while oldEnd > first, newEnd > first, old[oldEnd - 1] == new[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }

        let oldMiddle = old[first..<oldEnd]
        let newMiddle = new[first..<newEnd]
        var matches = (0..<first).map { ($0, $0) }
        if !oldMiddle.isEmpty, newMiddle.count <= 4_000_000 / oldMiddle.count {
            let diff = newMiddle.difference(from: oldMiddle)
            let removed = Set(diff.removals.compactMap { change -> Int? in
                if case let .remove(offset, _, _) = change { return offset + first }
                return nil
            })
            let inserted = Set(diff.insertions.compactMap { change -> Int? in
                if case let .insert(offset, _, _) = change { return offset + first }
                return nil
            })
            matches.append(contentsOf: zip(
                (first..<oldEnd).filter { !removed.contains($0) },
                (first..<newEnd).filter { !inserted.contains($0) }
            ))
        } else if !oldMiddle.isEmpty {
            // Bound the work for large rewrites while retaining ordered matching lines.
            var positions: [Data: [Int]] = [:]
            for index in oldMiddle.indices { positions[old[index], default: []].append(index) }
            var next = first
            for index in newMiddle.indices {
                guard let candidates = positions[new[index]] else { continue }
                var lower = 0
                var upper = candidates.count
                while lower < upper {
                    let middle = (lower + upper) / 2
                    if candidates[middle] < next { lower = middle + 1 } else { upper = middle }
                }
                guard lower < candidates.count else { continue }
                next = candidates[lower] + 1
                matches.append((candidates[lower], index))
            }
        }
        matches.append(contentsOf: zip(oldEnd..<old.count, newEnd..<new.count))
        return matches
    }
}
