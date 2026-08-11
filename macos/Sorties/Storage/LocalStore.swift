import Foundation

/// Filesystem JSON store under Application Support — mirrors server document shapes
/// so standalone exports are compatible with a central Sorties `data/` tree.
final class LocalStore {
    let rootURL: URL
    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        return e
    }()
    private let decoder = JSONDecoder()

    init(rootURL: URL? = nil) {
        if let rootURL {
            self.rootURL = rootURL
        } else {
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory())
            self.rootURL = base.appendingPathComponent("Sorties", isDirectory: true)
        }
    }

    func ensureReady() throws {
        let fm = FileManager.default
        try fm.createDirectory(at: projectsDir, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: registryURL.path) {
            try writeJSON([], to: registryURL)
        }
        if !fm.fileExists(atPath: pendingURL.path) {
            try writeJSON([PendingMutation](), to: pendingURL)
        }
        if !fm.fileExists(atPath: preferencesURL.path) {
            try writeJSON(AppPreferences.default, to: preferencesURL)
        }
        if !fm.fileExists(atPath: etagsURL.path) {
            try writeJSON([String: String](), to: etagsURL)
        }
    }

    // MARK: Paths

    private var projectsDir: URL { rootURL.appendingPathComponent("projects", isDirectory: true) }
    private var registryURL: URL { rootURL.appendingPathComponent("registry.json") }
    private var pendingURL: URL { rootURL.appendingPathComponent("pending.json") }
    private var preferencesURL: URL { rootURL.appendingPathComponent("preferences.json") }
    private var sessionURL: URL { rootURL.appendingPathComponent("session.json") }
    private var etagsURL: URL { rootURL.appendingPathComponent("etags.json") }
    private var conflictsURL: URL { rootURL.appendingPathComponent("conflicts.json") }

    private func projectURL(_ slug: String) -> URL {
        projectsDir.appendingPathComponent("\(slug).json")
    }

    // MARK: Registry / projects

    func loadRegistry() throws -> [ProjectSummary] {
        try readJSON([ProjectSummary].self, from: registryURL)
    }

    func saveRegistry(_ items: [ProjectSummary]) throws {
        try writeJSON(items, to: registryURL)
    }

    func loadProject(slug: String) throws -> ProjectDocument {
        try readJSON(ProjectDocument.self, from: projectURL(slug))
    }

    func saveProject(slug: String, document: ProjectDocument) throws {
        try writeJSON(document, to: projectURL(slug))
    }

    func deleteProject(slug: String) throws {
        let url = projectURL(slug)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    // MARK: Pending mutations / etags / conflicts

    func loadPendingMutations() throws -> [PendingMutation] {
        try readJSON([PendingMutation].self, from: pendingURL)
    }

    func savePendingMutations(_ items: [PendingMutation]) throws {
        try writeJSON(items, to: pendingURL)
    }

    func enqueue(_ mutation: PendingMutation) throws {
        var items = try loadPendingMutations()
        items.append(mutation)
        try savePendingMutations(items)
    }

    func loadEtags() throws -> [String: String] {
        try readJSON([String: String].self, from: etagsURL)
    }

    func saveEtag(slug: String, etag: String?) throws {
        var map = try loadEtags()
        if let etag {
            map[slug] = etag
        } else {
            map.removeValue(forKey: slug)
        }
        try writeJSON(map, to: etagsURL)
    }

    func loadConflicts() throws -> [SyncConflict] {
        guard FileManager.default.fileExists(atPath: conflictsURL.path) else { return [] }
        return try readJSON([SyncConflict].self, from: conflictsURL)
    }

    func saveConflicts(_ items: [SyncConflict]) throws {
        try writeJSON(items, to: conflictsURL)
    }

    // MARK: Preferences / session

    func loadPreferences() -> AppPreferences {
        (try? readJSON(AppPreferences.self, from: preferencesURL)) ?? .default
    }

    func savePreferences(_ prefs: AppPreferences) {
        try? writeJSON(prefs, to: preferencesURL)
    }

    func loadSession() -> AuthSession? {
        try? readJSON(AuthSession.self, from: sessionURL)
    }

    func saveSession(_ session: AuthSession?) {
        if let session {
            try? writeJSON(session, to: sessionURL)
        } else if FileManager.default.fileExists(atPath: sessionURL.path) {
            try? FileManager.default.removeItem(at: sessionURL)
        }
    }

    // MARK: Helpers

    static func makeTempId() -> String {
        "local:\(UUID().uuidString.lowercased())"
    }

    static func slugify(_ name: String) -> String {
        let lowered = name.lowercased()
        let mapped = lowered.map { ch -> Character in
            if ch.isLetter || ch.isNumber { return ch }
            return "-"
        }
        var slug = String(mapped)
        while slug.contains("--") { slug = slug.replacingOccurrences(of: "--", with: "-") }
        slug = slug.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return slug.isEmpty ? "sortie" : slug
    }

    private func readJSON<T: Decodable>(_ type: T.Type, from url: URL) throws -> T {
        let data = try Data(contentsOf: url)
        return try decoder.decode(T.self, from: data)
    }

    private func writeJSON<T: Encodable>(_ value: T, to url: URL) throws {
        let data = try encoder.encode(value)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        let tmp = url.appendingPathExtension("tmp")
        try data.write(to: tmp, options: .atomic)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
        try FileManager.default.moveItem(at: tmp, to: url)
    }
}
