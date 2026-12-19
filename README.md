# Rachel8

A self-hosted personal AI assistant on Telegram, built on [Bun](https://bun.sh) and strict TypeScript with 6 runtime dependencies. Runs 24/7 on a Linux VPS or Mac mini behind a single-owner auth guard, backed by one SQLite database and plain Markdown memory files.

## Highlights

- **Multi-provider runtime (`AI_PROVIDER`):** Switch cleanly between **Codex** (bundled stdio app-server, default), **Antigravity** (`agy` over ACP with prompt-cached static instructions, native short audio/video media routing, and live turn steering), and **Claude Code** (Claude Agent SDK).
- **Single SQLite state (`rachel-memory/rachel.db`):** Runs, scheduled tasks, session IDs, delivery receipts, managed workers, and the derived FTS5 memory index live in one WAL-mode `bun:sqlite` database.
- **Markdown memory + FTS5 BM25 search:** Plain Markdown files (`MEMORY.md`, `context/*.md`, `context/_archive/*.md`, `customers/*/OVERVIEW.md`) remain the human-editable source of truth, incrementally indexed into SQLite FTS5 by `(mtime_ms, size)`. Antigravity sessions also hot-reload `MEMORY.md` once whenever its SHA-256 digest changes, without breaking prompt caching.
- **Chief-of-Staff durable workers (`rachel_workers`):** Delegate bounded background assignments to named workers (up to 2 concurrent background runs alongside foreground chat). Each worker serializes its own turns, persists checkpoints and receipts, and queues a single chief review in the original chat on completion.
- **Serialized tasks with explicit recovery (`rachel_tasks`):** Cron (`Europe/Rome` default, DST-safe via `croner`), delayed one-offs, reminders, shell tasks, and agent tasks share the durable queue. Restarts record interruptions instead of blindly replaying side effects; recover explicitly with `/resume <work ID>` or `/retry_delivery <work ID>`.
- **Provider-agnostic MCP Hub:** Connect Streamable HTTP MCP servers with Dynamic Client Registration OAuth (Linear, Atlassian, Attio, PostHog, or custom HTTPS endpoints) and Fluso Cloud apps (Gmail, Slack, Google Workspace) once in an encrypted-permission vault (`0600`) and expose them across all three providers via a local Unix-socket bridge.
- **Telegram Rich Messages and voice:** Native rich Markdown delivery up to 32,768 characters with paragraph-aware chunking and single-receipt fallback, album grouping, quoted reply context, mid-turn steering, incoming speech-to-text (Groq or OpenAI), and optional ElevenLabs Opus OGG voice notes (`rachel_speak`).
- **Optional Telegram Mini App Hub:** Opt-in read-only live dashboard (`MINIAPP_URL`) served on loopback by `Bun.serve`, authenticated via HMAC-SHA256 `X-Telegram-Init-Data` + `OWNER_TELEGRAM_USER_ID`, with live SSE updates (`fs.watch`) across `To-Do`, `Status` (engine, Antigravity & ElevenLabs quotas, runs, workers, schedules, connectors), and a sandboxed `Canvas` tab (`rachel-memory/canvas/current.html`).

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) 1.5.0+
- A Telegram bot token from [@BotFather](https://t.me/BotFather) (`/newbot`)
- Your numeric Telegram user ID from [@userinfobot](https://t.me/userinfobot)
- One logged-in provider CLI:
  - `codex` (default): bundled with `bun install`; sign in with `bunx codex login`
  - `antigravity`: install [Antigravity CLI (`agy`)](https://antigravity.google/docs/getting-started?tab=cli) and sign in with `agy acp --login` (or `/login antigravity` on Telegram)
  - `claudecode`: install Claude Code and sign in with `claude login`

### 3-Step Setup

```bash
# 1. Clone and install dependencies
git clone https://github.com/polly3223/Rachel8.git ~/rachel8
cd ~/rachel8
bun install

# 2. Configure the two required environment variables
cp .env.example .env
# Edit .env and set TELEGRAM_BOT_TOKEN and OWNER_TELEGRAM_USER_ID

# 3. Start Rachel8
bun run start
```

`SHARED_FOLDER_PATH` defaults automatically to `./shared` when omitted. Set an explicit path in `.env` to keep memory, SQLite state, vault credentials, and downloaded files outside the repository directory.

### Running 24/7 on Linux (`systemd --user`)

Create `~/.config/systemd/user/rachel8.service` (adjusting paths for your user):

```ini
[Unit]
Description=Rachel8 Personal AI Assistant
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=3

[Service]
Type=simple
WorkingDirectory=%h/rachel8
ExecStart=%h/.bun/bin/bun run src/index.ts
Restart=on-failure
RestartSec=10
TimeoutStopSec=30
KillSignal=SIGTERM
Environment=NODE_ENV=production
Environment=PATH=%h/.bun/bin:%h/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

[Install]
WantedBy=default.target
```

Enable lingering and start the service:

```bash
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now rachel8
systemctl --user status rachel8
```

## Telegram Controls

| Command                                  | Purpose                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `/status`                                | Active queue, recent runs, token usage, and delivery retry counts                                      |
| `/stop [work ID]`                        | Cancel queued work or abort an active run                                                              |
| `/resume <work ID>`                      | Explicitly recover an interrupted, failed, or cancelled run                                            |
| `/retry_delivery <work ID>`              | Re-send a saved result without re-running execution                                                    |
| `/workers`                               | Inspect managed background workers and chief review states                                             |
| `/answer <text>`                         | Answer a pending provider permission or user-input prompt                                              |
| `/refresh`                               | Save a handoff summary and roll over to a fresh provider thread                                        |
| `/effort`                                | View or set reasoning effort (`low`, `medium`, `high`, `xhigh`, plus `max`/`ultra` on Codex)           |
| `/capabilities`                          | Inspect live MCP connectors, built-in tools, and local skills                                          |
| `/login`                                 | Re-authenticate the configured provider CLI remotely (`/login_status`, `/login_code`, `/login_cancel`) |
| `/connector_connect <name> [url\|token]` | Connect or register an MCP server (`/connector_callback`, `/connector_status`, `/connector_cancel`)    |

## Architecture & Directory Layout

```text
Rachel8/
├── src/
│   ├── index.ts                # Entry point, boot sequence, graceful SIGTERM/SIGINT shutdown
│   ├── config/
│   │   └── env.ts              # Zod-validated env config (2 required keys, ./shared default)
│   ├── ai/
│   │   ├── index.ts            # Provider dispatcher, memory hot-reload, session fallback, /refresh
│   │   ├── antigravity.ts      # Google Antigravity ACP adapter (static systemPrompt + live steer)
│   │   ├── antigravity-quota.ts# Cached Antigravity CLI usage quota reader (agy usage --json)
│   │   ├── codex.ts            # Bundled Codex stdio app-server adapter
│   │   ├── claude.ts           # Claude Agent SDK adapter
│   │   ├── rpc.ts              # Minimal JSONL stdio RPC client
│   │   ├── auth.ts             # Provider auth verification and login error detection
│   │   ├── prompt.ts           # Base system prompt
│   │   └── session-store.ts    # SQLite WorkStore singleton + legacy session migration
│   ├── lib/
│   │   ├── work-store.ts       # Single SQLite store (rachel.db: tasks, runs, sessions, workers, FTS5)
│   │   ├── tasks.ts            # WorkRunner (execution + independent at-least-once delivery)
│   │   ├── workers.ts          # Chief-of-Staff durable worker coordinator
│   │   ├── memory.ts           # Markdown memory, secret redaction, FTS5 BM25 sync & search
│   │   ├── capabilities.ts     # Built-in Rachel tools (memory, tasks, workers, artifact, speak)
│   │   ├── mcp-hub.ts          # Unix-socket MCP hub + provider stdio bridge
│   │   ├── mcp-oauth.ts        # DCR OAuth 2.1 + PKCE vault provider
│   │   ├── mcp-fluso.ts        # Fluso Cloud API tool adapter
│   │   ├── mcp-store.ts        # Mode-0600 symlink-safe vault storage
│   │   ├── connector-session.ts# Telegram connector onboarding flows
│   │   ├── login-session.ts    # Remote provider CLI login manager
│   │   ├── runtime.ts          # Wiring between WorkRunner, AI engine, and Telegram delivery
│   │   └── reasoning-effort.ts # Per-provider persisted reasoning effort
│   ├── miniapp/
│   │   ├── server.ts           # Loopback Bun.serve HTTP + SSE server with fs.watch
│   │   ├── auth.ts             # Telegram WebApp HMAC-SHA256 initData verifier
│   │   ├── data.ts             # Live snapshot aggregator (To-Do, Status, Quotas & Canvas)
│   │   └── web/                # Vanilla TypeScript Mini App client (bundled via Bun.build)
│   └── telegram/
│       ├── bot.ts              # grammY bot commands and owner-only middleware
│       ├── delivery.ts         # Rich Markdown + artifact delivery with fallback
│       ├── message-chunks.ts   # Surrogate-safe paragraph-aware chunker
│       ├── voice.ts            # ElevenLabs TTS + ffmpeg Opus mixing + quota cache
│       └── handlers/           # Intake persistence, media download, STT, commands
├── scripts/                    # CLI helpers (schedule, workers, effort, restart, MCP bridges)
├── skills/                     # Local extensible skills (docx, pdf, pptx, xlsx, browser, etc.)
├── bunfig.toml                 # Native Bun 1.5 formatter, strict type-aware linter, and test config
├── tsconfig.json               # Strict TypeScript configuration checked by `bun check`
├── .env.example                # Minimal configuration template
└── package.json
```

## Quality & Development

Rachel8 enforces a single fast verification gate powered 100% by **native Bun 1.5 tooling** (zero external linter, formatter, or `tsc` devDependencies; only `@types/bun`): **`bun fmt`** (formatting and import sorting), **`bun lint --type-aware`** (maximum strictness including `complexity <= 15`, `no-non-null-assertion`, `no-explicit-any`, `no-void`, `preserve-caught-error`, and type-aware `no-floating-promises`, `no-misused-promises`, `switch-exhaustiveness-check`, and `no-unsafe-*` rules with `--max-warnings 0`), **`bun check`** (strict TypeScript with `strict`, `erasableSyntaxOnly`, `noImplicitReturns`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`), **`bun test`** (100% isolated on `:memory:` and temp directories), and **`bun build`**.

```bash
bun run dev          # Watch mode (bun --watch)
bun run format       # Auto-format and sort imports with native bun fmt
bun run format:check # Verify formatting with native bun fmt --check
bun run lint         # Strict type-aware lint check (--max-warnings 0) with native bun lint
bun run typecheck    # Strict native typecheck (bun check, server + Mini App client)
bun test             # Run isolated unit and integration tests
bun run build        # Bundle single-file production entrypoint to dist/
bun run check        # Full gate: format:check + lint + typecheck + test + build
```

Operational CLIs:

```bash
bun run effort get
bun run effort set xhigh
bun run schedule list
bun run restart:delayed
```

## License

MIT
