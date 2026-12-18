import { expect, test } from "bun:test";

test("failed context bootstrap preserves the original conversation mapping", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "./scripts/test-env.ts",
      "--eval",
      `
    import { mock } from "bun:test";
    Bun.env.AI_PROVIDER = "codex";
    mock.module("./src/ai/auth.ts", () => ({ assertProviderAuthenticated: async () => {}, isProviderAuthFailure: () => false, ProviderAuthError: Error }));
    let turns = 0;
    mock.module("./src/ai/codex.ts", () => ({ runCodex: async options => {
      turns++;
      if (turns === 1) {
        options.onSession("original-thread");
        const path = options.input.text.match(/Write the handoff to this exact path: (.+)/)[1];
        await Bun.write(path, "Saved project state and completed actions. Keep the owner preferences and resume the pending review.");
        return {text:"CONTEXT_HANDOFF_READY"};
      }
      options.onSession("failed-bootstrap-thread");
      throw new Error("capacity");
    }}));
    const {getStore} = await import("./src/ai/session-store.ts");
    const {refreshConversationContext} = await import("./src/ai/index.ts");
    getStore().saveSession("codex", "owner", "original-thread");
    let failed = false;
    try { await refreshConversationContext("owner"); } catch { failed = true; }
    if (!failed || turns !== 2 || getStore().session("codex", "owner") !== "original-thread") throw new Error("Original mapping lost or work retried");
    if (getStore().db.query("SELECT * FROM sessions").all().length !== 1) throw new Error("Staged mapping leaked");
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
});

test("antigravity keeps system instructions static across turns and passes dynamic context in the user turn", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "./scripts/test-env.ts",
      "--eval",
      `
    import { mock } from "bun:test";
    Bun.env.AI_PROVIDER = "antigravity";
    mock.module("./src/ai/auth.ts", () => ({ assertProviderAuthenticated: async () => {}, isProviderAuthFailure: () => false, ProviderAuthError: Error }));
    const seen = [];
    mock.module("./src/ai/antigravity.ts", () => ({
      AntigravitySessionUnavailable: class extends Error {},
      runAntigravity: async options => {
        seen.push({ instructions: options.instructions, text: options.input.text, sessionId: options.sessionId });
        options.onSession("agy-session-1");
        return { text: "OK" };
      },
    }));
    const { generate } = await import("./src/ai/index.ts");
    await generate("239639387", { text: "hello 1" }, { runId: 101 });
    await generate("239639387", { text: "hello 2" }, { runId: 102 });
    if (seen.length !== 2) throw new Error("Expected 2 turns");
    if (seen[0].instructions !== seen[1].instructions) throw new Error("Static instructions drifted across turns");
    if (seen[0].instructions.includes("Current work ID")) throw new Error("Dynamic work ID leaked into static instructions");
    if (!seen[0].text.includes("Current work ID: 101") || !seen[1].text.includes("Current work ID: 102"))
      throw new Error("Dynamic work ID missing from turn context");
    if (seen[1].sessionId !== "agy-session-1") throw new Error("Session ID was not resumed");
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
});

test("antigravity hot-reloads core memory once when changed, skips when unchanged, and never duplicates on fresh fallback or refresh", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "./scripts/test-env.ts",
      "--eval",
      `
    import { mock } from "bun:test";
    Bun.env.AI_PROVIDER = "antigravity";
    mock.module("./src/ai/auth.ts", () => ({ assertProviderAuthenticated: async () => {}, isProviderAuthFailure: () => false, ProviderAuthError: Error }));
    class FakeUnavailable extends Error {}
    const seen = [];
    let failNextResume = false;
    mock.module("./src/ai/antigravity.ts", () => ({
      AntigravitySessionUnavailable: FakeUnavailable,
      runAntigravity: async options => {
        seen.push({ instructions: options.instructions, text: options.input.text, sessionId: options.sessionId });
        if (failNextResume && options.sessionId) {
          failNextResume = false;
          throw new FakeUnavailable("session expired");
        }
        options.onSession(options.sessionId ?? ("agy-session-" + seen.length));
        if (options.input.text.includes("Write the handoff to this exact path:")) {
          const path = options.input.text.match(/Write the handoff to this exact path: (.+)/)[1];
          await Bun.write(path, "Saved project state and completed actions. Keep the owner preferences and resume the pending review cleanly.");
          return { text: "CONTEXT_HANDOFF_READY" };
        }
        if (options.input.text.includes("CONTEXT_REFRESH_READY")) {
          return { text: "CONTEXT_REFRESH_READY" };
        }
        return { text: "OK" };
      },
    }));

    const { initializeMemorySystem, updateCoreMemory } = await import("./src/lib/memory.ts");
    const { generate, refreshConversationContext } = await import("./src/ai/index.ts");
    await initializeMemorySystem();
    await updateCoreMemory("# Core Memory V1");

    // Turn 1: fresh session — instructions carries V1, no update block.
    await generate("chat-1", { text: "turn 1" }, { runId: 1 });
    if (seen[0].text.includes("[Core memory updated")) throw new Error("Turn 1 fresh session should not inject update block");

    // Turn 2: resumed, unchanged — no update block.
    await generate("chat-1", { text: "turn 2" }, { runId: 2 });
    if (seen[1].text.includes("[Core memory updated")) throw new Error("Turn 2 unchanged session should not inject update block");

    // Mutate MEMORY.md -> Turn 3 injects update block once.
    await updateCoreMemory("# Core Memory V2");
    await generate("chat-1", { text: "turn 3" }, { runId: 3 });
    if (!seen[2].text.includes("[Core memory updated") || !seen[2].text.includes("# Core Memory V2"))
      throw new Error("Turn 3 should inject updated core memory block");

    // Turn 4: resumed, unchanged after V2 — no update block.
    await generate("chat-1", { text: "turn 4" }, { runId: 4 });
    if (seen[3].text.includes("[Core memory updated")) throw new Error("Turn 4 should not re-inject V2");

    // Mutate to V3 + simulate session unusable fallback -> fallback fresh session must NOT duplicate update block.
    await updateCoreMemory("# Core Memory V3");
    failNextResume = true;
    await generate("chat-1", { text: "turn 5" }, { runId: 5 });
    // seen[4] was the failed resumed attempt (had update block); seen[5] is the fresh fallback.
    if (!seen[4].text.includes("[Core memory updated")) throw new Error("Failed resumed attempt should have included update block");
    if (seen[5].sessionId !== undefined) throw new Error("Fallback should have started a fresh session");
    if (!seen[5].instructions.includes("# Core Memory V3")) throw new Error("Fallback instructions missing V3");
    if (seen[5].text.includes("[Core memory updated")) throw new Error("Fallback fresh session duplicated update block");

    // Turn 6 after fallback: hash saved for V3 -> no update block.
    await generate("chat-1", { text: "turn 6" }, { runId: 6 });
    if (seen[6].text.includes("[Core memory updated")) throw new Error("Turn 6 after fallback should not re-inject V3");

    // Refresh conversation context -> next turn on key must not re-inject update block.
    await refreshConversationContext("chat-1");
    const beforePostRefresh = seen.length;
    await generate("chat-1", { text: "turn 7" }, { runId: 7 });
    if (seen[beforePostRefresh].text.includes("[Core memory updated"))
      throw new Error("Turn immediately after context refresh should not re-inject core memory");
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
});
