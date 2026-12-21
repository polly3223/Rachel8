import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getStore } from "../ai/session-store.ts";
import { env } from "../config/env.ts";
import {
  buildCoreMemoryUpdateBlock,
  buildStaticSystemPrompt,
  buildTurnContext,
  computeCoreMemoryDigest,
  formatLocalDate,
  initializeMemorySystem,
  loadContext,
  redactSecrets,
  saveContext,
  searchMemory,
  syncMemoryIndex,
  updateCoreMemory,
} from "./memory.ts";
import { setVoiceReplies } from "./reasoning-effort.ts";

test("ranks the named project across all topics and loads it when mentioned naturally", async () => {
  await initializeMemorySystem();
  for (let n = 0; n < 10; n++)
    await saveContext(`aaa-review-${n}`, "Casual mention of attestation.");
  await saveContext(
    "prem-exampleclient",
    `Customer overview.\n${"x".repeat(2800)}\nAttestation uses the project-specific reference.`,
  );
  const results = await searchMemory("ExampleClient attestation");
  expect(results).toHaveLength(8);
  expect(results[0]?.topic).toBe("prem-exampleclient");
  expect(results[0]?.excerpt).toContain("project-specific reference");
  expect(await searchMemory("?!")).toEqual([]);
  const turnContext = await buildTurnContext("legacy", "Parliamo di ExampleClient.");
  expect(turnContext).toContain("prem-exampleclient:\nCustomer overview");
  expect(turnContext).not.toContain("Casual mention of attestation.");
});

test("separates static system prompt from per-turn context and omits empty background reports", async () => {
  await initializeMemorySystem();
  const store = getStore();
  const emptyRun = store.enqueue("task", "scheduled:silent-bash", { type: "bash" });
  store.finish(emptyRun.id, "succeeded", { text: "" });
  const quietRun = store.enqueue("task", "scheduled:watch", { type: "agent" });
  store.finish(quietRun.id, "succeeded", { text: "No response needed." });
  const usefulRun = store.enqueue("task", "scheduled:digest", { type: "agent" });
  store.finish(usefulRun.id, "succeeded", { text: "Digest summary ready." });

  const staticPrompt = await buildStaticSystemPrompt("BASE_RULES");
  expect(staticPrompt).toContain("BASE_RULES");
  expect(staticPrompt).not.toContain("Current work ID");
  expect(staticPrompt).not.toContain("Digest summary ready.");

  const turnContext = await buildTurnContext("239639387", "Parliamo di ExampleClient.", 999);
  expect(turnContext).toContain("Current work ID: 999; conversation: 239639387.");
  expect(turnContext).toContain("Digest summary ready.");
  expect(turnContext).not.toContain("silent-bash");
  expect(turnContext).not.toContain("No response needed.");
});

describe("formatLocalDate", () => {
  test("uses the Italian calendar day near UTC midnight", () => {
    expect(formatLocalDate(new Date("2026-07-16T22:30:00Z"))).toBe("2026-07-17");
    expect(formatLocalDate(new Date("2026-01-16T23:30:00Z"))).toBe("2026-01-17");
  });
});

test("redactSecrets masks Fluso developer tokens", () => {
  expect(redactSecrets("token fluso_AbCdEfGhIjKlMnOpQrStUvWxYz123456")).toBe(
    "token [credential redacted]",
  );
});

