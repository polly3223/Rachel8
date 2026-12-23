import RachelBrand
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
        VStack(spacing: 28) {
            VStack(spacing: 6) {
                RibbonMark(size: 84).padding(.bottom, 10)
                Text("Connect to Rachel").titleFont(22)
                Text(InlineMarkdown.attributed("Run `bun run pair` on your server to get a code."))
                    .font(Theme.row)
                    .foregroundStyle(Theme.secondary)
                    .multilineTextAlignment(.center)
            }
            VStack(spacing: 14) {
                PairingField(title: "Server", prompt: "https://api.example.com", text: $server)
                PairingField(title: "Pairing code", prompt: "XXXXX-XXXXX", text: $code, isCode: true)
                PairingField(title: "Name of this Mac", prompt: "Mac", text: $deviceName)
            }
            .disabled(isPairing)
            .onSubmit(pair)

            VStack(spacing: 14) {
                Button(action: pair) {
                    if isPairing {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("Connect")
                    }
                }
                .buttonStyle(WideButtonStyle())
                .keyboardShortcut(.defaultAction)
                .disabled(!canPair)
                if let message = error ?? reason {
                    Text(message).font(Theme.row).foregroundStyle(Theme.negative)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(width: 320)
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

private struct PairingField: View {
    let title: String
    let prompt: String
    @Binding var text: String
    var isCode = false
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(Typography.text(12, .medium)).foregroundStyle(Theme.secondary)
                .accessibilityHidden(true)
            HintedField(title: title, hint: prompt, text: $text)
                .font(isCode ? Typography.mono(13.5) : Theme.message)
                .focused($isFocused)
                .padding(.horizontal, 11)
                .frame(height: 36)
                .background(Theme.fill, in: .rect(cornerRadius: 9))
                .overlay {
                    RoundedRectangle(cornerRadius: 9)
                        .strokeBorder(isFocused ? Theme.accent : Theme.hairline, lineWidth: isFocused ? 1.5 : 1)
                }
                .contentShape(.rect)
                .onTapGesture { isFocused = true }
        }
    }
}
