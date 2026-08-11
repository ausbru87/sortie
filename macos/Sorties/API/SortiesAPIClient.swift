import Foundation

struct MutationResponse {
    var createdId: String?
    var etag: String?
    var body: Data?
}

enum APIError: Error, LocalizedError {
    case notConfigured
    case http(status: Int, body: String)
    case decoding(Error)
    case transport(Error)

    var statusCode: Int? {
        if case .http(let status, _) = self { return status }
        return nil
    }

    var errorDescription: String? {
        switch self {
        case .notConfigured:
            return "No Sorties server URL configured."
        case .http(let status, let body):
            return "Server error \(status): \(body)"
        case .decoding(let error):
            return "Could not decode response: \(error.localizedDescription)"
        case .transport(let error):
            return error.localizedDescription
        }
    }
}

final class SortiesAPIClient {
    var baseURL: URL?
    var token: String?

    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(session: URLSession = .shared) {
        self.session = session
    }

    func fetchMeta() async throws -> ServerMeta {
        try await get(path: "/api/v1/meta")
    }

    func login(username: String, password: String) async throws -> AuthSession {
        struct LoginBody: Encodable { var username: String; var password: String }
        struct LoginResponse: Decodable {
            var token: String
            var expiresAt: String?
            var user: AuthUser
        }
        let res: LoginResponse = try await post(
            path: "/api/v1/auth/login",
            body: LoginBody(username: username, password: password),
            authed: false
        )
        return AuthSession(token: res.token, expiresAt: res.expiresAt, user: res.user)
    }

    func logout() async throws {
        let _: Empty = try await post(path: "/api/v1/auth/logout", body: Optional<String>.none, authed: true)
    }

    func listProjects() async throws -> [ProjectSummary] {
        struct Envelope: Decodable { var projects: [ProjectSummary] }
        let env: Envelope = try await get(path: "/api/v1/projects")
        return env.projects
    }

    func createProject(name: String, color: String?) async throws -> ProjectSummary {
        struct Body: Encodable { var name: String; var color: String? }
        return try await post(path: "/api/v1/projects", body: Body(name: name, color: color), authed: true)
    }

    func fetchState(slug: String) async throws -> (ProjectDocument, String?) {
        let (data, response) = try await rawRequest(
            method: "GET",
            path: "/api/v1/projects/\(slug)/state",
            body: nil as Data?,
            authed: true,
            ifMatch: nil
        )
        let doc = try decoder.decode(ProjectDocument.self, from: data)
        let etag = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "ETag")
        return (doc, etag)
    }

    func fetchOverview() async throws -> OverviewPayload {
        try await get(path: "/api/v1/overview")
    }

    func perform(mutation: PendingMutation, etag: String?) async throws -> MutationResponse {
        let path: String
        let method: String
        switch mutation.op {
        case .create:
            method = "POST"
            path = "/api/v1/projects/\(mutation.slug)/\(mutation.collection.rawValue)"
        case .patch:
            method = "PATCH"
            path = "/api/v1/projects/\(mutation.slug)/\(mutation.collection.rawValue)/\(mutation.itemId ?? "")"
        case .delete:
            method = "DELETE"
            path = "/api/v1/projects/\(mutation.slug)/\(mutation.collection.rawValue)/\(mutation.itemId ?? "")"
        }

        var bodyData: Data?
        if mutation.op != .delete {
            var payload = mutation.body
            payload.removeValue(forKey: "id")
            payload.removeValue(forKey: "_bootstrapProject")
            bodyData = try jsonObjectData(payload)
        }

        let (data, response) = try await rawRequest(
            method: method,
            path: path,
            body: bodyData,
            authed: true,
            ifMatch: etag
        )
        let http = response as? HTTPURLResponse
        let newEtag = http?.value(forHTTPHeaderField: "ETag")
        var createdId: String?
        if mutation.op == .create, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            createdId = obj["id"] as? String
        }
        return MutationResponse(createdId: createdId, etag: newEtag, body: data)
    }

    // MARK: - Internals

    private struct Empty: Decodable {}

    private func get<T: Decodable>(path: String) async throws -> T {
        let (data, _) = try await rawRequest(method: "GET", path: path, body: nil as Data?, authed: true, ifMatch: nil)
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }

    private func post<Body: Encodable, T: Decodable>(path: String, body: Body?, authed: Bool) async throws -> T {
        let dataBody = try body.map { try encoder.encode($0) }
        let (data, response) = try await rawRequest(
            method: "POST",
            path: path,
            body: dataBody,
            authed: authed,
            ifMatch: nil
        )
        if (response as? HTTPURLResponse)?.statusCode == 204 {
            // logout etc.
            if T.self == Empty.self {
                return Empty() as! T
            }
        }
        if data.isEmpty, T.self == Empty.self {
            return Empty() as! T
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding(error)
        }
    }

    private func rawRequest(
        method: String,
        path: String,
        body: Data?,
        authed: Bool,
        ifMatch: String?
    ) async throws -> (Data, URLResponse) {
        guard let baseURL else { throw APIError.notConfigured }
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else {
            throw APIError.notConfigured
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if authed, let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let ifMatch {
            request.setValue(ifMatch, forHTTPHeaderField: "If-Match")
        }

        do {
            let (data, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                let text = String(data: data, encoding: .utf8) ?? ""
                throw APIError.http(status: http.statusCode, body: text)
            }
            return (data, response)
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.transport(error)
        }
    }

    private func jsonObjectData(_ body: [String: JSONValue]) throws -> Data {
        let any = body.mapValues { $0.toAny() }
        return try JSONSerialization.data(withJSONObject: any, options: [])
    }
}
