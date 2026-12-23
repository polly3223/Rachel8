import { extname } from "node:path";

import { KeyedQueue } from "./keyed-queue.ts";
import { logger } from "./logger.ts";
import { type MediaKind, type MediaStore, oggDurationSeconds } from "./media-store.ts";
import { redactSecrets } from "./memory.ts";
import type { AppendInput, Timeline, TimelineKind, TimelineSource } from "./timeline.ts";
import type { Output, Work } from "./work-store.ts";

/** The low-level Telegram transport. It never sees the native channel, and vice versa. */
export interface TelegramTransport {
  shouldSend(text: string): boolean;
  split(text: string, markdown: boolean): string[];
  sendText(chat: number, text: string, markdown: boolean): Promise<number>;
  sendFile(chat: number, path: string, caption?: string, original?: boolean): Promise<number>;
  isPermanentFailure(error: unknown): boolean;
}

export interface SendOptions {
  kind?: TimelineKind;
  source?: TimelineSource;
  runId?: number;
  markdown?: boolean;
  /** Milestones go stale quickly, so a failed Telegram copy is not worth retrying. */
  retry?: boolean;
  /** How long the caller wants to wait for a Telegram receipt. Native delivery never waits. */
  telegramWaitMs?: number;
}

export interface FileOptions extends SendOptions {
  caption?: string;
  original?: boolean;
  mediaKind?: MediaKind;
  transcript?: string;
}

export interface DeliveryReceipt {
  messageId: number | null;
  timelineId: string | null;
  telegram: "sent" | "pending" | "failed" | "skipped";
  native: "sent" | "pending";
}

interface TelegramItem {
  text?: string;
  path?: string;
  caption?: string;
  original?: boolean;
}

interface TelegramPayload {
  items: TelegramItem[];
  markdown: boolean;
  retry: boolean;
}

export interface DeliveryHubOptions {
  ownerChat: number;
  timeline: Timeline;
  media: MediaStore;
  telegram: TelegramTransport;
  /** Without a native channel, a Telegram failure is a delivery failure and must surface. */
  nativeEnabled: boolean;
}

const MAX_ATTEMPTS = 6;
const LEASE_MS = 10 * 60_000;
const FILE_RECEIPT_WAIT_MS = 20_000;
const NATIVE_RETRY_DELAYS_MS = [250, 2_000, 15_000, 60_000];
const OGG_EXTENSIONS = new Set([".ogg", ".oga", ".opus"]);

const backoff = (attempts: number) => Math.min(300_000, 5_000 * 2 ** attempts);

/**
 * Fans every outbound message out to Telegram and the native timeline in parallel. Each channel has
 * its own durable state and retries; neither one ever waits for the other.
 */
export class DeliveryHub {
  readonly options: DeliveryHubOptions;
  private readonly telegramQueue = new KeyedQueue<number>();
  private retrying = false;
  private readonly background = new Set<Promise<unknown>>();

  constructor(options: DeliveryHubOptions) {
    this.options = options;
  }

  /** All Telegram sends for a chat share one queue, so milestones never overtake each other. */
  telegramSend<Result>(chat: number, send: () => Promise<Result>): Promise<Result> {
    return this.telegramQueue.run(chat, send);
  }

  sendMessage(text: string, options: SendOptions = {}): Promise<DeliveryReceipt> {
    const { telegram } = this.options;
    if (!telegram.shouldSend(text)) {
      return Promise.resolve({
        messageId: null,
        timelineId: null,
        telegram: "skipped",
        native: "sent",
      });
    }
    const markdown = options.markdown ?? true;
    const items = telegram.split(text, markdown).map((chunk) => ({ text: chunk }));
    return this.fanOut(items, options, () =>
      Promise.resolve({ kind: options.kind ?? "text", text }),
    );
  }

  async sendFile(path: string, options: FileOptions = {}): Promise<DeliveryReceipt> {
    if (!(await Bun.file(path).exists())) throw new Error(`File not found: ${path}`);
    const { caption, original } = options;
    const fileOptions = { telegramWaitMs: FILE_RECEIPT_WAIT_MS, ...options };
    return this.fanOut([{ path, caption, original }], fileOptions, async () => {
      const media = await this.importMedia(path, options);
      return { kind: options.kind ?? "attachment", text: caption ?? "", attachmentIds: [media.id] };
    });
  }

  sendVoice(path: string, options: FileOptions = {}): Promise<DeliveryReceipt> {
    return this.sendFile(path, { ...options, kind: "voice", mediaKind: "voice" });
  }

  /** Optional courtesy copy of a native message. It is already on the timeline, so Telegram only. */
  echoToTelegram(text: string): void {
    const { ownerChat, telegram } = this.options;
    this.track(
      this.telegramSend(ownerChat, async () => {
        for (const chunk of telegram.split(text, false))
          await telegram.sendText(ownerChat, chunk, false);
      }),
    );
  }

