import type { Database } from "bun:sqlite";

import { logger } from "./logger.ts";
import type { MediaJson, MediaStore } from "./media-store.ts";

export type TimelineRole = "user" | "assistant" | "system";
export type TimelineSource = "telegram" | "native" | "rachel" | "scheduled" | "system";
export type TimelineKind = "text" | "voice" | "attachment" | "progress" | "question" | "notice";
export type ChannelState = "pending" | "sending" | "sent" | "failed" | "skipped";

export interface TimelineRow {
  seq: number;
  id: string;
  owner_id: string;
  client_message_id: string | null;
  dedupe_key: string | null;
  role: TimelineRole;
  source: TimelineSource;
  kind: TimelineKind;
  text: string;
  attachments: string;
  run_id: number | null;
  reply_to: string | null;
  created_at: number;
}

export interface ChannelDelivery {
  state: ChannelState;
  attempts: number;
  messageId: number | null;
  error: string | null;
}

export interface TimelineMessage {
  seq: number;
  id: string;
  clientMessageId: string | null;
  role: TimelineRole;
  source: TimelineSource;
  kind: TimelineKind;
  text: string;
  attachments: MediaJson[];
  runId: number | null;
  replyToMessageId: string | null;
  delivery: { native: ChannelDelivery; telegram: ChannelDelivery };
  createdAt: number;
}

export interface TimelineEvent {
  seq: number;
  type: "message.created" | "message.updated";
  message_id: string;
  created_at: number;
}

export interface AppendInput {
  role: TimelineRole;
  source: TimelineSource;
  kind: TimelineKind;
  text?: string;
  attachmentIds?: string[];
  runId?: number | null;
  replyTo?: string | null;
  clientMessageId?: string | null;
  dedupeKey?: string | null;
  createdAt?: number;
  telegram?: { state: ChannelState; messageId?: number; payload?: unknown; nextAttempt?: number };
}

export interface DeliveryRow {
  message_id: string;
  state: ChannelState;
  attempts: number;
  next_attempt: number;
  progress: number;
  receipt: number | null;
  error: string | null;
  payload: string | null;
}

const TELEGRAM = "telegram";
const RETAINED_EVENTS = 20_000;
const NATIVE_DELIVERED: ChannelDelivery = {
  state: "sent",
  attempts: 1,
  messageId: null,
  error: null,
};
const NOT_ADDRESSED: ChannelDelivery = {
  state: "skipped",
  attempts: 0,
  messageId: null,
  error: null,
};

export const telegramRef = (chat: number | string, messageId: number) => `${chat}:${messageId}`;

/**
 * One ordered, durable conversation log. Creations and updates share a single monotonic sequence,
 * so a client can resume from any cursor without missing a change.
 */
export class Timeline {
  readonly media: MediaStore;
  readonly ownerId: string;
  private readonly db: Database;
  private readonly listeners = new Set<() => void>();
  private notifying = false;

