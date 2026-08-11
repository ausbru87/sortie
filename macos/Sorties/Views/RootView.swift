import SwiftUI

struct RootView: View {
    @EnvironmentObject private var app: AppModel

    var body: some View {
        NavigationSplitView {
            SidebarView()
        } detail: {
            if app.selectedSlug == nil {
                OpsBoardView()
            } else {
                SortieDetailView()
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                syncStatusChip
                Button {
                    app.presentNewObjective = true
                } label: {
                    Label("New Objective", systemImage: "plus")
                }
                .disabled(app.selectedSlug == nil)
            }
        }
        .sheet(isPresented: $app.presentConnectionSettings) {
            ConnectionSettingsView()
                .environmentObject(app)
                .frame(width: 480, height: 360)
        }
        .sheet(isPresented: $app.presentLogin) {
            LoginView()
                .environmentObject(app)
                .frame(width: 400, height: 280)
        }
        .sheet(isPresented: $app.presentNewSortie) {
            NewSortieSheet()
                .environmentObject(app)
        }
        .sheet(isPresented: $app.presentNewObjective) {
            NewObjectiveSheet()
                .environmentObject(app)
        }
        .alert("Sync", isPresented: Binding(
            get: { app.syncError != nil },
            set: { if !$0 { app.syncError = nil } }
        )) {
            Button("OK", role: .cancel) { app.syncError = nil }
        } message: {
            Text(app.syncError ?? "")
        }
    }

    @ViewBuilder
    private var syncStatusChip: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
            if app.isSyncing {
                ProgressView()
                    .controlSize(.small)
                Text("Syncing…")
            } else if app.connectionMode == .standalone {
                Text("Standalone")
            } else if !app.isOnline {
                Text("Offline · \(app.pendingCount) queued")
            } else if app.pendingCount > 0 {
                Text("\(app.pendingCount) pending")
            } else if let at = app.lastSyncAt {
                Text("Synced \(at.formatted(date: .omitted, time: .shortened))")
            } else {
                Text("Connected")
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .help(app.connectionMode == .standalone
              ? "Working only on this Mac. Open Connection Settings to link a server."
              : "Offline-first: edits save locally and sync when the server is reachable.")
    }

    private var statusColor: Color {
        if app.connectionMode == .standalone { return .secondary }
        if !app.isOnline { return .orange }
        if !app.conflicts.isEmpty { return .red }
        if app.pendingCount > 0 { return .yellow }
        return .green
    }
}

struct SidebarView: View {
    @EnvironmentObject private var app: AppModel

    var body: some View {
        List(selection: Binding(
            get: { app.selectedSlug },
            set: { slug in
                if let slug { app.selectSortie(slug) }
                else { app.selectedSlug = nil; app.currentDocument = nil }
            }
        )) {
            Section("Ops") {
                NavigationLink(value: Optional<String>.none) {
                    Label("Ops Board", systemImage: "square.grid.2x2")
                }
                .tag(Optional<String>.none)

                Button {
                    Task { await app.openOrCreateReadyRoom() }
                } label: {
                    Label(SortiesCopy.readyRoom, systemImage: "tray.full")
                }
                .buttonStyle(.plain)
            }

            Section("Sorties") {
                ForEach(app.registry.filter { !$0.archived }) { project in
                    NavigationLink(value: Optional(project.slug)) {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(Color(hex: project.color) ?? .accentColor)
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(project.name)
                                if let total = project.total, let done = project.done {
                                    Text("\(done)/\(total) objectives")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    .tag(Optional(project.slug))
                }
            }
        }
        .navigationTitle("Sorties")
        .safeAreaInset(edge: .bottom) {
            VStack(alignment: .leading, spacing: 8) {
                Button {
                    app.presentNewSortie = true
                } label: {
                    Label("New Sortie", systemImage: "folder.badge.plus")
                }
                .buttonStyle(.borderless)

                Button {
                    app.presentConnectionSettings = true
                } label: {
                    Label("Connection…", systemImage: "link")
                }
                .buttonStyle(.borderless)
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