  private async importMedia(path: string, options: Pick<FileOptions, "mediaKind" | "transcript">) {
    const isOgg = OGG_EXTENSIONS.has(extname(path).toLowerCase());
    const tail = isOgg
      ? await Bun.file(path)
          .slice(-65_536)
          .bytes()
          .catch(() => null)
      : null;
    return this.options.media.importFile(path, {
      kind: options.mediaKind ?? (isOgg ? "voice" : undefined),
      transcript: options.transcript,
      durationSeconds: tail ? oggDurationSeconds(tail) : null,
    });
  }

  private async fanOut(
    items: TelegramItem[],
    options: SendOptions,
    build: () => Promise<Pick<AppendInput, "kind" | "text" | "attachmentIds">>,
  ): Promise<DeliveryReceipt> {
    const payload: TelegramPayload = {
      items,
      markdown: options.markdown ?? true,
      retry: this.options.nativeEnabled && options.retry !== false,
    };
    // The lease marks this process as the active sender until the first attempt settles.
    const append = async () =>
      this.options.timeline.append({
        ...(await build()),
        role: options.kind === "notice" ? "system" : "assistant",
        source: options.source ?? "rachel",
        runId: options.runId,
        telegram: { state: "sending", payload, nextAttempt: Date.now() + LEASE_MS },
      }).row.id;

    const native = this.persistNatively(append);
    let sent = 0;
    const telegram = this.telegramSend(this.options.ownerChat, () =>
      this.sendItems(payload, 0, (count) => {
        sent = count;
      }),
    );
    // Settle bookkeeping without making either channel wait for the other one.
    const settled = this.settleTelegram(native, telegram, payload, () => sent);
    this.track(settled);
    const timelineId = await native.first;

    if (!(this.options.nativeEnabled && timelineId)) {
      // Telegram is the only channel left, so its failure is the caller's failure.
      const messageId = await telegram;
      if (timelineId) await settled;
      return this.receipt(timelineId, messageId);
    }
    if (options.telegramWaitMs === Number.POSITIVE_INFINITY) await settled;
    else await Promise.race([settled, Bun.sleep(options.telegramWaitMs ?? 0)]);
    return this.receipt(timelineId, this.options.timeline.delivery(timelineId)?.receipt ?? null);
  }

  private receipt(timelineId: string | null, messageId: number | null): DeliveryReceipt {
    const state = timelineId ? this.options.timeline.delivery(timelineId)?.state : undefined;
    const telegram =
      messageId !== null || state === "sent" ? "sent" : state === "failed" ? "failed" : "pending";
    return { messageId, timelineId, telegram, native: timelineId ? "sent" : "pending" };
  }

  /** `first` reports the immediate outcome; `eventual` keeps retrying storage in the background. */
  private persistNatively(append: () => Promise<string>): {
    first: Promise<string | null>;
    eventual: Promise<string | null>;
  } {
    const attempt = append();
    const first = attempt.catch((error: unknown) => {
      logger.warn("Native delivery failed; retrying separately", { error: String(error) });
      return null;
    });
    const eventual = attempt.catch(async () => {
      for (const delay of NATIVE_RETRY_DELAYS_MS) {
        await Bun.sleep(delay);
        const id = await append().catch(() => null);
        if (id) return id;
      }
      logger.error("Native delivery gave up after repeated storage failures");
      return null;
    });
    return { first, eventual };
  }

  private async sendItems(payload: TelegramPayload, from: number, onSent?: (n: number) => void) {
    const { ownerChat, telegram } = this.options;
    let last = 0;
    for (const [index, item] of payload.items.entries()) {
      if (index < from) continue;
      last = item.path
        ? await telegram.sendFile(ownerChat, item.path, item.caption, item.original)
        : await telegram.sendText(ownerChat, item.text ?? "", payload.markdown);
      onSent?.(index + 1);
    }
    return last;
  }

  private async settleTelegram(
    native: { eventual: Promise<string | null> },
    telegram: Promise<number>,
    payload: TelegramPayload,
    progress: () => number,
  ): Promise<void> {
    const outcome = await telegram.then(
      (messageId) => ({ messageId, error: null }),
      (error: unknown) => ({ messageId: null, error }),
    );
    const id = await native.eventual;
    if (!id) return;
    if (outcome.messageId === null) {
      this.options.timeline.updateDelivery(id, { progress: progress() });
      this.recordFailure(id, outcome.error, payload.retry);
    } else {
      this.recordSuccess(id, outcome.messageId);
    }
  }

  private recordSuccess(id: string, messageId: number): void {
    const { timeline, ownerChat } = this.options;
    timeline.linkTelegram(ownerChat, messageId, id);
    const attempts = (timeline.delivery(id)?.attempts ?? 0) + 1;
    timeline.updateDelivery(id, { state: "sent", attempts, receipt: messageId, error: null });
  }

