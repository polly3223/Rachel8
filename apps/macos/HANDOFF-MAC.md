# Rachel for macOS: first build on a Mac

You are the coding agent on the owner's Mac. The app in this folder was written on Linux. Your job is
to compile it with the real macOS SDK, fix what the compiler finds, install it, and run the smoke test.

What was verified before this handoff:

- `RachelCore` (models, sync, offline queue, media, parsing) compiles in Swift 6 mode on Linux and its
  tests pass there. The Apple-only files `VoiceAudio.swift` and `InlineMarkdown.swift`, plus the Keychain
  and `URLSession` WebSocket code, have never run.
- `RachelMac` (all of the UI) was parsed and type-checked against hand-written stand-ins for SwiftUI,
  AppKit and the other Apple frameworks. It has **never been compiled against the real SDK or launched**.
  Expect a few signature or availability errors.

## 1. Build, test, install

Requirements: macOS 15 or later and Xcode 16 or later (`xcode-select -p` must point to Xcode, because
Swift Testing is needed for `swift test`).

```bash
git clone <repository-url> rachel && cd rachel
git checkout feat/native-macos-app   # or the main branch once this is merged
cd apps/macos

swift build
swift test
./install.sh                # installs and opens /Applications/Rachel.app
./install.sh --autostart    # optional: open at login (undo with --no-autostart)
```

Always run the installed app for real testing. `swift run RachelMac` has no bundle, so notifications are
off and macOS attributes microphone access to the terminal.

## 2. What to check when it does not compile

Fix the cause. Do not silence errors with `@unchecked Sendable`, `nonisolated(unsafe)` or a lower
language mode, and do not add packages.

| Area                  | File                                                           | What to look for                                                                                                                                                                                            |
| --------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notification delegate | `SystemIntegration.swift`                                      | The two `nonisolated` methods must match the SDK. Newer SDKs may mark the completion handlers `@Sendable`; copy that. Keep the completion-handler form: the `async` form can call back off the main thread. |
| System callbacks      | `SystemIntegration.swift`, `RootView.swift`, `RachelApp.swift` | Closures the system calls on a background queue are written `{ @Sendable ... in }` on purpose. Without it they inherit the main actor and trap at runtime.                                                  |
| Global shortcut       | `SystemIntegration.swift`                                      | `EventHandlerUPP` must stay a C function without captures; the object travels as an opaque pointer. Integer constants may need `UInt32(...)` or `OSStatus(...)`.                                            |
| Status item           | `SystemIntegration.swift`                                      | `withObservationTracking` fires once, so `observe()` renews itself.                                                                                                                                         |
| Web view              | `StageView.swift`                                              | `decidePolicyFor` uses the `async` form. Confirm it is really called: put a breakpoint there and click a link. A near-miss signature compiles but is ignored, and that would remove the navigation block.   |
| Bindings and tasks    | all views                                                      | `Binding(get:set:)` and `.task` closures touch main-actor state. If the compiler objects, capture the value or method first instead of changing isolation.                                                  |
| Text view             | `ComposerView.swift`                                           | `ComposerTextView` inherits `init(frame:textContainer:)`. If you add a stored property, give it a default value.                                                                                            |
| Audio                 | `VoiceAudio.swift`                                             | `AVAudioRecorder` settings, `AVAudioFile.read(into:frameCount:)`, and `AVCaptureDevice.requestAccess`.                                                                                                      |
| PDF and video         | `StageView.swift`                                              | `PDFView` and `AVPlayerView` are AppKit views in `NSViewRepresentable`.                                                                                                                                     |
| Keychain              | `CredentialStore.swift`                                        | Core Foundation bridging in `SecItemCopyMatching` and `SecItemUpdate`.                                                                                                                                      |

The JSON contract is pinned by `Tests/RachelCoreTests/Fixtures/contract.json`, which is captured from the
real server and also checked by `src/native/contract.test.ts`. If a decoding test fails, fix the Swift
model, not the fixture.

## 3. Connect to the server

On the server, once:

1. Set `NATIVE_API_ENABLED=true` in `.env` and restart the service.
2. Make the service reachable over HTTPS, for example `https://api.example.com`. The app refuses plain
   HTTP except for `localhost`. The proxy must pass WebSocket upgrades on `/v1/ws` and allow request
   bodies of at least 8 MB.
3. Run `bun run pair`. It prints a one-time code that expires after ten minutes.

In the app, enter the server address, the code and a name for this Mac.

## 4. Smoke test

1. **One conversation.** Send a message from the Mac: the reply appears in the app and in Telegram. Send
   one from Telegram: it appears in the app labelled "Telegram". While Rachel works, the activity line
   above the composer opens, and Stop works.
2. **Offline.** Turn Wi-Fi off, send a message, record a voice message and check off a to-do. Quit and
   reopen the app: all three are still waiting. Turn Wi-Fi on: each arrives exactly once.
3. **Files and voice.** Paste a screenshot, drop a PDF and a file over 100 MB, and use Capture Screenshot.
   Open the PDF and the image beside the chat. Play a voice reply, drag along the waveform, and try 1.5x.
4. **Canvas and control center.** Open a canvas, switch versions, click a web link (it must open in the
   browser), change between Light and Dark, then Save and Share. Inspect a worker and send it a
   follow-up. Edit a to-do and confirm the change in `todos.md`.
5. **The Mac around it.** Press Option + Space in another app and ask something. With Rachel in the
   background, a reply shows a notification. Press Command K, edit a document while it also changes on the
   server, and confirm the app offers "Use Latest" or "Keep Mine".

## Good to know

- An ad-hoc signature changes with every build. After reinstalling, macOS may ask again for Keychain,
  microphone or Screen Recording access. For a stable identity, create a self-signed code signing
  certificate in Keychain Access and run `RACHEL_SIGN_IDENTITY="<certificate name>" ./install.sh`.
- `RachelBrand` holds the logo (`Assets/logo.svg`, `favicon.svg`, `logo-mono.svg`) and the Geist typefaces
  (SIL Open Font License, `Assets/Fonts/OFL.txt`), without AppKit, so an iPhone app can use the same files.
  `install.sh` draws the app icon from `logo.svg` with `Resources/make-icon.swift`: change that one file and
  the icon, the pairing screen and the title bar follow. If a typeface is missing, the app logs it and uses
  the system one.
- Math is shown as readable Unicode, not typeset LaTeX. "Copy LaTeX" keeps the original.
- Local data is in `~/Library/Application Support/Rachel` and `~/Library/Caches/Rachel`. Tokens are only in
  the Keychain. "Unpair This Mac" removes all of it.
