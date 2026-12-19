import { join } from "node:path";

import { env } from "../config/env.ts";
import { migrateLegacyDb, WorkStore } from "../lib/work-store.ts";

export const SESSION_PROVIDER = "antigravity";

let store: WorkStore | undefined;

export function getStore(): WorkStore {
  if (store) return store;
  const memDir = join(env.SHARED_FOLDER_PATH, "rachel-memory");
  const dbPath = join(memDir, "rachel.db");
  migrateLegacyDb(dbPath, join(memDir, "tasks.db"));
  store = new WorkStore(dbPath);
  return store;
}