test("FTS5 indexes active, archive, core, and customer overviews with safe ranking and incremental sync", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rachel-fts-"));
  const db = new Database(":memory:");
  try {
    const memDir = join(dir, "rachel-memory");
    const ctxDir = join(memDir, "context");
    const arcDir = join(ctxDir, "_archive");
    const custDir = join(dir, "customers", "acme-corp");
    await mkdir(arcDir, { recursive: true });
    await mkdir(custDir, { recursive: true });

    await writeFile(join(memDir, "MEMORY.md"), "# Core\nGlobal enclave policy.\n", "utf8");
    await writeFile(
      join(ctxDir, "active-enclave.md"),
      "Active note about FLU-1361 enclave telemetry rollout.",
      "utf8",
    );
    await writeFile(
      join(arcDir, "old-enclave.md"),
      "Archived note about FLU-1361 enclave telemetry rollout and legacy FLU-1089 trace.",
      "utf8",
    );
    await writeFile(
      join(custDir, "OVERVIEW.md"),
      "# Acme Corp\nEnterprise confidential payload architecture review.\n",
      "utf8",
    );

    const cold = await syncMemoryIndex(db, dir);
    expect(cold).toEqual({ indexed: 4, removed: 0, total: 4 });

    // Unchanged disk is an exact zero-write no-op.
    const noop = await syncMemoryIndex(db, dir);
    expect(noop).toEqual({ indexed: 0, removed: 0, total: 4 });

    // Active context outranks archive for identical query terms.
    const fluResults = await searchMemory("FLU-1361 enclave", { db, sharedDir: dir });
    expect(fluResults[0]?.topic).toBe("active-enclave");
    expect(fluResults[0]?.source).toBe("context");
    expect(fluResults.some((r) => r.topic === "old-enclave" && r.source === "archive")).toBe(true);

    // Archive-only token is still searchable.
    const archivedOnly = await searchMemory("FLU-1089", { db, sharedDir: dir });
    expect(archivedOnly[0]?.topic).toBe("old-enclave");
    expect(archivedOnly[0]?.source).toBe("archive");

    // Customer OVERVIEW.md indexing.
    const custResults = await searchMemory("Acme payload", { db, sharedDir: dir });
    expect(custResults[0]?.topic).toBe("customer:acme-corp");
    expect(custResults[0]?.source).toBe("customer");

    // Punctuation and FTS5 operator queries never throw.
    expect(await searchMemory("?!", { db, sharedDir: dir })).toEqual([]);
    expect(await searchMemory("C++", { db, sharedDir: dir })).toEqual([]);
    await expect(
      searchMemory('NOT OR NEAR "quoted" (paren) ^boost', { db, sharedDir: dir }),
    ).resolves.toEqual([]);

    // Incremental re-index after editing one file and removing another.
    const editedPath = join(ctxDir, "active-enclave.md");
    await writeFile(editedPath, "Updated quantum-handshake milestone for FLU-1361.", "utf8");
    const future = new Date(Date.now() + 5_000);
    await utimes(editedPath, future, future);
    const inc = await syncMemoryIndex(db, dir);
    expect(inc).toEqual({ indexed: 1, removed: 0, total: 4 });
    const updatedSearch = await searchMemory("quantum-handshake", { db, sharedDir: dir });
    expect(updatedSearch[0]?.topic).toBe("active-enclave");

    await rm(join(arcDir, "old-enclave.md"));
    const delSync = await syncMemoryIndex(db, dir);
    expect(delSync).toEqual({ indexed: 0, removed: 1, total: 3 });

    // Defensive recovery if FTS table is corrupted/dropped.
    db.exec("DROP TABLE memory_fts");
    const recovered = await searchMemory("Acme payload", { db, sharedDir: dir });
    expect(recovered[0]?.topic).toBe("customer:acme-corp");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadContext falls back read-only to _archive while preserving strict topic validation", async () => {
  await initializeMemorySystem();
  const arcDir = join(env.SHARED_FOLDER_PATH, "rachel-memory", "context", "_archive");
  await mkdir(arcDir, { recursive: true });
  await writeFile(join(arcDir, "archived-only.md"), "Historical receipt body.", "utf8");
  expect(await loadContext("archived-only")).toBe("Historical receipt body.");
  await expect(loadContext("../etc/passwd")).rejects.toThrow("Invalid memory topic");
  await expect(loadContext("UpperCase")).rejects.toThrow("Invalid memory topic");
});

