import type { DeliveryHub } from "../lib/delivery-hub.ts";
import type { MediaRow, MediaStore } from "../lib/media-store.ts";
import { redactRecord, redactSecrets } from "../lib/memory.ts";
import type { Timeline, TimelineKind, TimelineMessage } from "../lib/timeline.ts";
import type { WorkStore } from "../lib/work-store.ts";
import {
  type Incoming,
  messageTime,
  type NativeFile,
  type NativeIncoming,
  type NativeQuote,
  rememberIncoming,
} from "../telegram/handlers/message.ts";
import { ApiError } from "./errors.ts";

export interface NativeSend {
  clientMessageId: string;
  text: string;
  attachmentIds: string[];
  replyToMessageId?: string | null;
  clientCreatedAt?: number;
}

export type Disposition = "queued" | "steering" | "command";

export interface NativeSendResult {
  message: TimelineMessage;
  duplicate: boolean;
  disposition: Disposition;
}

export interface IntakeDeps {
  ownerId: number;
  store: WorkStore;
  timeline: Timeline;
  media: MediaStore;
  hub?: DeliveryHub;
  /** Attempts live steering for a run that is already persisted, else leaves it queued. */
  steer: (runId: number, chatId: number, text: string) => Promise<void>;
  answer: (key: string, text: string) => boolean;
  stop: (runId: number) => void;
  wake: () => void;
  echoToTelegram?: boolean;
}

const COMMAND_RE = /^\/(answer|stop|refresh)(?:\s+([\s\S]*))?$/;
const MAX_OFFLINE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function toFile(row: MediaRow): NativeFile {
  return {
    path: row.path ?? "",
    name: row.file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    ...(row.duration_seconds === null ? {} : { durationSeconds: row.duration_seconds }),
  };
}

function readAttachments(media: MediaStore, ids: string[]): MediaRow[] {
  return ids.map((id) => {
    const row = media.get(id);
    if (row?.state !== "ready" || !row.path) {
      throw new ApiError("bad_request", "An attachment is missing or still uploading.", {
        attachmentId: id,
      });
    }
    return row;
  });
}

function messageKind(attachments: MediaRow[]): TimelineKind {
  if (attachments.length === 0) return "text";
  return attachments.every((row) => row.kind === "voice") ? "voice" : "attachment";
}

function readQuote(deps: IntakeDeps, id: string | null | undefined): NativeQuote | undefined {
  if (!id) return undefined;
  const row = deps.timeline.row(id);
  if (!row) throw new ApiError("bad_request", "The quoted message does not exist.");
  const files = deps.timeline
    .attachmentIds(row)
    .map((attachmentId) => deps.media.get(attachmentId))
    .filter((media) => media?.state === "ready" && media.path !== null)
    .filter((media) => media !== null)
    .map(toFile);
  return { label: row.client_message_id ?? row.id, text: row.text, sentAt: row.created_at, files };
}

function sentAt(input: NativeSend): number {
  const now = Date.now();
  const requested = input.clientCreatedAt ?? now;
  return requested > now || requested < now - MAX_OFFLINE_AGE_MS ? now : requested;
}

function activeRun(deps: IntakeDeps): number | null {
  const row = deps.store.db
    .query("SELECT id FROM runs WHERE key=? AND state='running' ORDER BY id LIMIT 1")
    .get(String(deps.ownerId)) as { id: number } | null;
  return row?.id ?? null;
}

/** The same owner controls that work on Telegram also work when typed in the native composer. */
function runCommand(deps: IntakeDeps, name: string, argument: string): string {
  const key = String(deps.ownerId);
  if (name === "answer") {
    return deps.answer(key, argument) ? "" : "There is no pending question.";
  }
  if (name === "refresh") {
    deps.store.enqueue("telegram", key, { messages: [], refresh: true });
    deps.wake();
    return "Context refresh queued.";
  }
  deps.store.cancelQueued(key);
  const running = activeRun(deps);
  if (running === null) return "Nothing is running.";
  deps.stop(running);
  return `Stopping work #${running}.`;
}

