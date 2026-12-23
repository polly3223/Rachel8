import type { Database } from "bun:sqlite";

/**
 * Channel-agnostic timeline, media and device tables. They live in rachel.db so every process
 * (service, CLI helpers, pairing script) shares one ordered event log.
 */
export function ensureNativeSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS timeline_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id TEXT NOT NULL,
      type TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS timeline_messages (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL,
      client_message_id TEXT,
      dedupe_key TEXT,
      role TEXT NOT NULL,
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      attachments TEXT NOT NULL DEFAULT '[]',
      run_id INTEGER,
      reply_to TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS timeline_client_id
      ON timeline_messages(owner_id, client_message_id) WHERE client_message_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS timeline_dedupe
      ON timeline_messages(owner_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS timeline_run ON timeline_messages(run_id);
    CREATE TABLE IF NOT EXISTS timeline_deliveries (
      message_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt INTEGER NOT NULL DEFAULT 0,
      progress INTEGER NOT NULL DEFAULT 0,
      receipt INTEGER,
      error TEXT,
      payload TEXT,
      PRIMARY KEY (message_id, channel)
    );
    CREATE INDEX IF NOT EXISTS timeline_deliveries_due
      ON timeline_deliveries(channel, state, next_attempt);
    CREATE TABLE IF NOT EXISTS timeline_refs (
      channel TEXT NOT NULL,
      external_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (channel, external_id)
    );
    CREATE TABLE IF NOT EXISTS native_media (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      received_bytes INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL,
      transcript TEXT,
      path TEXT,
      state TEXT NOT NULL,
      client_upload_id TEXT,
      external_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS native_media_client_upload
      ON native_media(owner_id, client_upload_id) WHERE client_upload_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS native_media_external ON native_media(external_id);
    CREATE TABLE IF NOT EXISTS native_pairing_codes (
      code_hash TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS native_devices (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      platform TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE,
      access_expires_at INTEGER NOT NULL,
      refresh_hash TEXT NOT NULL UNIQUE,
      refresh_expires_at INTEGER NOT NULL,
      previous_refresh_hash TEXT,
      rotation_confirmed INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS native_devices_previous ON native_devices(previous_refresh_hash);
    CREATE TABLE IF NOT EXISTS native_requests (
      owner_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS native_todo_links (
      old_id TEXT PRIMARY KEY,
      new_id TEXT NOT NULL,
      section TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

/** Runs finished before the upgrade were already read on Telegram; never replay them natively. */
export function ensureRunPublicationColumns(db: Database): void {
  const columns = db.query("PRAGMA table_info(runs)").all() as { name: string }[];
  if (columns.some((column) => column.name === "native_delivered")) return;
  db.exec(`
    ALTER TABLE runs ADD COLUMN native_delivered INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN native_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN native_next INTEGER NOT NULL DEFAULT 0;
    UPDATE runs SET native_delivered=-1 WHERE result IS NOT NULL;
  `);
}