  constructor(db: Database, media: MediaStore, ownerId: string) {
    this.db = db;
    this.media = media;
    this.ownerId = ownerId;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Deferred so listeners never observe an outer transaction that might still roll back. */
  private notify(): void {
    if (this.notifying) return;
    this.notifying = true;
    queueMicrotask(() => {
      this.notifying = false;
      for (const listener of this.listeners) {
        try {
          listener();
        } catch (error) {
          logger.warn("Timeline listener failed", { error: String(error) });
        }
      }
    });
  }

  private event(type: TimelineEvent["type"], messageId: string): number {
    const row = this.db
      .query(
        "INSERT INTO timeline_events(owner_id,type,message_id,created_at) VALUES(?,?,?,?) RETURNING seq",
      )
      .get(this.ownerId, type, messageId, Date.now()) as { seq: number };
    return row.seq;
  }

  private findExisting(input: AppendInput): TimelineRow | null {
    return this.db
      .query(
        "SELECT * FROM timeline_messages WHERE owner_id=? AND (client_message_id=? OR dedupe_key=?)",
      )
      .get(
        this.ownerId,
        input.clientMessageId ?? null,
        input.dedupeKey ?? null,
      ) as TimelineRow | null;
  }

  append(input: AppendInput): { row: TimelineRow; created: boolean } {
    const result = this.db
      .transaction(() => {
        const existing = this.findExisting(input);
        if (existing) return { row: existing, created: false };
        const id = crypto.randomUUID();
        const seq = this.event("message.created", id);
        const row = this.db
          .query(
            `INSERT INTO timeline_messages(seq,id,owner_id,client_message_id,dedupe_key,role,source,
              kind,text,attachments,run_id,reply_to,created_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
          )
          .get(
            seq,
            id,
            this.ownerId,
            input.clientMessageId ?? null,
            input.dedupeKey ?? null,
            input.role,
            input.source,
            input.kind,
            input.text ?? "",
            JSON.stringify(input.attachmentIds ?? []),
            input.runId ?? null,
            input.replyTo ?? null,
            input.createdAt ?? Date.now(),
          ) as TimelineRow;
        if (input.telegram) this.insertDelivery(id, input.telegram);
        if (input.telegram?.messageId !== undefined)
          this.linkTelegram(this.ownerId, input.telegram.messageId, id);
        return { row, created: true };
      })
      .immediate();
    if (result.created) this.notify();
    return result;
  }

  private insertDelivery(id: string, delivery: NonNullable<AppendInput["telegram"]>): void {
    this.db.run(
      `INSERT INTO timeline_deliveries(message_id,channel,state,receipt,payload,next_attempt)
       VALUES(?,?,?,?,?,?)`,
      [
        id,
        TELEGRAM,
        delivery.state,
        delivery.messageId ?? null,
        delivery.payload === undefined ? null : JSON.stringify(delivery.payload),
        delivery.nextAttempt ?? 0,
      ],
    );
  }

  /** Record that a message changed (attachment ready, delivery state moved, and so on). */
  touch(id: string): void {
    this.event("message.updated", id);
    this.notify();
  }

  touchForMedia(mediaId: string): void {
    const rows = this.db
      .query(
        "SELECT m.id FROM timeline_messages m, json_each(m.attachments) a WHERE a.value=? AND m.owner_id=?",
      )
      .all(mediaId, this.ownerId) as { id: string }[];
    for (const row of rows) this.touch(row.id);
  }

  delivery(id: string): DeliveryRow | null {
    return this.db
      .query("SELECT * FROM timeline_deliveries WHERE message_id=? AND channel=?")
      .get(id, TELEGRAM) as DeliveryRow | null;
  }

  updateDelivery(id: string, patch: Partial<Omit<DeliveryRow, "message_id" | "payload">>): void {
    const current = this.delivery(id);
    if (!current) return;
    const next = { ...current, ...patch };
    this.db.run(
      `UPDATE timeline_deliveries SET state=?,attempts=?,next_attempt=?,progress=?,receipt=?,error=?
       WHERE message_id=? AND channel=?`,
      [
        next.state,
        next.attempts,
        next.next_attempt,
        next.progress,
        next.receipt,
        next.error,
        id,
        TELEGRAM,
      ],
    );
    const visible = next.state !== current.state || next.attempts !== current.attempts;
    if (visible) this.touch(id);
  }

  /** Atomically take one due retry. The lease lets another process recover after a crash. */
  claimDueDelivery(leaseMs: number, now = Date.now()): DeliveryRow | null {
    return this.db
      .query(
        `UPDATE timeline_deliveries SET state='sending',next_attempt=? WHERE rowid=(
           SELECT d.rowid FROM timeline_deliveries d JOIN timeline_messages m ON m.id=d.message_id
           WHERE d.channel=? AND d.payload IS NOT NULL AND d.state IN ('pending','sending')
             AND d.next_attempt<=? AND m.owner_id=? ORDER BY m.seq LIMIT 1) RETURNING *`,
      )
      .get(now + leaseMs, TELEGRAM, now, this.ownerId) as DeliveryRow | null;
  }

  linkTelegram(chat: number | string, messageId: number, timelineId: string): void {
    this.db.run(
      "INSERT OR REPLACE INTO timeline_refs(channel,external_id,message_id) VALUES(?,?,?)",
      [TELEGRAM, telegramRef(chat, messageId), timelineId],
    );
  }

  byTelegram(chat: number | string, messageId: number): string | null {
    const row = this.db
      .query("SELECT message_id FROM timeline_refs WHERE channel=? AND external_id=?")
      .get(TELEGRAM, telegramRef(chat, messageId)) as { message_id: string } | null;
    return row?.message_id ?? null;
  }

  row(id: string): TimelineRow | null {
    return this.db
      .query("SELECT * FROM timeline_messages WHERE id=? AND owner_id=?")
      .get(id, this.ownerId) as TimelineRow | null;
  }

  get(id: string): TimelineMessage | null {
    const row = this.row(id);
    return row ? this.json(row) : null;
  }

  byDedupeKey(key: string): TimelineRow | null {
    return this.db
      .query("SELECT * FROM timeline_messages WHERE owner_id=? AND dedupe_key=?")
      .get(this.ownerId, key) as TimelineRow | null;
  }

  runReceipt(runId: number, part: number): number | null {
    const row = this.db
      .query("SELECT message_id FROM delivery_receipts WHERE run_id=? AND part=?")
      .get(runId, part) as { message_id: number } | null;
    return row?.message_id ?? null;
  }

  /** Result bubbles of a run, without its milestones, questions or voice notes. */
  runResults(runId: number): TimelineRow[] {
    return this.db
      .query(
        "SELECT * FROM timeline_messages WHERE owner_id=? AND run_id=? AND dedupe_key LIKE 'run:%' ORDER BY seq",
      )
      .all(this.ownerId, runId) as TimelineRow[];
  }

  byClientId(clientMessageId: string): TimelineRow | null {
    return this.db
      .query("SELECT * FROM timeline_messages WHERE owner_id=? AND client_message_id=?")
      .get(this.ownerId, clientMessageId) as TimelineRow | null;
  }

  attachmentIds(row: TimelineRow): string[] {
    return JSON.parse(row.attachments) as string[];
  }

  json(row: TimelineRow): TimelineMessage {
    const telegram = this.delivery(row.id);
    const attachments = this.attachmentIds(row)
      .map((id) => this.media.get(id))
      .filter((media) => media !== null)
      .map((media) => this.media.json(media));
    return {
      seq: row.seq,
      id: row.id,
      clientMessageId: row.client_message_id,
      role: row.role,
      source: row.source,
      kind: row.kind,
      text: row.text,
      attachments,
      runId: row.run_id,
      replyToMessageId: row.reply_to,
      delivery: {
        native: NATIVE_DELIVERED,
        telegram: telegram
          ? {
              state: telegram.state,
              attempts: telegram.attempts,
              messageId: telegram.receipt,
              error: telegram.error,
            }
          : NOT_ADDRESSED,
      },
      createdAt: row.created_at,
    };
  }

  list(options: { afterSeq?: number; beforeSeq?: number; limit: number }): {
    messages: TimelineMessage[];
    hasMore: boolean;
  } {
    const forward = options.afterSeq !== undefined;
    const rows = this.db
      .query(
        `SELECT * FROM timeline_messages WHERE owner_id=? AND seq>? AND seq<?
         ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`,
      )
      .all(
        this.ownerId,
        options.afterSeq ?? 0,
        options.beforeSeq ?? Number.MAX_SAFE_INTEGER,
        options.limit + 1,
      ) as TimelineRow[];
    const hasMore = rows.length > options.limit;
    const page = rows.slice(0, options.limit);
    if (!forward) page.reverse();
    return { messages: page.map((row) => this.json(row)), hasMore };
  }

  latestSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM timeline_events").get() as {
      seq: number;
    };
    return row.seq;
  }

  oldestSeq(): number {
    const row = this.db.query("SELECT COALESCE(MIN(seq),0) AS seq FROM timeline_events").get() as {
      seq: number;
    };
    return row.seq;
  }

  eventsAfter(seq: number, limit: number): TimelineEvent[] {
    return this.db
      .query("SELECT * FROM timeline_events WHERE owner_id=? AND seq>? ORDER BY seq LIMIT ?")
      .all(this.ownerId, seq, limit) as TimelineEvent[];
  }

  /** Messages are kept forever; only the replay log is bounded. Older cursors must resync. */
  pruneEvents(retain = RETAINED_EVENTS): void {
    this.db.run("DELETE FROM timeline_events WHERE seq<=?", [this.latestSeq() - retain]);
  }
}
