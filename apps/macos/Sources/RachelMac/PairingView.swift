import RachelCore
import SwiftUI

struct PairingView: View {
    let reason: String?

    @Environment(RachelStore.self) private var store
    @State private var server = ""
    @State private var code = ""
    @State private var deviceName = Host.current().localizedName ?? "Mac"
    @State private var error: String?
    @State private var isPairing = false

    var body: some View {
        VStack(spacing: 24) {
            VStack(spacing: 8) {
                Image(systemName: "bubble.left.and.bubble.right.fill")
                    .font(.system(size: 40))
                    .foregroundStyle(.tint)
                Text("Connect to Rachel").font(.title.weight(.semibold))
                Text("Run `bun run pair` on your server, then enter the code shown there.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Form {
                TextField("Server", text: $server, prompt: Text("https://api.example.com"))
                TextField("Pairing code", text: $code, prompt: Text("XXXXX-XXXXX"))
                    .font(.body.monospaced())
                TextField("Device name", text: $deviceName)
            }
            .formStyle(.grouped)
            .scrollDisabled(true)
            .frame(height: 170)
            .disabled(isPairing)
            .onSubmit(pair)

            if let message = error ?? reason {
                Text(message).font(.callout).foregroundStyle(.red).multilineTextAlignment(.center)
            }
            Button(action: pair) {
                if isPairing {
                    ProgressView().controlSize(.small)
                } else {
                    Text("Connect").frame(minWidth: 120)
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .keyboardShortcut(.defaultAction)
            .disabled(!canPair)
        }
        .frame(maxWidth: 440)
        .padding(32)
        .onAppear { if let url = store.serverURL { server = url.absoluteString } }
    }

    private var canPair: Bool {
        !isPairing && ![server, code].contains { $0.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    private func pair() {
        guard canPair else { return }
        isPairing = true
        error = nil
        Task {
            do {
                try await store.pair(server: server, code: code, deviceName: deviceName)
            } catch let failure {
                error =
                    failure is URLError
                    ? "The server cannot be reached. Check the address." : failure.localizedDescription
            }
            isPairing = false
        }
    }
}