  private recordFailure(id: string, error: unknown, retry: boolean): void {
    const { timeline, telegram } = this.options;
    const attempts = (timeline.delivery(id)?.attempts ?? 0) + 1;
    const final = !retry || attempts >= MAX_ATTEMPTS || telegram.isPermanentFailure(error);
    timeline.updateDelivery(id, {
      state: final ? "failed" : "pending",
      attempts,
      next_attempt: Date.now() + backoff(attempts - 1),
      error: redactSecrets(String(error)).slice(0, 300),
    });
  }

  /** Resend due Telegram copies, including ones left behind by a crashed or short-lived process. */
  async retryDue(): Promise<void> {
    if (this.retrying) return;
    this.retrying = true;
    try {
      const { timeline, ownerChat } = this.options;
      for (let due = timeline.claimDueDelivery(LEASE_MS); due;) {
        const { message_id: id, progress } = due;
        const payload = JSON.parse(due.payload ?? "{}") as TelegramPayload;
        try {
          const messageId = await this.telegramSend(ownerChat, () =>
            this.sendItems(payload, progress, (sent) =>
              timeline.updateDelivery(id, { progress: sent }),
            ),
          );
          this.recordSuccess(id, messageId);
        } catch (error) {
          this.recordFailure(id, error, payload.retry);
        }
        due = timeline.claimDueDelivery(LEASE_MS);
      }
    } finally {
      this.retrying = false;
    }
  }

  /** Publish one saved run result natively. Stable keys make a retried publication harmless. */
  async publishRun(run: Work): Promise<void> {
    if (!run.result || (run.kind === "telegram" && run.key !== String(this.options.ownerChat)))
      return;
    const { telegram, timeline } = this.options;
    const output = JSON.parse(run.result) as Output;
    const base = {
      role: "assistant" as const,
      source: run.kind === "task" ? ("scheduled" as const) : ("rachel" as const),
      runId: run.id,
    };
    const textParts = telegram.shouldSend(output.text)
      ? telegram.split(output.text, true).length
      : 0;
    if (textParts > 0) {
      timeline.append({
        ...base,
        kind: run.state === "succeeded" ? "text" : "notice",
        text: output.text,
        dedupeKey: `run:${run.id}:text`,
        telegram: this.runTelegramState(run, textParts - 1),
      });
    }
    for (const [index, path] of (output.artifacts ?? []).entries()) {
      const dedupeKey = `run:${run.id}:artifact:${index}`;
      if (timeline.byDedupeKey(dedupeKey)) continue;
      const media = await this.importMedia(path, {});
      timeline.append({
        ...base,
        kind: media.kind === "voice" ? "voice" : "attachment",
        attachmentIds: [media.id],
        dedupeKey,
        telegram: this.runTelegramState(run, textParts + index),
      });
    }
  }

  /** Telegram may already have finished while a large artifact was being copied. */
  private runTelegramState(run: Work, part: number) {
    const messageId = this.options.timeline.runReceipt(run.id, part);
    if (messageId !== null) return { state: "sent" as const, messageId };
    return { state: run.delivered === -1 ? ("sent" as const) : ("pending" as const) };
  }

  /** Mirror the WorkRunner's durable Telegram receipts onto the matching native bubbles. */
  recordRunPart(run: Work, part: { index: number; textParts: number; receipt: number }): void {
    const isText = part.index < part.textParts;
    const key = isText
      ? `run:${run.id}:text`
      : `run:${run.id}:artifact:${part.index - part.textParts}`;
    const row = this.options.timeline.byDedupeKey(key);
    if (!row) return;
    this.options.timeline.linkTelegram(this.options.ownerChat, part.receipt, row.id);
    if (isText && part.index < part.textParts - 1) return;
    this.options.timeline.updateDelivery(row.id, {
      state: "sent",
      attempts: run.attempts + 1,
      receipt: part.receipt,
      error: null,
    });
  }

  recordRunFailure(run: Work, error: unknown): void {
    const { timeline } = this.options;
    const attempts = run.attempts + 1;
    for (const row of timeline.runResults(run.id)) {
      if (timeline.delivery(row.id)?.state !== "pending") continue;
      timeline.updateDelivery(row.id, {
        state: attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        attempts,
        error: redactSecrets(String(error)).slice(0, 300),
      });
    }
  }

  /** An explicit owner retry gives every unsent copy of this result a fresh set of attempts. */
  resetRunDelivery(runId: number): void {
    const { timeline } = this.options;
    for (const row of timeline.runResults(runId)) {
      if (timeline.delivery(row.id)?.state !== "failed") continue;
      timeline.updateDelivery(row.id, { state: "pending", attempts: 0, error: null });
    }
  }

  private track(work: Promise<unknown>): void {
    const guarded = work
      .catch((error: unknown) =>
        logger.warn("Delivery bookkeeping failed", { error: String(error) }),
      )
      .finally(() => this.background.delete(guarded));
    this.background.add(guarded);
  }

  /** Give in-flight sends a bounded chance to settle; anything left is recovered by its lease. */
  async drain(timeoutMs = 5_000): Promise<void> {
    await Promise.race([Promise.allSettled([...this.background]), Bun.sleep(timeoutMs)]);
  }
}
