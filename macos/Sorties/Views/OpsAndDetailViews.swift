import SwiftUI

struct OpsBoardView: View {
    @EnvironmentObject private var app: AppModel

    private var overview: OverviewPayload {
        app.overview ?? OverviewBuilder.build(registry: app.registry, store: app.store)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                header

                if let attention = overview.attention {
                    attentionSection(attention)
                }

                sortieGrid
            }
            .padding(28)
            .frame(maxWidth: 1100, alignment: .leading)
        }
        .background(AtmosphereBackground())
        .navigationTitle("Ops Board")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Sorties")
                .font(.system(size: 42, weight: .bold, design: .serif))
            Text(subtitle)
                .font(.title3)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var subtitle: String {
        switch app.connectionMode {
        case .standalone:
            return "Operating offline on this Mac. Connect a Sorties server anytime — local work stays put and syncs when you reconnect."
        case .connected where !app.isOnline:
            return "Server unreachable. Edits are queued locally (\(app.pendingCount) pending) and will sync automatically."
        case .connected:
            return "Linked to \(app.serverURL). Offline-first: the local store is authoritative until sync lands."
        }
    }

    private func attentionSection(_ attention: OverviewPayload.AttentionBuckets) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Needs attention")
                .font(.headline)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: 12)], spacing: 12) {
                attentionColumn("Overdue", items: attention.overdue?.items ?? [], color: .orange)
                attentionColumn("Blocked", items: attention.blocked?.items ?? [], color: .red)
                attentionColumn("Hazards", items: attention.risks?.items ?? attention.openRisks ?? [], color: .yellow)
            }
        }
    }

    private func attentionColumn(_ title: String, items: [OverviewPayload.AttentionItem], color: Color) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Circle().fill(color).frame(width: 6, height: 6)
                Text(title).font(.subheadline.weight(.semibold))
                Spacer()
                Text("\(items.count)").foregroundStyle(.secondary)
            }
            if items.isEmpty {
                Text("Clear")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
            } else {
                ForEach(items.prefix(5)) { item in
                    Button {
                        if let slug = item.resolvedSlug {
                            app.selectSortie(slug)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title ?? item.risk ?? "—")
                                .font(.caption)
                                .lineLimit(2)
                            Text(item.project ?? "")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(12)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var sortieGrid: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("All sorties")
                .font(.headline)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 240), spacing: 14)], spacing: 14) {
                ForEach(overview.projects.filter { !$0.archived }) { project in
                    Button {
                        app.selectSortie(project.slug)
                    } label: {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Circle()
                                    .fill(Color(hex: project.color) ?? .accentColor)
                                    .frame(width: 10, height: 10)
                                Text(project.name)
                                    .font(.headline)
                                    .foregroundStyle(.primary)
                                Spacer()
                            }
                            Text("\(project.done ?? 0)/\(project.total ?? 0) objectives")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            if let risks = project.openRisks, risks > 0 {
                                Text("\(risks) open hazards")
                                    .font(.caption2)
                                    .foregroundStyle(.orange)
                            }
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct SortieDetailView: View {
    @EnvironmentObject private var app: AppModel
    @State private var filter = ""

    private var doc: ProjectDocument? { app.currentDocument }

    var body: some View {
        Group {
            if let doc {
                VStack(alignment: .leading, spacing: 0) {
                    header(doc)
                    Divider()
                    objectiveList(doc)
                }
            } else {
                ContentUnavailableView("Select a Sortie", systemImage: "folder")
            }
        }
        .background(AtmosphereBackground())
    }

    private func header(_ doc: ProjectDocument) -> some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 4) {
                Text(doc.meta.title)
                    .font(.system(size: 28, weight: .semibold, design: .serif))
                Text("\(doc.tasks.count) objectives · \(doc.workstreams.count) tracks · \(doc.milestones.count) waypoints · \(doc.risks.count) hazards")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            TextField("Filter objectives", text: $filter)
                .textFieldStyle(.roundedBorder)
                .frame(maxWidth: 220)
        }
        .padding(20)
    }

    private func objectiveList(_ doc: ProjectDocument) -> some View {
        let items = doc.tasks.filter { filter.isEmpty || $0.title.localizedCaseInsensitiveContains(filter) }
        return List {
            ForEach(items) { task in
                ObjectiveRow(task: task) { status in
                    Task {
                        await app.patchObjective(id: task.id, fields: ["status": .string(status)])
                    }
                }
            }
        }
        .listStyle(.inset)
    }
}

struct ObjectiveRow: View {
    let task: Objective
    var onStatus: (String) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Circle()
                .fill(priorityColor)
                .frame(width: 8, height: 8)
                .padding(.top, 6)

            VStack(alignment: .leading, spacing: 4) {
                Text(task.title)
                    .font(.body.weight(.medium))
                HStack(spacing: 8) {
                    Text(task.id)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.tertiary)
                    if !task.due.isEmpty {
                        Text("Due \(task.due)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if !task.owner.isEmpty {
                        Text(task.owner)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Spacer()
            Picker("Status", selection: Binding(
                get: { task.status },
                set: { onStatus($0) }
            )) {
                Text("Todo").tag("todo")
                Text("In progress").tag("in_progress")
                Text("Blocked").tag("blocked")
                Text("Done").tag("done")
                Text("Cancelled").tag("cancelled")
            }
            .labelsHidden()
            .frame(width: 140)
        }
        .padding(.vertical, 4)
    }

    private var priorityColor: Color {
        switch task.priority {
        case "high": return .red
        case "low": return .secondary
        default: return .accentColor
        }
    }
}

struct AtmosphereBackground: View {
    var body: some View {
        LinearGradient(
            colors: [
                Color(red: 0.07, green: 0.09, blue: 0.14),
                Color(red: 0.10, green: 0.14, blue: 0.20),
                Color(red: 0.06, green: 0.10, blue: 0.12),
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        )
        .ignoresSafeArea()
        .opacity(0.18)
    }
}

extension Color {
    init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let value = Int(s, radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xff) / 255
        let g = Double((value >> 8) & 0xff) / 255
        let b = Double(value & 0xff) / 255
        self = Color(red: r, green: g, blue: b)
    }
}
