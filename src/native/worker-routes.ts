import { realpathSync, statSync } from "node:fs";
import { basename, extname, relative, resolve, sep } from "node:path";

import type { MediaJson, MediaStore } from "../lib/media-store.ts";
import { redactRecord, redactSecrets } from "../lib/memory.ts";
import type { Output, WorkStore } from "../lib/work-store.ts";
import {
  getWorker,
  messageWorker,
  type Worker,
  workerBoard,
  workerStatus,
} from "../lib/workers.ts";
import { ApiError } from "./errors.ts";

interface BoardRow {
  id: number;
  name: string;
  stopped: number;
  max_turns: number;
  run_id: number;
  state: string;
  activity: string;
  heartbeat: number | null;
  review_state: string | null;
  turns: number;
}

const PRIVATE_SEGMENTS = new Set(["vault"]);
const PRIVATE_EXTENSIONS = new Set([".db", ".db-shm", ".db-wal", ".env", ".key", ".pem"]);
const PATH_TOKEN_RE = /\/[^\s"'`<>()[\]{}|*]+/g;
const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/;
const MAX_ARTIFACTS = 20;
const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;

function summarize(row: BoardRow) {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    activity: row.activity,
    stopped: Boolean(row.stopped),
    turns: row.turns,
    maxTurns: row.max_turns,
    runId: row.run_id,
    reviewState: row.review_state,
    heartbeatAt: row.heartbeat,
  };
}

export type WorkerSummary = ReturnType<typeof summarize>;

export interface WorkerArtifact {
  name: string;
  path: string;
  media: MediaJson | null;
}

export function listWorkers(store: WorkStore, ownerId: number): WorkerSummary[] {
  return (workerBoard(store, String(ownerId)) as BoardRow[]).map(summarize);
}

export function requireWorker(store: WorkStore, ownerId: number, id: number): Worker {
  const worker = Number.isSafeInteger(id) ? getWorker(store, id) : null;
  if (worker?.chief_key !== String(ownerId)) throw new ApiError("not_found", "Worker not found.");
  return worker;
}

/** Worker output is data: only ordinary files inside the shared workspace can be opened from it. */
function shareablePath(sharedDir: string, candidate: string): string | null {
  try {
    const root = realpathSync(sharedDir);
    const path = realpathSync(resolve(root, candidate));
    if (!path.startsWith(`${root}${sep}`) || !statSync(path).isFile()) return null;
    const segments = relative(root, path).split(sep);
    const isPrivate =
      segments.some((segment) => segment.startsWith(".") || PRIVATE_SEGMENTS.has(segment)) ||
      PRIVATE_EXTENSIONS.has(extname(path).toLowerCase());
    return isPrivate || statSync(path).size > MAX_ARTIFACT_BYTES ? null : path;
  } catch {
    return null;
  }
}

function mentionedPaths(output: Output): string[] {
  const mentioned = (output.text.match(PATH_TOKEN_RE) ?? []).map((path) =>
    path.replace(TRAILING_PUNCTUATION_RE, ""),
  );
  return [...(output.artifacts ?? []), ...mentioned];
}

async function describeArtifacts(
  media: MediaStore,
  sharedDir: string,
  output: Output,
): Promise<WorkerArtifact[]> {
  const paths = new Set(
    mentionedPaths(output)
      .map((path) => shareablePath(sharedDir, path))
      .filter((path) => path !== null),
  );
  const root = realpathSync(sharedDir);
  return Promise.all(
    [...paths].slice(0, MAX_ARTIFACTS).map(async (path) => {
      const info = statSync(path);
      const externalId = `artifact:${path}:${Math.trunc(info.mtimeMs)}:${info.size}`;
      const row =
        media.byExternalId(externalId)[0] ??
        (await media.importFile(path, { externalId }).catch(() => null));
      return {
        name: basename(path),
        path: relative(root, path),
        media: row ? media.json(row) : null,
      };
    }),
  );
}

function parseOutput(result: string | null): Output {
  return result ? (JSON.parse(result) as Output) : { text: "" };
}

export async function readWorker(
  deps: { store: WorkStore; media: MediaStore; sharedDir: string; ownerId: number },
  id: number,
) {
  const worker = requireWorker(deps.store, deps.ownerId, id);
  const summary = listWorkers(deps.store, deps.ownerId).find((item) => item.id === worker.id);
  if (!summary) throw new ApiError("not_found", "Worker not found.");
  const runs = await Promise.all(
    workerStatus(deps.store, worker).runs.map(async (run) => {
      const output = parseOutput(run.result);
      return {
        id: run.id,
        state: run.state,
        activity: run.activity,
        requestId: run.requestId ?? null,
        instruction: redactSecrets(run.instruction),
        checkpoint: run.checkpoint ? redactSecrets(run.checkpoint) : null,
        report: output.text ? redactSecrets(output.text) : null,
        artifacts: await describeArtifacts(deps.media, deps.sharedDir, output),
        createdAt: run.created_at,
        startedAt: run.started_at,
      };
    }),
  );
  return { ...summary, prompt: redactSecrets(worker.prompt), runs };
}

export function sendWorkerMessage(
  store: WorkStore,
  ownerId: number,
  id: number,
  input: { requestId: string; message: string },
) {
  const worker = requireWorker(store, ownerId, id);
  try {
    const result = messageWorker(store, worker, redactRecord(input) as typeof input);
    return { runId: result.id, state: result.state, duplicate: result.duplicate ?? false };
  } catch (error) {
    throw new ApiError("conflict", error instanceof Error ? error.message : String(error));
  }
}
