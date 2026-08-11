import Foundation
import Combine

/// Connection mode for the Mac client.
/// - standalone: local JSON store only; works fully offline.
/// - connected: optional central Sorties server; offline-first with sync queue.
enum ConnectionMode: String, Codable, CaseIterable, Identifiable {
    case standalone
    case connected

    var id: String { rawValue }

    var label: String {
        switch self {
        case .standalone: return "Standalone (this Mac only)"
        case .connected: return "Connect to Sorties server"
        }
    }
}

@MainActor
final class AppModel: ObservableObject {
    @Published var connectionMode: ConnectionMode
    @Published var serverURL: String
    @Published var isOnline: Bool = true
    @Published var isSyncing: Bool = false
    @Published var lastSyncAt: Date?
    @Published var syncError: String?
    @Published var pendingCount: Int = 0
    @Published var conflicts: [SyncConflict] = []

    @Published var registry: [ProjectSummary] = []
    @Published var selectedSlug: String?
    @Published var currentDocument: ProjectDocument?
    @Published var overview: OverviewPayload?
    @Published var session: AuthSession?
    @Published var meta: ServerMeta?

    @Published var presentNewSortie = false
    @Published var presentNewObjective = false
    @Published var presentConnectionSettings = false
    @Published var presentLogin = false

    let store: LocalStore
    let api: SortiesAPIClient
    let syncEngine: SyncEngine

    private var reachability = ReachabilityMonitor()
    private var cancellables = Set<AnyCancellable>()

    init(store: LocalStore = LocalStore(), api: SortiesAPIClient = SortiesAPIClient()) {
        self.store = store
        self.api = api
        self.syncEngine = SyncEngine(store: store, api: api)

        let prefs = store.loadPreferences()
        self.connectionMode = prefs.connectionMode
        self.serverURL = prefs.serverURL
        self.session = store.loadSession()

        api.baseURL = Self.normalizedBaseURL(prefs.serverURL)
        api.token = session?.token

        reachability.$isOnline
            .receive(on: DispatchQueue.main)
            .sink { [weak self] online in
                guard let self else { return }
                self.isOnline = online
                if online, self.connectionMode == .connected {
                    Task { await self.syncNow() }
                }
            }
            .store(in: &cancellables)

        Task { await bootstrap() }
    }

    func bootstrap() async {
        do {
            try store.ensureReady()
            registry = try store.loadRegistry()
            pendingCount = try store.loadPendingMutations().count
            if selectedSlug == nil {
                selectedSlug = registry.first(where: { !$0.archived })?.slug
            }
            if let slug = selectedSlug {
                currentDocument = try store.loadProject(slug: slug)
            }
            if connectionMode == .connected, isOnline {
                await syncNow()
            } else {
                overview = OverviewBuilder.build(registry: registry, store: store)
            }
        } catch {
            syncError = error.localizedDescription
        }
    }

    func selectSortie(_ slug: String) {
        selectedSlug = slug
        do {
            currentDocument = try store.loadProject(slug: slug)
        } catch {
            syncError = error.localizedDescription
        }
    }

    func setConnection(mode: ConnectionMode, serverURL: String) async {
        connectionMode = mode
        self.serverURL = serverURL
        api.baseURL = Self.normalizedBaseURL(serverURL)
        store.savePreferences(AppPreferences(connectionMode: mode, serverURL: serverURL))
        if mode == .connected {
            presentLogin = session == nil
            await syncNow()
        } else {
            syncError = nil
            overview = OverviewBuilder.build(registry: registry, store: store)
        }
    }

    func login(username: String, password: String) async {
        do {
            let result = try await api.login(username: username, password: password)
            session = result
            store.saveSession(result)
            api.token = result.token
            presentLogin = false
            await syncNow()
        } catch {
            syncError = error.localizedDescription
        }
    }

    func logout() async {
        if connectionMode == .connected, isOnline {
            try? await api.logout()
        }
        session = nil
        store.saveSession(nil)
        api.token = nil
    }

    func createSortie(name: String, color: String?) async {
        do {
            let summary = try await syncEngine.createSortie(name: name, color: color, mode: connectionMode)
            registry = try store.loadRegistry()
            selectSortie(summary.slug)
            presentNewSortie = false
            pendingCount = try store.loadPendingMutations().count
            if connectionMode == .connected, isOnline {
                await syncNow()
            }
        } catch {
            syncError = error.localizedDescription
        }
    }

    func createObjective(title: String) async {
        guard let slug = selectedSlug else { return }
        do {
            _ = try await syncEngine.mutate(
                slug: slug,
                mutation: PendingMutation(
                    op: .create,
                    collection: .tasks,
                    tempId: LocalStore.makeTempId(),
                    body: [
                        "title": .string(title),
                        "status": .string("todo"),
                        "priority": .string("medium"),
                    ]
                ),
                mode: connectionMode,
                online: isOnline
            )
            currentDocument = try store.loadProject(slug: slug)
            registry = try store.loadRegistry()
            pendingCount = try store.loadPendingMutations().count
            presentNewObjective = false
            if connectionMode == .connected, isOnline {
                await syncNow()
            }
        } catch {
            syncError = error.localizedDescription
        }
    }

    func patchObjective(id: String, fields: [String: JSONValue]) async {
        guard let slug = selectedSlug else { return }
        do {
            _ = try await syncEngine.mutate(
                slug: slug,
                mutation: PendingMutation(op: .patch, collection: .tasks, id: id, body: fields),
                mode: connectionMode,
                online: isOnline
            )
            currentDocument = try store.loadProject(slug: slug)
            pendingCount = try store.loadPendingMutations().count
            if connectionMode == .connected, isOnline {
                await syncNow()
            }
        } catch {
            syncError = error.localizedDescription
        }
    }

    func openOrCreateReadyRoom() async {
        let display = session?.user.displayName ?? session?.user.username ?? NSFullUserName()
        let name = "Ready Room · \(display)"
        if let existing = registry.first(where: { $0.name == name }) {
            selectSortie(existing.slug)
            return
        }
        await createSortie(name: name, color: "#3D8bfd")
    }

    func syncNow() async {
        guard connectionMode == .connected else { return }
        guard isOnline else {
            syncError = "Offline — changes are saved locally and will sync when reconnected."
            return
        }
        isSyncing = true
        syncError = nil
        defer { isSyncing = false }
        do {
            let result = try await syncEngine.syncAll(tokenRequired: meta?.authRequired ?? true)
            registry = try store.loadRegistry()
            if let slug = selectedSlug {
                currentDocument = try store.loadProject(slug: slug)
            }
            overview = result.overview
            meta = result.meta
            conflicts = result.conflicts
            pendingCount = try store.loadPendingMutations().count
            lastSyncAt = Date()
        } catch {
            syncError = error.localizedDescription
        }
    }

    private static func normalizedBaseURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            return URL(string: trimmed)
        }
        return URL(string: "https://\(trimmed)")
    }
}
