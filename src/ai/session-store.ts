import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { env } from "../config/env.ts";
import { migrateLegacyDb, WorkStore } from "../lib/work-store.ts";

function migrateLegacyProviderSessions(candidate: WorkStore, provider: string): void {
  const current = join(env.SHARED_FOLDER_PATH, `.${provider}-sessions.json`);
  const legacy = join(env.SHARED_FOLDER_PATH, ".sessions.json");
  const path = existsSync(current) ? current : provider === "claude" ? legacy : current;
  if (!existsSync(path)) return;
  const entries: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!entries || typeof entries !== "object" || Array.isArray(entries))
    throw new Error(`Invalid legacy sessions: ${path}`);
  for (const [key, id] of Object.entries(entries)) {
    if (typeof id === "string")
      candidate.db.run("INSERT OR IGNORE INTO sessions(provider,key,id) VALUES(?,?,?)", [
        provider,
        key,
        id,
      ]);
  }
}

let store: WorkStore | undefined;
export function getStore(): WorkStore {
  if (store) return store;
  const memDir = join(env.SHARED_FOLDER_PATH, "rachel-memory");
  const dbPath = join(memDir, "rachel.db");
  migrateLegacyDb(dbPath, join(memDir, "tasks.db"));
  const candidate = new WorkStore(dbPath);
  try {
    candidate.db.transaction(() => {
      for (const provider of ["codex", "claude"]) {
        migrateLegacyProviderSessions(candidate, provider);
      }
    })();
  } catch (error) {
    candidate.db.close();
    throw error;
  }
  store = candidate;
  return store;
}
