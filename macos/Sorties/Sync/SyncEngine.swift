import Foundation

enum MutationOp: String, Codable {
    case create
    case patch
    case delete
}

enum MutationCollection: String, Codable {
    case tasks
    case risks
    case workstreams
    case milestones
    case tags
}

struct PendingMutation: Codable, Identifiable, Equatable {
    var id: String
    var slug: String
    var op: MutationOp
    var collection: MutationCollection
    var itemId: String?
    var tempId: String?
    var body: [String: JSONValue]
    var baseEtag: String?
    var baseSnapshot: [String: JSONValue]?
    var createdAt: String

    /// Convenience for AppModel call sites that omit slug until enqueue time.
    init(
        op: MutationOp,
        collection: MutationCollection,
        id: String? = nil,
        tempId: String? = nil,
        body: [String: JSONValue] = [:],
        baseEtag: String? = nil,
        baseSnapshot: [String: JSONValue]? = nil,
        slug: String = ""
    ) {
        self.id = UUID().uuidString
        self.slug = slug
        self.op = op
        self.collection = collection
        self.itemId = id
        self.tempId = tempId
        self.body = body
        self.baseEtag = baseEtag
        self.baseSnapshot = baseSnapshot
        self.createdAt = ISO8601DateFormatter().string(from: Date())
    }
}

struct SyncConflict: Codable, Identifiable, Equatable {
    var id: String
    var slug: String
    var reason: String
    var fields: [String]
    var mutationId: String
    var message: String
    var createdAt: String

    init(
        slug: String,
        reason: String,
        fields: [String] = [],
        mutationId: String,
        message: String
    ) {
        self.id = UUID().uuidString
        self.slug = slug
        self.reason = reason
        self.fields = fields
        self.mutationId = mutationId
        self.message = message
        self.createdAt = ISO8601DateFormatter().string(from: Date())
    }
}

struct SyncResult {
    var overview: OverviewPayload?
    var meta: ServerMeta?
    var conflicts: [SyncConflict]
}

