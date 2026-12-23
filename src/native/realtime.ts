import type { ServerWebSocket, WebSocketHandler } from "bun";

import type { Timeline } from "../lib/timeline.ts";
import type { CanvasSummary, HubSnapshot, RunningItem } from "../miniapp/types.ts";

export interface SocketData {
  deviceId: string;
  /** Last timeline sequence this socket has received. Null means "start from now". */
  cursor: number | null;
}

export interface RealtimeOptions {
  timeline: Timeline;
  readRunning: () => RunningItem[];
  isDeviceActive: (deviceId: string) => boolean;
  onAudienceChange: () => void;
  pollIntervalMs?: number;
}

type Socket = ServerWebSocket<SocketData>;

export const MAX_REPLAY_EVENTS = 2_000;
export const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_SLOW_CONSUMER = 4408;
const PAGE_SIZE = 200;
const REVOCATION_CHECK_EVERY = 10;

/**
 * Pushes ordered timeline events to every connected device. The database is the only source, so
 * events written by another process are delivered exactly like local ones, and a reconnect replays
 * precisely what the socket missed.
 */
export class RealtimeHub {
  private readonly options: RealtimeOptions;
  private readonly sockets = new Set<Socket>();
  private readonly unsubscribe: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastActivity = "";
  private ticks = 0;

  readonly handler: WebSocketHandler<SocketData> = {
    maxPayloadLength: 64 * 1024,
    backpressureLimit: 8 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    sendPings: true,
    open: (ws) => this.open(ws),
    message: (ws, message) => this.receive(ws, message),
    close: (ws) => this.remove(ws),
  };

  constructor(options: RealtimeOptions) {
    this.options = options;
    this.unsubscribe = options.timeline.subscribe(() => this.flush());
  }

  get audience(): number {
    return this.sockets.size;
  }

  private send(ws: Socket, type: string, data: unknown, seq = ws.data.cursor ?? 0): boolean {
    // Ephemeral events reuse the socket cursor, so they can never move a client past a missed message.
    if (ws.send(JSON.stringify({ type, seq, ts: Date.now(), data })) !== 0) return true;
    ws.close(CLOSE_SLOW_CONSUMER, "Reconnect to resume");
    return false;
  }

  private open(ws: Socket): void {
    const { timeline } = this.options;
    const latestSeq = timeline.latestSeq();
    const requested = ws.data.cursor;
    const oldest = timeline.oldestSeq();
    const resync =
      requested !== null &&
      (requested > latestSeq ||
        requested + 1 < oldest ||
        latestSeq - requested > MAX_REPLAY_EVENTS);
    ws.data.cursor = requested === null || resync ? latestSeq : requested;
    this.sockets.add(ws);
    const running = this.options.readRunning();
    this.lastActivity = JSON.stringify(running);
    this.send(ws, "hello", { latestSeq, resync, serverTime: Date.now() });
    this.flushSocket(ws);
    this.send(ws, "activity.updated", { running });
    this.start();
    this.options.onAudienceChange();
  }

  private receive(ws: Socket, message: string | Buffer): void {
    try {
      const parsed = JSON.parse(String(message)) as { type?: unknown; id?: unknown } | null;
      if (parsed?.type !== "ping") return;
      this.send(ws, "pong", { id: typeof parsed.id === "string" ? parsed.id.slice(0, 64) : null });
    } catch {
      /* Unknown client frames are ignored for forward compatibility. */
    }
  }

  private remove(ws: Socket): void {
    if (!this.sockets.delete(ws)) return;
    if (this.sockets.size === 0) this.stop();
    this.options.onAudienceChange();
  }

  private start(): void {
    this.timer ??= setInterval(() => this.tick(), this.options.pollIntervalMs ?? 400);
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    this.flush();
    this.flushActivity();
    this.ticks = (this.ticks + 1) % REVOCATION_CHECK_EVERY;
    if (this.ticks === 0) this.dropRevoked();
  }

  flush(): void {
    for (const ws of [...this.sockets]) this.flushSocket(ws);
  }

  private flushSocket(ws: Socket): void {
    const { timeline } = this.options;
    for (;;) {
      const events = timeline.eventsAfter(ws.data.cursor ?? 0, PAGE_SIZE);
      for (const event of events) {
        const message = timeline.get(event.message_id);
        if (message && !this.send(ws, event.type, { message }, event.seq)) return;
        ws.data.cursor = event.seq;
      }
      if (events.length < PAGE_SIZE) return;
    }
  }

  private flushActivity(): void {
    const running = this.options.readRunning();
    const fingerprint = JSON.stringify(running);
    if (fingerprint === this.lastActivity) return;
    this.lastActivity = fingerprint;
    this.broadcast("activity.updated", { running });
  }

  private broadcast(type: string, data: unknown): void {
    for (const ws of [...this.sockets]) this.send(ws, type, data);
  }

  broadcastHub(snapshot: HubSnapshot): void {
    this.broadcast("hub.updated", { hub: snapshot });
  }

  broadcastCanvas(canvas: CanvasSummary | null): void {
    this.broadcast("canvas.updated", { canvas });
  }

  /** Revocation may come from the pairing CLI, which runs in a different process. */
  dropRevoked(): void {
    for (const ws of [...this.sockets]) {
      if (!this.options.isDeviceActive(ws.data.deviceId)) {
        ws.close(CLOSE_UNAUTHORIZED, "Device was unpaired");
      }
    }
  }

  close(): void {
    this.unsubscribe();
    this.stop();
    for (const ws of [...this.sockets]) ws.close(1001, "Server is restarting");
    this.sockets.clear();
  }
}
