import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DeliveryHub, type TelegramTransport } from "../lib/delivery-hub.ts";
import { MediaStore } from "../lib/media-store.ts";
import { WorkRunner } from "../lib/tasks.ts";
import { Timeline, type TimelineMessage } from "../lib/timeline.ts";
import { type Output, type Work, WorkStore } from "../lib/work-store.ts";
import {
  createMiniAppServer,
  type MiniAppServerHandle,
  type MiniAppServerOptions,
} from "../miniapp/server.ts";
import { splitTelegramMessage } from "../telegram/message-chunks.ts";
import type { NativeApiOptions } from "./api.ts";
import type { DeviceAuth } from "./auth.ts";

export const TEST_OWNER = 424_242;
const TEST_BOT_TOKEN = "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQrr";
const NO_RESPONSE_RE = /^no response needed\.?$/i;

export class FakeTelegram implements TelegramTransport {
  readonly sent: { text?: string; path?: string; caption?: string }[] = [];
  fail: ((attempt: number) => Error | null) | null = null;
  gate: Promise<unknown> | null = null;
  attempts = 0;

  shouldSend(text: string): boolean {
    return text.trim() !== "" && !NO_RESPONSE_RE.test(text.trim());
  }
  split(text: string, markdown: boolean): string[] {
    return splitTelegramMessage(text, markdown ? undefined : 4_096);
  }
  private async deliver(item: FakeTelegram["sent"][number]): Promise<number> {
    this.attempts += 1;
    await this.gate;
    const failure = this.fail?.(this.attempts);
    if (failure) throw failure;
    this.sent.push(item);
    return 1_000 + this.sent.length;
  }
  sendText(_chat: number, text: string): Promise<number> {
    return this.deliver({ text });
  }
  sendFile(_chat: number, path: string, caption?: string): Promise<number> {
    return this.deliver({ path, caption });
  }
  isPermanentFailure(error: unknown): boolean {
    return String(error).includes("permanent");
  }
}

export interface Harness {
  dir: string;
  store: WorkStore;
  media: MediaStore;
  timeline: Timeline;
  telegram: FakeTelegram;
  hub: DeliveryHub;
  write(path: string, content: string | Uint8Array): Promise<string>;
  serve(
    options?: Partial<NativeApiOptions>,
    server?: Partial<MiniAppServerOptions>,
  ): Promise<NativeClient>;
  runner(execute: (run: Work, signal: AbortSignal) => Promise<Output>): WorkRunner;
  close(): Promise<void>;
}

export interface LiveEvent {
  type: string;
  seq: number;
  ts: number;
  data: Record<string, unknown> & { message?: TimelineMessage };
}

export class LiveSocket {
  readonly events: LiveEvent[] = [];
  readonly socket: WebSocket;
  closeCode: number | null = null;

  constructor(url: string, token: string) {
    this.socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    this.socket.addEventListener("message", (event) => {
      this.events.push(JSON.parse(String(event.data)) as LiveEvent);
    });
    this.socket.addEventListener("close", (event) => {
      this.closeCode = event.code;
    });
  }

  async waitFor(match: (event: LiveEvent) => boolean, timeoutMs = 3_000): Promise<LiveEvent> {
    return until(() => this.events.find(match), timeoutMs);
  }

  messages(type = "message.created"): string[] {
    return this.events
      .filter((event) => event.type === type)
      .map((event) => event.data.message?.text ?? "");
  }

  close(): void {
    this.socket.close();
  }
}

export async function until<T>(
  read: () => T | null | undefined | false,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition");
    await Bun.sleep(5);
  }
}

export class NativeClient {
  readonly base: string;
  readonly auth: DeviceAuth;
  readonly handle: MiniAppServerHandle;
  token = "";
  refreshToken = "";
  deviceId = "";

  constructor(handle: MiniAppServerHandle) {
    if (!handle.native) throw new Error("Native API is not enabled");
    this.handle = handle;
    this.auth = handle.native.auth;
    this.base = `http://127.0.0.1:${handle.port}`;
  }