/// Offline-first sync engine. Mirrors `lib/offline-sync.js` rules.
actor SyncEngine {
    let store: LocalStore
    let api: SortiesAPIClient

    init(store: LocalStore, api: SortiesAPIClient) {
        self.store = store
        self.api = api
    }

    func createSortie(name: String, color: String?, mode: ConnectionMode) async throws -> ProjectSummary {
        let slugBase = LocalStore.slugify(name)
        var slug = slugBase
        var registry = try store.loadRegistry()
        var n = 2
        while registry.contains(where: { $0.slug == slug }) {
            slug = "\(slugBase)-\(n)"
            n += 1
        }

        let now = ISO8601DateFormatter().string(from: Date())
        let summary = ProjectSummary(
            slug: slug,
            name: name,
            color: color ?? "#7c5cff",
            createdAt: now,
            archived: false,
            total: 0,
            done: 0,
            openRisks: 0,
            updatedAt: now
        )
        let doc = ProjectDocument.empty(title: name)
        try store.saveProject(slug: slug, document: doc)
        registry.append(summary)
        try store.saveRegistry(registry)

        if mode == .connected {
            // Queue a bootstrap create; sync will POST /projects then push collections.
            var mutation = PendingMutation(
                op: .create,
                collection: .tasks, // placeholder marker handled in drain
                body: [
                    "title": .string(name),
                    "color": .string(summary.color),
                    "_bootstrapProject": .bool(true),
                ],
                slug: slug
            )
            // Use a dedicated bootstrap flag via body; drain interprets it.
            try store.enqueue(mutation)
            _ = mutation
        }

        return summary
    }

    func mutate(
        slug: String,
        mutation: PendingMutation,
        mode: ConnectionMode,
        online: Bool
    ) async throws -> ProjectDocument {
        var m = mutation
        m.slug = slug
        if m.op == .create, m.tempId == nil {
            m.tempId = LocalStore.makeTempId()
        }

        var doc = try store.loadProject(slug: slug)
        doc = try applyLocal(doc: doc, mutation: m)
        try store.saveProject(slug: slug, document: doc)
        try refreshRegistryStats(slug: slug, document: doc)

        if mode == .connected {
            let etags = try store.loadEtags()
            m.baseEtag = etags[slug]
            try store.enqueue(m)
            if online {
                _ = try await drainQueue()
                doc = try store.loadProject(slug: slug)
            }
        }
        return doc
    }

    func syncAll(tokenRequired: Bool) async throws -> SyncResult {
        // Discover auth / enums when reachable.
        let meta = try? await api.fetchMeta()
        if tokenRequired || meta?.authRequired == true {
            // Token is expected on the client; login UI handles acquisition.
        }

        var conflicts = try await drainQueue()

        // Pull remote registry + each project state.
        let remoteProjects = try await api.listProjects()
        var localRegistry = try store.loadRegistry()

        for remote in remoteProjects {
            let (state, etag) = try await api.fetchState(slug: remote.slug)
            let pending = try store.loadPendingMutations().filter { $0.slug == remote.slug }
            let local = (try? store.loadProject(slug: remote.slug)) ?? ProjectDocument.empty(title: remote.name)
            let merged = mergePulledState(local: local, remote: state, pending: pending)
            try store.saveProject(slug: remote.slug, document: merged)
            try store.saveEtag(slug: remote.slug, etag: etag)

            if let idx = localRegistry.firstIndex(where: { $0.slug == remote.slug }) {
                localRegistry[idx] = remote
            } else {
                localRegistry.append(remote)
            }
        }

        // Keep local-only sorties (not yet pushed) in the registry.
        try store.saveRegistry(localRegistry)

        let overview = try await api.fetchOverview()
        let storedConflicts = try store.loadConflicts()
        conflicts.append(contentsOf: storedConflicts)

        return SyncResult(overview: overview, meta: meta, conflicts: conflicts)
    }

    // MARK: - Queue drain

    @discardableResult
    private func drainQueue() async throws -> [SyncConflict] {
        var pending = try store.loadPendingMutations()
        var remaining: [PendingMutation] = []
        var conflicts: [SyncConflict] = []

        for mutation in pending {
            if mutation.body["_bootstrapProject"]?.stringValue != nil || mutation.body["_bootstrapProject"] == .bool(true) {
                do {
                    let created = try await api.createProject(
                        name: mutation.body["title"]?.stringValue ?? mutation.slug,
                        color: mutation.body["color"]?.stringValue
                    )
                    // If server chose a different slug, caller should remap — draft keeps local slug.
                    _ = created
                    try store.saveEtag(slug: mutation.slug, etag: nil)
                    continue
                } catch {
                    remaining.append(mutation)
                    continue
                }
            }

            do {
                let etags = try store.loadEtags()
                let etag = mutation.baseEtag ?? etags[mutation.slug]
                let response = try await api.perform(mutation: mutation, etag: etag)

                if mutation.op == .create, let serverId = response.createdId, let temp = mutation.tempId {
                    var doc = try store.loadProject(slug: mutation.slug)
                    let remapped = remapTempId(doc: doc, pending: pending, tempId: temp, serverId: serverId)
                    doc = remapped.doc
                    pending = remapped.pending
                    try store.saveProject(slug: mutation.slug, document: doc)
                }

                if let newEtag = response.etag {
                    try store.saveEtag(slug: mutation.slug, etag: newEtag)
                } else {
                    // Refresh etag from state.
                    let (_, fresh) = try await api.fetchState(slug: mutation.slug)
                    try store.saveEtag(slug: mutation.slug, etag: fresh)
                }
            } catch let error as APIError where error.statusCode == 412 {
                let (remoteDoc, freshEtag) = try await api.fetchState(slug: mutation.slug)
                let remoteItem = findItem(in: remoteDoc, collection: mutation.collection, id: mutation.itemId)
                let localDoc = try store.loadProject(slug: mutation.slug)
                let localItem = findItem(in: localDoc, collection: mutation.collection, id: mutation.itemId)
                let resolution = resolvePreconditionFailure(
                    mutation: mutation,
                    localItem: localItem,
                    remoteItem: remoteItem,
                    freshEtag: freshEtag
                )
                switch resolution {
                case .retry(let m), .rebase(let m):
                    remaining.append(m)
                case .conflict(let conflict):
                    conflicts.append(conflict)
                }
                try store.saveProject(slug: mutation.slug, document: mergePulledState(
                    local: localDoc,
                    remote: remoteDoc,
                    pending: remaining + pending.suffix(from: pending.firstIndex(of: mutation).map { pending.index(after: $0) } ?? pending.endIndex)
                ))
                try store.saveEtag(slug: mutation.slug, etag: freshEtag)
            } catch {
                remaining.append(mutation)
            }
        }

        try store.savePendingMutations(remaining)
        try store.saveConflicts(conflicts)
        return conflicts
    }

    // MARK: - Local apply / merge (Swift port of lib/offline-sync.js)

    private func applyLocal(doc: ProjectDocument, mutation: PendingMutation) throws -> ProjectDocument {
        var next = doc
        switch mutation.op {
        case .create:
            switch mutation.collection {
            case .tasks:
                let id = mutation.tempId ?? LocalStore.makeTempId()
                let title = mutation.body["title"]?.stringValue ?? "Untitled"
                next.tasks.append(.blank(id: id, title: title))
            case .risks:
                let id = mutation.tempId ?? LocalStore.makeTempId()
                next.risks.append(Hazard(
                    id: id,
                    risk: mutation.body["risk"]?.stringValue ?? "",
                    impact: mutation.body["impact"]?.stringValue ?? "medium",
                    status: mutation.body["status"]?.stringValue ?? "open",
                    mitigation: mutation.body["mitigation"]?.stringValue ?? ""
                ))
            case .workstreams:
                let id = mutation.tempId ?? LocalStore.makeTempId()
                next.workstreams.append(Track(
                    id: id,
                    name: mutation.body["name"]?.stringValue ?? "",
                    owner: mutation.body["owner"]?.stringValue ?? "",
                    purpose: mutation.body["purpose"]?.stringValue ?? "",
                    status: mutation.body["status"]?.stringValue ?? "active"
                ))
            case .milestones:
                let id = mutation.tempId ?? LocalStore.makeTempId()
                next.milestones.append(Waypoint(
                    id: id,
                    name: mutation.body["name"]?.stringValue ?? "",
                    target: mutation.body["target"]?.stringValue ?? "",
                    exit: mutation.body["exit"]?.stringValue ?? "",
                    status: mutation.body["status"]?.stringValue ?? "active"
                ))
            case .tags:
                if let name = mutation.body["name"]?.stringValue {
                    next.tags.append(TagItem(name: name, description: mutation.body["description"]?.stringValue))
                }
            }
        case .patch:
            guard let itemId = mutation.itemId else { throw StoreError.notFound }
            switch mutation.collection {
            case .tasks:
                guard let idx = next.tasks.firstIndex(where: { $0.id == itemId }) else { throw StoreError.notFound }
                if let v = mutation.body["title"]?.stringValue { next.tasks[idx].title = v }
                if let v = mutation.body["status"]?.stringValue { next.tasks[idx].status = v }
                if let v = mutation.body["priority"]?.stringValue { next.tasks[idx].priority = v }
                if let v = mutation.body["owner"]?.stringValue { next.tasks[idx].owner = v }
                if let v = mutation.body["due"]?.stringValue { next.tasks[idx].due = v }
                if let v = mutation.body["notes"]?.stringValue { next.tasks[idx].notes = v }
                if let v = mutation.body["workstream"]?.stringValue { next.tasks[idx].workstream = v }
                if let v = mutation.body["milestone"]?.stringValue { next.tasks[idx].milestone = v }
                if let v = mutation.body["cancelledReason"]?.stringValue { next.tasks[idx].cancelledReason = v }
            case .risks:
                guard let idx = next.risks.firstIndex(where: { $0.id == itemId }) else { throw StoreError.notFound }
                if let v = mutation.body["risk"]?.stringValue { next.risks[idx].risk = v }
                if let v = mutation.body["impact"]?.stringValue { next.risks[idx].impact = v }
                if let v = mutation.body["status"]?.stringValue { next.risks[idx].status = v }
                if let v = mutation.body["mitigation"]?.stringValue { next.risks[idx].mitigation = v }
            case .workstreams:
                guard let idx = next.workstreams.firstIndex(where: { $0.id == itemId }) else { throw StoreError.notFound }
                if let v = mutation.body["name"]?.stringValue { next.workstreams[idx].name = v }
                if let v = mutation.body["owner"]?.stringValue { next.workstreams[idx].owner = v }
                if let v = mutation.body["purpose"]?.stringValue { next.workstreams[idx].purpose = v }
                if let v = mutation.body["status"]?.stringValue { next.workstreams[idx].status = v }
            case .milestones:
                guard let idx = next.milestones.firstIndex(where: { $0.id == itemId }) else { throw StoreError.notFound }
                if let v = mutation.body["name"]?.stringValue { next.milestones[idx].name = v }
                if let v = mutation.body["target"]?.stringValue { next.milestones[idx].target = v }
                if let v = mutation.body["exit"]?.stringValue { next.milestones[idx].exit = v }
                if let v = mutation.body["status"]?.stringValue { next.milestones[idx].status = v }
            case .tags:
                break
            }
        case .delete:
            guard let itemId = mutation.itemId else { throw StoreError.notFound }
            switch mutation.collection {
            case .tasks: next.tasks.removeAll { $0.id == itemId }
            case .risks: next.risks.removeAll { $0.id == itemId }
            case .workstreams: next.workstreams.removeAll { $0.id == itemId }
            case .milestones: next.milestones.removeAll { $0.id == itemId }
            case .tags: next.tags.removeAll { $0.name == itemId }
            }
        }
        next.meta.updatedAt = ISO8601DateFormatter().string(from: Date())
        return next
    }

    private func mergePulledState(
        local: ProjectDocument,
        remote: ProjectDocument,
        pending: [PendingMutation]
    ) -> ProjectDocument {
        var protectedIds = Set<String>()
        var protectedFields: [String: Set<String>] = [:]
        for m in pending {
            if m.op == .create, let temp = m.tempId { protectedIds.insert(temp) }
            if m.op == .delete, let id = m.itemId { protectedIds.insert(id) }
            if m.op == .patch, let id = m.itemId {
                protectedFields[id, default: []].formUnion(m.body.keys)
            }
        }

        var merged = remote

        // Preserve local-only temp creates.
        for task in local.tasks where protectedIds.contains(task.id) && task.id.hasPrefix("local:") {
            if !merged.tasks.contains(where: { $0.id == task.id }) {
                merged.tasks.append(task)
            }
        }
        for risk in local.risks where protectedIds.contains(risk.id) && risk.id.hasPrefix("local:") {
            if !merged.risks.contains(where: { $0.id == risk.id }) {
                merged.risks.append(risk)
            }
        }
        for ws in local.workstreams where protectedIds.contains(ws.id) && ws.id.hasPrefix("local:") {
            if !merged.workstreams.contains(where: { $0.id == ws.id }) {
                merged.workstreams.append(ws)
            }
        }
        for ms in local.milestones where protectedIds.contains(ms.id) && ms.id.hasPrefix("local:") {
            if !merged.milestones.contains(where: { $0.id == ms.id }) {
                merged.milestones.append(ms)
            }
        }

        // Apply pending patch fields onto remote rows.
        for (id, fields) in protectedFields {
            if let localTask = local.tasks.first(where: { $0.id == id }),
               let idx = merged.tasks.firstIndex(where: { $0.id == id }) {
                if fields.contains("title") { merged.tasks[idx].title = localTask.title }
                if fields.contains("status") { merged.tasks[idx].status = localTask.status }
                if fields.contains("priority") { merged.tasks[idx].priority = localTask.priority }
                if fields.contains("notes") { merged.tasks[idx].notes = localTask.notes }
                if fields.contains("owner") { merged.tasks[idx].owner = localTask.owner }
                if fields.contains("due") { merged.tasks[idx].due = localTask.due }
            }
            if let localRisk = local.risks.first(where: { $0.id == id }),
               let idx = merged.risks.firstIndex(where: { $0.id == id }) {
                if fields.contains("risk") { merged.risks[idx].risk = localRisk.risk }
                if fields.contains("status") { merged.risks[idx].status = localRisk.status }
                if fields.contains("impact") { merged.risks[idx].impact = localRisk.impact }
                if fields.contains("mitigation") { merged.risks[idx].mitigation = localRisk.mitigation }
            }
        }

        // Honor pending deletes.
        for m in pending where m.op == .delete {
            guard let id = m.itemId else { continue }
            switch m.collection {
            case .tasks: merged.tasks.removeAll { $0.id == id }
            case .risks: merged.risks.removeAll { $0.id == id }
            case .workstreams: merged.workstreams.removeAll { $0.id == id }
            case .milestones: merged.milestones.removeAll { $0.id == id }
            case .tags: merged.tags.removeAll { $0.name == id }
            }
        }

        return merged
    }

    private func remapTempId(
        doc: ProjectDocument,
        pending: [PendingMutation],
        tempId: String,
        serverId: String
    ) -> (doc: ProjectDocument, pending: [PendingMutation]) {
        var next = doc
        for i in next.tasks.indices {
            if next.tasks[i].id == tempId { next.tasks[i].id = serverId }
            if next.tasks[i].workstream == tempId { next.tasks[i].workstream = serverId }
            if next.tasks[i].milestone == tempId { next.tasks[i].milestone = serverId }
        }
        for i in next.risks.indices where next.risks[i].id == tempId {
            next.risks[i].id = serverId
        }
        for i in next.workstreams.indices where next.workstreams[i].id == tempId {
            next.workstreams[i].id = serverId
        }
        for i in next.milestones.indices where next.milestones[i].id == tempId {
            next.milestones[i].id = serverId
        }

        let nextPending = pending.map { m -> PendingMutation in
            var copy = m
            if copy.tempId == tempId {
                copy.tempId = nil
                copy.itemId = serverId
            }
            if copy.itemId == tempId { copy.itemId = serverId }
            if copy.body["workstream"] == .string(tempId) {
                copy.body["workstream"] = .string(serverId)
            }
            if copy.body["milestone"] == .string(tempId) {
                copy.body["milestone"] = .string(serverId)
            }
            return copy
        }
        return (next, nextPending)
    }

    private enum PreconditionResolution {
        case retry(PendingMutation)
        case rebase(PendingMutation)
        case conflict(SyncConflict)
    }

    private func resolvePreconditionFailure(
        mutation: PendingMutation,
        localItem: [String: JSONValue]?,
        remoteItem: [String: JSONValue]?,
        freshEtag: String?
    ) -> PreconditionResolution {
        guard let remoteItem else {
            return .conflict(SyncConflict(
                slug: mutation.slug,
                reason: "remote_missing",
                mutationId: mutation.id,
                message: "Remote item was deleted while this change was pending."
            ))
        }

        var overlapping: [String] = []
        let base = mutation.baseSnapshot ?? [:]
        for (key, intended) in mutation.body {
            let remoteVal = remoteItem[key]
            let baseVal = base[key]
            // Remote already matches our intent — no conflict.
            if remoteVal == intended { continue }
            // Remote still at our baseline — safe to retry the patch.
            if remoteVal == baseVal { continue }
            // Remote moved to a third value while we also edited this field.
            overlapping.append(key)
        }

        if overlapping.isEmpty {
            var retry = mutation
            retry.baseEtag = freshEtag
            return .retry(retry)
        }

        var safeBody: [String: JSONValue] = [:]
        for (key, value) in mutation.body where !overlapping.contains(key) {
            safeBody[key] = value
        }
        if !safeBody.isEmpty && overlapping.count == mutation.body.count {
            // all conflicting
        }
        if overlapping.count < mutation.body.count, !safeBody.isEmpty {
            var rebased = mutation
            rebased.body = safeBody
            rebased.baseEtag = freshEtag
            return .rebase(rebased)
        }

        return .conflict(SyncConflict(
            slug: mutation.slug,
            reason: "field_overlap",
            fields: overlapping,
            mutationId: mutation.id,
            message: "Remote and local edits overlap on: \(overlapping.joined(separator: ", "))"
        ))
    }

    private func findItem(
        in doc: ProjectDocument,
        collection: MutationCollection,
        id: String?
    ) -> [String: JSONValue]? {
        guard let id else { return nil }
        switch collection {
        case .tasks:
            guard let t = doc.tasks.first(where: { $0.id == id }) else { return nil }
            return [
                "title": .string(t.title),
                "status": .string(t.status),
                "priority": .string(t.priority),
                "notes": .string(t.notes),
                "owner": .string(t.owner),
                "due": .string(t.due),
            ]
        case .risks:
            guard let r = doc.risks.first(where: { $0.id == id }) else { return nil }
            return [
                "risk": .string(r.risk),
                "status": .string(r.status),
                "impact": .string(r.impact),
                "mitigation": .string(r.mitigation),
            ]
        case .workstreams:
            guard let w = doc.workstreams.first(where: { $0.id == id }) else { return nil }
            return [
                "name": .string(w.name),
                "owner": .string(w.owner),
                "purpose": .string(w.purpose),
                "status": .string(w.status),
            ]
        case .milestones:
            guard let m = doc.milestones.first(where: { $0.id == id }) else { return nil }
            return [
                "name": .string(m.name),
                "target": .string(m.target),
                "exit": .string(m.exit),
                "status": .string(m.status),
            ]
        case .tags:
            return nil
        }
    }

    private func refreshRegistryStats(slug: String, document: ProjectDocument) throws {
        var registry = try store.loadRegistry()
        guard let idx = registry.firstIndex(where: { $0.slug == slug }) else { return }
        let done = document.tasks.filter { $0.status == "done" }.count
        registry[idx].total = document.tasks.count
        registry[idx].done = done
        registry[idx].openRisks = document.risks.filter { $0.status != "closed" }.count
        registry[idx].updatedAt = document.meta.updatedAt
        try store.saveRegistry(registry)
    }
}

