// Sorties — macOS native client (draft)
// Product vocabulary in UI: Sortie / Objective / Check / Track / Waypoint / Hazard / Ready Room

import SwiftUI

@main
struct SortiesApp: App {
    @StateObject private var appModel = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(appModel)
                .frame(minWidth: 960, minHeight: 640)
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Sortie…") {
                    appModel.presentNewSortie = true
                }
                .keyboardShortcut("n", modifiers: [.command])

                Button("New Objective…") {
                    appModel.presentNewObjective = true
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])
            }

            CommandMenu("Sync") {
                Button(appModel.isOnline ? "Sync Now" : "Sync When Online") {
                    Task { await appModel.syncNow() }
                }
                .keyboardShortcut("r", modifiers: [.command])
                .disabled(appModel.connectionMode == .standalone)

                Divider()

                Button("Connection Settings…") {
                    appModel.presentConnectionSettings = true
                }
            }
        }

        Settings {
            ConnectionSettingsView()
                .environmentObject(appModel)
        }
    }
}
