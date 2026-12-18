import {
  generate,
  refreshConversationContext,
  shutdownAI,
  steerConversation,
} from "../ai/index.ts";
import { getStore } from "../ai/session-store.ts";
import type { Input } from "../ai/turn.ts";
import { env } from "../config/env.ts";
import { sendArtifact, sendChunks, sendText, telegram } from "../telegram/delivery.ts";
import {
  buildInput,
  type Incoming,
  incomingFor,
  releaseIncoming,
} from "../telegram/handlers/message.ts";
import { executeShellTask, WorkRunner } from "./tasks.ts";
import type { Task, Work, WorkStore } from "./work-store.ts";
import { getWorker, workerReviewInput } from "./workers.ts";

let runner: WorkRunner | undefined;

async function buildRunInput(
  store: WorkStore,
  run: Work,
  body: Task & { resumeOf?: number; workerReview?: boolean },
  incoming: Incoming | undefined,
  signal: AbortSignal,
): Promise<Input> {
  const input = body.workerReview
    ? { text: workerReviewInput(store, run.id) }
    : incoming
      ? await buildInput(incoming, signal)
      : { text: (JSON.parse(body.data) as { prompt: string }).prompt };
  if (run.worker_id) {
    const worker = getWorker(store, run.worker_id);
    if (!worker) throw new Error(`Worker #${run.worker_id} not found`);
    input.text = `You are managed worker #${worker.id} (${worker.name}), assigned by chief Rachel in conversation ${worker.chief_key}, parent work #${worker.parent_run}. Complete this bounded assignment, then return evidence, file/artifact paths, checks, blockers and remaining work for chief review. Do not send owner messages or artifacts directly, spawn additional workers, self-schedule continuation, or exceed the original authorization/budgets. Save checkpoints for long work.\nOriginal brief:\n${worker.prompt}\n\nCurrent instruction:\n${input.text}`;
  }
  const previousId = incoming?.resumeOf ?? body.resumeOf;
  if (previousId) {
    const previous = store.get(previousId);
    input.text = `Resume interrupted work #${previousId}. Inspect the current project state and completed actions before continuing; do not repeat sends, deployments or other effects already completed.\nSaved checkpoint (context):\n${previous?.checkpoint ?? "None"}\n\nOriginal request:\n${input.text}`;
  }
  return input;
}

function buildTelegramCallbacks(chat: number | undefined) {
  if (!chat) return {};
  let lastProgress = 0;
  return {
    onProgress: async (text: string) => {
      if (Date.now() - lastProgress < 5000) return;
      lastProgress = Date.now();
      await sendChunks(chat, text).catch(() => undefined);
    },
    onQuestion: async (text: string, choices: string[]) => {
      await sendChunks(
        chat,
        `${text}${choices.length ? `\n${choices.map((c) => `- ${c}`).join("\n")}` : ""}\n\nReply with /answer followed by your answer.`,
      );
    },
  };
}

async function executeWorkRun(store: WorkStore, run: Work, signal: AbortSignal) {
  let typing: ReturnType<typeof setInterval> | undefined;
  try {
    const body = JSON.parse(run.body) as Task & { resumeOf?: number; workerReview?: boolean };
    if (run.kind === "task") {
      const shell = await executeShellTask(body, signal);
      if (shell) return shell;
    }
    const incoming = run.kind === "telegram" ? incomingFor(run.id, run.body) : undefined;
    if (incoming?.refresh) {
      await refreshConversationContext(run.key, { signal, runId: run.id });
      return { text: "Fresh context loaded — ready and light again." };
    }
    const input = await buildRunInput(store, run, body, incoming, signal);
    const chat = run.kind === "telegram" ? Number(run.key) : undefined;
    typing = chat
      ? setInterval(() => {
          telegram.sendChatAction(chat, "typing").catch(() => undefined);
        }, 4500)
      : undefined;
    return await generate(run.key, input, {
      runId: run.id,
      signal,
      ...buildTelegramCallbacks(chat),
    });
  } finally {
    clearInterval(typing);
    releaseIncoming(run.id);
  }
}

export function startRuntime(): void {
  const store = getStore();
  runner = new WorkRunner(store, {
    owner: env.OWNER_TELEGRAM_USER_ID,
    steer: (key, text) => steerConversation(key, { text }),
    send: (item) =>
      item.path ? sendArtifact(item.chat, item.path) : sendText(item.chat, item.text ?? ""),
    execute: (run, signal) => executeWorkRun(store, run, signal),
  });
  runner.start();
}

export function stopWork(id: number): void {
  const run = getStore().get(id);
  if (!(run && ["queued", "running", "steering", "pending_message"].includes(run.state)))
    throw new Error("That work is not active or queued");
  runner?.stop(id);
}

export async function shutdownRuntime(): Promise<void> {
  shutdownAI();
  await runner?.shutdown();
  try {
    getStore().db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    /* Best-effort WAL flush on shutdown; startup recovery handles unclean exits. */
  }
}