enum StoreError: Error {
    case notFound
}

enum OverviewBuilder {
    static func build(registry: [ProjectSummary], store: LocalStore) -> OverviewPayload {
        var overdue: [OverviewPayload.AttentionItem] = []
        var blocked: [OverviewPayload.AttentionItem] = []
        var openRisks: [OverviewPayload.AttentionItem] = []
        let today = ISO8601DateFormatter().string(from: Date()).prefix(10)

        for summary in registry where !summary.archived {
            guard let doc = try? store.loadProject(slug: summary.slug) else { continue }
            for task in doc.tasks {
                if task.status == "blocked" {
                    blocked.append(.init(
                        projectSlug: summary.slug,
                        slug: summary.slug,
                        project: summary.name,
                        itemId: task.id,
                        title: task.title,
                        risk: nil,
                        due: task.due,
                        status: task.status
                    ))
                }
                if !task.due.isEmpty, task.due < today,
                   task.status != "done", task.status != "cancelled" {
                    overdue.append(.init(
                        projectSlug: summary.slug,
                        slug: summary.slug,
                        project: summary.name,
                        itemId: task.id,
                        title: task.title,
                        risk: nil,
                        due: task.due,
                        status: task.status
                    ))
                }
            }
            for hazard in doc.risks where hazard.status != "closed" {
                openRisks.append(.init(
                    projectSlug: summary.slug,
                    slug: summary.slug,
                    project: summary.name,
                    itemId: hazard.id,
                    title: nil,
                    risk: hazard.risk,
                    due: nil,
                    status: hazard.status
                ))
            }
        }

        return OverviewPayload(
            projects: registry,
            attention: .init(
                overdue: .init(total: overdue.count, items: overdue),
                dueSoon: .init(total: 0, items: []),
                blocked: .init(total: blocked.count, items: blocked),
                risks: .init(total: openRisks.count, items: openRisks),
                openRisks: nil
            )
        )
    }
}