function acceptCommand(deps: IntakeDeps, input: NativeSend, command: RegExpExecArray) {
  const { row, created } = deps.timeline.append({
    role: "user",
    source: "native",
    kind: "text",
    text: redactSecrets(input.text),
    clientMessageId: input.clientMessageId,
    createdAt: sentAt(input),
  });
  if (created) {
    const notice = runCommand(deps, command[1] ?? "", command[2]?.trim() ?? "");
    if (notice) {
      deps.timeline.append({ role: "system", source: "system", kind: "notice", text: notice });
    }
  }
  return {
    message: deps.timeline.json(row),
    duplicate: !created,
    disposition: "command" as const,
  };
}

/** Persist the run and its bubble together, so a retried request can only ever find both. */
function persist(deps: IntakeDeps, input: NativeSend, attachments: MediaRow[]) {
  const { store, timeline } = deps;
  const quoted = readQuote(deps, input.replyToMessageId);
  const createdAt = sentAt(input);
  return store.db
    .transaction(() => {
      const existing = timeline.byClientId(input.clientMessageId);
      if (existing) return { row: existing, runId: existing.run_id, created: false };
      const native: NativeIncoming = {
        id: input.clientMessageId,
        text: input.text,
        sentAt: createdAt,
        files: attachments.map(toFile),
        ...(quoted ? { quoted } : {}),
      };
      const incoming: Incoming = { messages: [], native: [native] };
      const redacted = redactRecord(incoming);
      const run = store.enqueue("telegram", String(deps.ownerId), redacted);
      if (JSON.stringify(redacted) !== JSON.stringify(incoming)) rememberIncoming(run.id, incoming);
      const { row } = timeline.append({
        role: "user",
        source: "native",
        kind: messageKind(attachments),
        text: redactSecrets(input.text),
        attachmentIds: input.attachmentIds,
        runId: run.id,
        replyTo: input.replyToMessageId,
        clientMessageId: input.clientMessageId,
        createdAt,
      });
      return { row, runId: run.id, created: true };
    })
    .immediate();
}

function echoToTelegram(deps: IntakeDeps, input: NativeSend, attachments: MediaRow[]): void {
  if (!(deps.echoToTelegram && deps.hub)) return;
  const names = attachments.map((row) => row.file_name).join(", ");
  const text = [redactSecrets(input.text), names ? `[${names}]` : ""].filter(Boolean).join("\n");
  deps.hub.echoToTelegram(`You (desktop app):\n${text}`);
}

/** Native messages join the single owner conversation through the same durable queue as Telegram. */
export function acceptNativeMessage(deps: IntakeDeps, input: NativeSend): NativeSendResult {
  const duplicate = deps.timeline.byClientId(input.clientMessageId);
  if (duplicate) {
    return { message: deps.timeline.json(duplicate), duplicate: true, disposition: "queued" };
  }
  const command = input.attachmentIds.length ? null : COMMAND_RE.exec(input.text.trim());
  if (command) return acceptCommand(deps, input, command);

  const attachments = readAttachments(deps.media, input.attachmentIds);
  if (!input.text.trim() && attachments.length === 0) {
    throw new ApiError("bad_request", "Write a message or attach a file.");
  }
  const { row, runId, created } = persist(deps, input, attachments);
  const message = deps.timeline.json(row);
  if (!created || runId === null) return { message, duplicate: true, disposition: "queued" };
  echoToTelegram(deps, input, attachments);
  // Same rule as Telegram: plain text can steer; replies and files need their own prepared turn.
  const canSteer = attachments.length === 0 && !input.replyToMessageId && activeRun(deps) !== null;
  if (!canSteer) {
    deps.wake();
    return { message, duplicate: false, disposition: "queued" };
  }
  deps
    .steer(runId, deps.ownerId, `${messageTime(row.created_at / 1000)} ${input.text}`)
    .finally(() => deps.wake())
    .catch(() => undefined);
  return { message, duplicate: false, disposition: "steering" };
}