  async pair(name = "Test Mac"): Promise<void> {
    const { code } = this.auth.createPairingCode();
    const { status, body } = await this.post("/v1/auth/pair", {
      code,
      deviceName: name,
      platform: "macos",
    });
    if (status !== 201) throw new Error(`Pairing failed: ${JSON.stringify(body)}`);
    this.adopt(body);
  }

  adopt(grant: Record<string, unknown>): void {
    this.token = String(grant["accessToken"]);
    this.refreshToken = String(grant["refreshToken"]);
    this.deviceId = String(grant["deviceId"]);
  }

  raw(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    return fetch(`${this.base}${path}`, { ...init, headers });
  }

  async call<Body = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Body }> {
    const response = await this.raw(path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Body };
  }

  get<Body = Record<string, unknown>>(path: string) {
    return this.call<Body>("GET", path);
  }

  post<Body = Record<string, unknown>>(path: string, body: unknown = {}) {
    return this.call<Body>("POST", path, body);
  }

  live(afterSeq?: number): LiveSocket {
    const query = afterSeq === undefined ? "" : `?afterSeq=${afterSeq}`;
    return new LiveSocket(`${this.base.replace("http", "ws")}/v1/ws${query}`, this.token);
  }
}

/** A complete isolated backend: temp workspace, SQLite, fake Telegram and a real HTTP server. */
export async function createHarness(nativeEnabled = true): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "rachel-native-"));
  await mkdir(join(dir, "rachel-memory", "context"), { recursive: true });
  const store = new WorkStore(join(dir, "rachel-memory", "rachel.db"));
  const media = new MediaStore({
    db: store.db,
    dir: join(dir, "native-files"),
    ownerId: String(TEST_OWNER),
  });
  const timeline = new Timeline(store.db, media, String(TEST_OWNER));
  const telegram = new FakeTelegram();
  const hub = new DeliveryHub({ ownerChat: TEST_OWNER, timeline, media, telegram, nativeEnabled });
  const handles: MiniAppServerHandle[] = [];
  const runners: WorkRunner[] = [];

  return {
    dir,
    store,
    media,
    timeline,
    telegram,
    hub,
    async write(path, content) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      return target;
    },
    async serve(options = {}, server = {}) {
      const handle = await createMiniAppServer({
        port: 0,
        botToken: TEST_BOT_TOKEN,
        ownerId: TEST_OWNER,
        todosPath: join(dir, "rachel-memory", "context", "todos.md"),
        sharedDir: dir,
        store,
        model: "test-model",
        pollIntervalMs: 60,
        readVoiceQuota: () => Promise.resolve(null),
        readAntigravityQuota: () => Promise.resolve(null),
        native: {
          timeline,
          media,
          hub,
          steer: () => Promise.resolve(),
          answer: () => false,
          stop: () => undefined,
          resume: (id) => store.resume(id),
          retryDelivery: () => undefined,
          wake: () => undefined,
          pollIntervalMs: 20,
          ...options,
        },
        ...server,
      });
      handles.push(handle);
      return new NativeClient(handle);
    },
    runner(execute) {
      const runner = new WorkRunner(store, {
        owner: TEST_OWNER,
        execute,
        send: (item) =>
          hub.telegramSend(item.chat, () =>
            item.path
              ? telegram.sendFile(item.chat, item.path)
              : telegram.sendText(item.chat, item.text ?? ""),
          ),
        publish: (run) => hub.publishRun(run),
        onSent: (run, part) => hub.recordRunPart(run, part),
        onSendFailed: (run, error) => hub.recordRunFailure(run, error),
      });
      runners.push(runner);
      return runner;
    },
    async close() {
      telegram.gate = null;
      for (const runner of runners) await runner.shutdown();
      for (const handle of handles) await handle.close();
      await hub.drain(500);
      store.db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