test("buildTurnContext strips attachment metadata, blocks generic/ambiguous aliases, caps head+tail, and triggers writing-style", async () => {
  await initializeMemorySystem();
  await saveContext("fluso-audio", "Fluso audio debug notes.");
  await saveContext("fluso-docs", "Fluso docs notes.");
  await saveContext("prem-sharedslug", "Prem shared slug notes.");
  await saveContext("fluso-sharedslug", "Fluso shared slug notes.");
  await saveContext(
    "prem-longproject",
    `PROJECT_HEADER_MARKER\n${"A".repeat(4500)}\nLATEST_RECENT_DECISION_MARKER`,
  );
  await saveContext(
    "owner-writing-style",
    [
      "# Owner Writing Style",
      "## Global Baseline",
      "Keep replies short and direct without em dashes.",
      "## 1. WhatsApp / Telegram",
      "Pure spoken-thought text message, 1-2 short sentences.",
      "## 2. Internal Slack",
      "Peer-to-peer chat, no memo templates.",
      "## 3. External Email",
      "Professional greeting matching local time.",
    ].join("\n"),
  );

  // Attachment metadata must NEVER trigger fluso-audio.
  const voiceTurn = await buildTurnContext(
    "239639387",
    [
      "18/12 12:30 CET [Telegram message 20010] ",
      "Attachment saved at: /home/user/shared/telegram-files/20261218-voice.ogg",
      "Native audio attachment (12s): call read_file on /home/user/shared/telegram-files/20261218-voice.ogg to listen directly before replying.",
    ].join("\n\n"),
    501,
  );
  expect(voiceTurn).not.toContain("fluso-audio:");

  // Generic suffix words and ambiguous suffixes across topics must not trigger.
  const genericTurn = await buildTurnContext(
    "239639387",
    "Ho un problema con audio e docs e sharedslug https://example.com/fluso-audio",
    502,
  );
  expect(genericTurn).not.toContain("fluso-audio:");
  expect(genericTurn).not.toContain("fluso-docs:");
  expect(genericTurn).not.toContain("prem-sharedslug:");
  expect(genericTurn).not.toContain("fluso-sharedslug:");

  // Smart 3000-char cap preserves both header and most recent tail.
  const longTurn = await buildTurnContext("239639387", "Aggiornamento su longproject", 503);
  expect(longTurn).toContain("prem-longproject:\nPROJECT_HEADER_MARKER");
  expect(longTurn).toContain("\n[...]\n");
  expect(longTurn).toContain("LATEST_RECENT_DECISION_MARKER");
  const extractStart = longTurn.indexOf("prem-longproject:\n") + "prem-longproject:\n".length;
  const extractBody = longTurn.slice(extractStart).split("\n\nRecent background")[0] ?? "";
  expect(extractBody.length).toBeLessThanOrEqual(3000);

  // Generic writing-style micro-trigger injects compact medium-focused rules.
  const whatsappDraft = await buildTurnContext(
    "239639387",
    "18/12 12:35 CET [Telegram message 20011] Scrivi una bozza WhatsApp veloce",
    504,
  );
  expect(whatsappDraft).toContain("owner-writing-style:");
  expect(whatsappDraft).toContain("Global Baseline");
  expect(whatsappDraft).toContain("WhatsApp / Telegram");
  expect(whatsappDraft).not.toContain("External Email");

  // Non-drafting prompt does NOT inject writing-style.
  const nonDraft = await buildTurnContext("239639387", "Che ore sono adesso?", 505);
  expect(nonDraft).not.toContain("owner-writing-style:");
});

test("computeCoreMemoryDigest and buildCoreMemoryUpdateBlock reflect MEMORY.md and topic changes", async () => {
  await initializeMemorySystem();
  await updateCoreMemory("# Core V1\nRule one.");
  const d1 = await computeCoreMemoryDigest();
  await updateCoreMemory("# Core V2\nRule two.");
  const d2 = await computeCoreMemoryDigest();
  expect(d1).not.toBe(d2);
  const block = await buildCoreMemoryUpdateBlock();
  expect(block).toContain("[Core memory updated — refreshed MEMORY.md and active topic list]");
  expect(block).toContain("# Core V2");
  expect(block).toContain("Available topic files (read relevant files when needed):");
});

test("buildTurnContext injects voice replies preference only on direct owner numeric chats when enabled", async () => {
  await initializeMemorySystem();
  try {
    await setVoiceReplies(env.SHARED_FOLDER_PATH, false);
    const offChat = await buildTurnContext("239639387", "Ciao Rachel", 601);
    expect(offChat).not.toContain("Voice replies preference:");
    expect(offChat).not.toContain("rachel_speak");

    await setVoiceReplies(env.SHARED_FOLDER_PATH, true);
    const onChat = await buildTurnContext("239639387", "Ciao Rachel", 602);
    expect(onChat).toContain("Voice replies preference: ON (Rachel Hub).");
    expect(onChat).toContain("rachel_speak");
    expect(onChat).toContain("No response needed.");

    for (const nonDirectKey of ["worker:95", "scheduled:digest", "-1", "legacy"]) {
      const ctx = await buildTurnContext(nonDirectKey, "Run background task", 603);
      expect(ctx).not.toContain("Voice replies preference:");
    }
  } finally {
    await setVoiceReplies(env.SHARED_FOLDER_PATH, false);
  }
});
