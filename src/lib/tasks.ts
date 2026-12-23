import { getStore } from "../ai/session-store.ts";
import { shouldSend } from "../telegram/delivery.ts";
import { splitTelegramMessage } from "../telegram/message-chunks.ts";
import { logger } from "./logger.ts";
import { redactSecrets } from "./memory.ts";
import {
  type Output,
  type Task,
  taskData,
  type TaskType,
  type Work,
  type WorkStore,
} from "./work-store.ts";
import { dispatchWorkerMessages, getWorker, stopWorker } from "./workers.ts";

export interface Delivery {
  chat: number;
  text?: string;
  path?: string;
}
export interface WorkerHooks {
  execute: (run: Work, signal: AbortSignal) => Promise<Output>;
  send: (item: Delivery) => Promise<number>;
  owner: number;
  steer?: (key: string, text: string) => Promise<boolean>;
  /** Native channel: publishes a saved result independently of Telegram delivery. */
  publish?: (run: Work) => Promise<void>;
  onSent?: (run: Work, part: { index: number; textParts: number; receipt: number }) => void;
  onSendFailed?: (run: Work, error: unknown) => void;
}

/** Execution and delivery have independent lifecycles. A send retry cannot rerun a tool. */
export class WorkRunner {
  readonly store: WorkStore;
  readonly hooks: WorkerHooks;
  private timer?: ReturnType<typeof setInterval>;
  private active = new Map<number, AbortController>();
  private delivering = false;
  private stopped = false;
  private messaging = false;
  private publishing = false;

  constructor(store: WorkStore, hooks: WorkerHooks) {
    this.store = store;
    this.hooks = hooks;
  }

