import SwiftUI

struct ConnectionSettingsView: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var mode: ConnectionMode = .standalone
    @State private var serverURL: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Connection")
                .font(.title2.weight(.semibold))

            Text("Sorties on this Mac always works offline. Optionally point it at a central Sorties server — the same `/api/v1` the PWA uses — and it will sync when reachable.")
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Picker("Mode", selection: $mode) {
                ForEach(ConnectionMode.allCases) { item in
                    Text(item.label).tag(item)
                }
            }
            .pickerStyle(.radioGroup)

            if mode == .connected {
                TextField("Server URL", text: $serverURL, prompt: Text("https://sorties.example or http://localhost:4173"))
                    .textFieldStyle(.roundedBorder)

                if app.session != nil {
                    HStack {
                        Text("Signed in as \(app.session?.user.displayName ?? app.session?.user.username ?? "—")")
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("Sign out") {
                            Task { await app.logout() }
                        }
                    }
                } else {
                    Button("Sign in…") {
                        app.presentLogin = true
                    }
                }
            }

            Spacer()

            HStack {
                Button("Cancel") { dismiss() }
                Spacer()
                Button("Save") {
                    Task {
                        await app.setConnection(mode: mode, serverURL: serverURL)
                        dismiss()
                    }
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .onAppear {
            mode = app.connectionMode
            serverURL = app.serverURL
        }
    }
}

struct LoginView: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var username = ""
    @State private var password = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Sign in")
                .font(.title2.weight(.semibold))
            Text("Uses `POST /api/v1/auth/login` against your Sorties server. OIDC (Authelia / Keycloak) can be added via ASWebAuthenticationSession in a follow-up.")
                .font(.caption)
                .foregroundStyle(.secondary)

            TextField("Username", text: $username)
                .textFieldStyle(.roundedBorder)
            SecureField("Password", text: $password)
                .textFieldStyle(.roundedBorder)

            Spacer()
            HStack {
                Button("Cancel") { dismiss() }
                Spacer()
                Button("Sign in") {
                    Task {
                        await app.login(username: username, password: password)
                        if app.session != nil { dismiss() }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(username.isEmpty || password.isEmpty)
            }
        }
        .padding(24)
    }
}

struct NewSortieSheet: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New Sortie")
                .font(.title2.weight(.semibold))
            TextField("Name", text: $name)
                .textFieldStyle(.roundedBorder)
            HStack {
                Button("Cancel") { dismiss() }
                Spacer()
                Button("Create") {
                    Task { await app.createSortie(name: name, color: nil) }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(24)
        .frame(width: 360)
    }
}

struct NewObjectiveSheet: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New Objective")
                .font(.title2.weight(.semibold))
            TextField("Title", text: $title)
                .textFieldStyle(.roundedBorder)
            HStack {
                Button("Cancel") { dismiss() }
                Spacer()
                Button("Create") {
                    Task { await app.createObjective(title: title) }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(24)
        .frame(width: 360)
    }
}
