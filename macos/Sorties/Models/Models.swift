import Foundation

// MARK: - JSON helpers

enum JSONValue: Codable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null; return }
        if let v = try? container.decode(Bool.self) { self = .bool(v); return }
        if let v = try? container.decode(Double.self) { self = .number(v); return }
        if let v = try? container.decode(String.self) { self = .string(v); return }
        if let v = try? container.decode([String: JSONValue].self) { self = .object(v); return }
        if let v = try? container.decode([JSONValue].self) { self = .array(v); return }
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON")
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let v): try container.encode(v)
        case .number(let v): try container.encode(v)
        case .bool(let v): try container.encode(v)
        case .object(let v): try container.encode(v)
        case .array(let v): try container.encode(v)
        case .null: try container.encodeNil()
        }
    }

    var stringValue: String? {
        if case .string(let v) = self { return v }
        return nil
    }
}

extension Dictionary where Key == String, Value == JSONValue {
    func toAnyDictionary() -> [String: Any] {
        reduce(into: [:]) { result, pair in
            result[pair.key] = pair.value.toAny()
        }
    }
}

extension JSONValue {
    func toAny() -> Any {
        switch self {
        case .string(let v): return v
        case .number(let v): return v
        case .bool(let v): return v
        case .object(let v): return v.mapValues { $0.toAny() }
        case .array(let v): return v.map { $0.toAny() }
        case .null: return NSNull()
        }
    }
}

// MARK: - Domain models (API-compatible shapes)

struct ProjectSummary: Codable, Identifiable, Hashable {
    var slug: String
    var name: String
    var color: String
    var createdAt: String
    var archived: Bool
    var total: Int?
    var done: Int?
    var openRisks: Int?
    var updatedAt: String?

    var id: String { slug }
}

struct ProjectMeta: Codable, Equatable {
    var title: String
    var subtitle: String
    var environment: String
    var updatedAt: String
    var seq: SeqCounters

    struct SeqCounters: Codable, Equatable {
        var task: Int
        var risk: Int
        var workstream: Int
        var milestone: Int
        var subtask: Int
    }
}

struct TagItem: Codable, Identifiable, Hashable {
    var name: String
    var description: String?
    var id: String { name }
}

struct CheckItem: Codable, Identifiable, Hashable {
    var id: String
    var text: String
    var notes: String?
    var done: Bool
}

struct Objective: Codable, Identifiable, Hashable {
    var id: String
    var title: String
    var workstream: String
    var milestone: String
    var owner: String
    var due: String
    var priority: String
    var status: String
    var notes: String
    var tags: [String]
    var subtasks: [CheckItem]
    var cancelledReason: String?

    static func blank(id: String, title: String) -> Objective {
        Objective(
            id: id,
            title: title,
            workstream: "",
            milestone: "",
            owner: "",
            due: "",
            priority: "medium",
            status: "todo",
            notes: "",
            tags: [],
            subtasks: [],
            cancelledReason: nil
        )
    }
}

struct Hazard: Codable, Identifiable, Hashable {
    var id: String
    var risk: String
    var impact: String
    var status: String
    var mitigation: String
}

struct Track: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var owner: String
    var purpose: String
    var status: String
}

struct Waypoint: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var target: String
    var exit: String
    var status: String
}

struct ProjectDocument: Codable, Equatable {
    var meta: ProjectMeta
    var tags: [TagItem]
    var workstreams: [Track]
    var milestones: [Waypoint]
    var tasks: [Objective]
    var risks: [Hazard]

    static func empty(title: String) -> ProjectDocument {
        ProjectDocument(
            meta: ProjectMeta(
                title: title,
                subtitle: "",
                environment: "",
                updatedAt: ISO8601DateFormatter().string(from: Date()),
                seq: .init(task: 0, risk: 0, workstream: 0, milestone: 0, subtask: 0)
            ),
            tags: [],
            workstreams: [],
            milestones: [],
            tasks: [],
            risks: []
        )
    }
}

struct AuthUser: Codable, Hashable {
    var id: String
    var username: String
    var displayName: String
    var role: String
    var accent: String?
}

struct AuthSession: Codable, Hashable {
    var token: String
    var expiresAt: String?
    var user: AuthUser
}

struct ServerMeta: Codable {
    var authRequired: Bool?
    var multiUser: Bool?
    var setupAvailable: Bool?
    var version: String?
}

struct OverviewPayload: Codable {
    var projects: [ProjectSummary]
    var attention: AttentionBuckets?

    struct AttentionList: Codable {
        var total: Int?
        var items: [AttentionItem]?
    }

    struct AttentionBuckets: Codable {
        var overdue: AttentionList?
        var dueSoon: AttentionList?
        var blocked: AttentionList?
        var risks: AttentionList?
        // Local offline builder may still emit openRisks as a flat list alias.
        var openRisks: [AttentionItem]?
    }

    struct AttentionItem: Codable, Identifiable, Hashable {
        var projectSlug: String?
        var slug: String?
        var project: String?
        var itemId: String?
        var title: String?
        var risk: String?
        var due: String?
        var status: String?

        enum CodingKeys: String, CodingKey {
            case projectSlug, slug, project, title, risk, due, status
            case itemId = "id"
        }

        var resolvedSlug: String? { projectSlug ?? slug }

        var id: String {
            "\(resolvedSlug ?? project ?? "")-\(itemId ?? title ?? risk ?? UUID().uuidString)"
        }
    }
}

struct AppPreferences: Codable {
    var connectionMode: ConnectionMode
    var serverURL: String

    static let `default` = AppPreferences(connectionMode: .standalone, serverURL: "http://localhost:4173")
}

// MARK: - Product copy helpers

enum SortiesCopy {
    static let project = "Sortie"
    static let task = "Objective"
    static let subtask = "Check"
    static let workstream = "Track"
    static let milestone = "Waypoint"
    static let risk = "Hazard"
    static let readyRoom = "Ready Room"
}