  start(): void {
    this.store.recover();
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  private launchClaimedRun(run: Work): void {
    const abort = new AbortController();
    this.active.set(run.id, abort);
    this.hooks
      .execute(run, abort.signal)
      .then(
        (output) => this.store.finish(run.id, "succeeded", output),
        (error) =>
          this.store.finish(
            run.id,
            this.stopped ? "interrupted" : abort.signal.aborted ? "cancelled" : "failed",
            {
              text: this.stopped
                ? `Work #${run.id} was interrupted by a restart. Its checkpoint is saved; use /resume ${run.id} to recover it.`
                : abort.signal.aborted
                  ? `Stopped work #${run.id}.`
                  : `Work #${run.id} failed: ${redactSecrets(String(error))}`,
            },
          ),
      )
      .catch((error) =>
        logger.error("Cannot persist work result", { runId: run.id, error: String(error) }),
      )
      .finally(() => {
        this.active.delete(run.id);
        this.publishNow();
      });
  }

  private publishNow(): void {
    this.publish().catch((error) =>
      logger.error("Native publication tick failed", { error: String(error) }),
    );
  }

  /** Native delivery loop. It shares no state, ordering or backoff with the Telegram loop. */
  async publish(): Promise<void> {
    const { publish } = this.hooks;
    if (!publish || this.publishing) return;
    this.publishing = true;
    try {
      for (
        let batch = this.store.pendingPublication();
        batch.length;
        batch = this.store.pendingPublication()
      ) {
        for (const run of batch) await this.publishRun(run, publish);
      }
    } finally {
      this.publishing = false;
    }
  }

  private async publishRun(run: Work, publish: (run: Work) => Promise<void>): Promise<void> {
    try {
      await publish(run);
      this.store.db.run("UPDATE runs SET native_delivered=-1 WHERE id=?", [run.id]);
    } catch (error) {
      logger.warn("Native publication failed", { runId: run.id, error: String(error) });
      this.store.db.run(
        "UPDATE runs SET native_attempts=native_attempts+1,native_next=? WHERE id=?",
        [Date.now() + Math.min(300_000, 5000 * 2 ** run.native_attempts), run.id],
      );
    }
  }

  private fillKindSlots(kind: "telegram" | "task"): void {
    let count = [...this.active.keys()].filter((id) => this.store.get(id)?.kind === kind).length;
    while (count < 2) {
      const run = this.store.claim(kind);
      if (!run) break;
      this.launchClaimedRun(run);
      count++;
    }
  }

  tick(): void {
    if (this.stopped) return;
    this.store.due();
    for (const [id, abort] of this.active) {
      const worker = this.store.get(id)?.worker_id;
      if (worker && getWorker(this.store, worker)?.stopped) abort.abort();
    }
    if (!this.messaging) {
      this.messaging = true;
      dispatchWorkerMessages(this.store, this.hooks.steer ?? (() => Promise.resolve(false)))
        .catch((error) => logger.error("Worker message dispatch failed", { error: String(error) }))
        .finally(() => {
          this.messaging = false;
        });
    }
    // Reserve foreground capacity even while two unrelated background jobs are running.
    this.fillKindSlots("telegram");
    this.fillKindSlots("task");
    this.publishNow();
    if (!this.delivering) {
      this.deliver().catch((error) =>
        logger.error("Delivery tick failed", { error: String(error) }),
      );
    }
  }

  /** Cross-channel bookkeeping must never look like a failed (and therefore repeated) send. */
  private observe(record: () => void): void {
    try {
      record();
    } catch (error) {
      logger.warn("Delivery state mirror failed", { error: String(error) });
    }
  }

  private async deliverRun(run: Work, chat: number): Promise<void> {
    if (!run.result) return;
    const output = JSON.parse(run.result) as Output;
    const items: Delivery[] = run.delivery
      ? (JSON.parse(run.delivery) as Delivery[])
      : [
          ...(shouldSend(output.text)
            ? splitTelegramMessage(output.text).map((text) => ({ chat, text }))
            : []),
          ...(output.artifacts ?? []).map((path) => ({ chat, path })),
        ];
    const textParts = items.filter((item) => item.path === undefined).length;
    if (!run.delivery) {
      this.store.db.run("UPDATE runs SET delivery=? WHERE id=?", [JSON.stringify(items), run.id]);
    }
    for (let i = run.delivered; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const receipt = await this.hooks.send(item);
      this.store.db.transaction(() => {
        this.store.db.run("INSERT OR REPLACE INTO delivery_receipts VALUES(?,?,?)", [
          run.id,
          i,
          receipt,
        ]);
        this.store.db.run("UPDATE runs SET delivered=? WHERE id=?", [i + 1, run.id]);
      })();
      this.observe(() => this.hooks.onSent?.(run, { index: i, textParts, receipt }));
    }
    this.store.db.run("UPDATE runs SET delivered=-1,delivery_error=NULL WHERE id=?", [run.id]);
  }

  async deliver(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    try {
      const blocked = new Set<number>();
      for (const run of this.store.pendingDelivery()) {
        if (this.stopped) break;
        const chat = run.kind === "telegram" ? Number(run.key) : this.hooks.owner;
        if (blocked.has(chat)) continue;
        if (run.next_delivery > Date.now()) {
          blocked.add(chat);
          continue;
        }
        try {
          await this.deliverRun(run, chat);
        } catch (error) {
          blocked.add(chat);
          this.store.db.run(
            "UPDATE runs SET attempts=attempts+1,next_delivery=?,delivery_error=? WHERE id=?",
            [
              Date.now() + Math.min(300_000, 5000 * 2 ** run.attempts),
              redactSecrets(String(error)),
              run.id,
            ],
          );
          this.observe(() => this.hooks.onSendFailed?.(run, error));
        }
      }
    } finally {
      this.delivering = false;
    }
  }

  stop(id: number): boolean {
    const worker = this.store.get(id)?.worker_id;
    if (worker) stopWorker(this.store, worker);
    const abort = this.active.get(id);
    if (abort) abort.abort();
    else
      this.store.db.run(
        "UPDATE runs SET state='cancelled',activity='Cancelled' WHERE id=? AND state IN ('queued','steering')",
        [id],
      );
    return Boolean(abort);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    for (const abort of this.active.values()) abort.abort();
    // Leave the database open until provider callbacks settle; unclean exit is recovered on startup.
    const deadline = Date.now() + 8000;
    while (
      (this.active.size || this.delivering || this.messaging || this.publishing) &&
      Date.now() < deadline
    )
      await Bun.sleep(50);
  }
}

export async function executeShellTask(task: Task, signal: AbortSignal): Promise<Output | null> {
  const parsed = taskData.parse({ type: task.type, data: JSON.parse(task.data) as unknown });
  if (parsed.type === "agent") return null;
  if (parsed.type === "reminder") return { text: parsed.data.message };
  const commands =
    parsed.type === "bash"
      ? [["sh", "-c", parsed.data.command]]
      : parsed.data.targets.map((target) => ["pkill", "-f", "--", target]);
  for (const command of commands) {
    signal.throwIfAborted();
    const child = Bun.spawn(command, {
      stdout: "ignore",
      stderr: "ignore",
      detached: process.platform !== "win32",
    });
    const kill = (killSignal: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") child.kill(killSignal);
        else process.kill(-child.pid, killSignal);
      } catch {
        /* Already exited. */
      }
    };
    const abort = () => {
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 2000).unref();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const code = await child.exited;
      signal.throwIfAborted();
      if (code !== 0 && !(parsed.type === "cleanup" && code === 1))
        throw new Error(`Task ${task.name} exited with code ${code}`);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return { text: "" };
}

export function addTask(
  name: string,
  type: TaskType,
  data: Record<string, unknown>,
  options?: { cron?: string; delayMs?: number; timezone?: string },
): Task {
  return getStore().add(name, type, data, options);
}
export function removeTask(name: string): void {
  getStore().cancelSchedule(name);
}
export function listTasks(): Task[] {
  return getStore()
    .db.query("SELECT * FROM tasks WHERE enabled=1 ORDER BY next_run")
    .all() as Task[];
}
export function shutdownTasks(): void {
  getStore().db.close();
}
