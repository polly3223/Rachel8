import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callFlusoTool, resetFlusoRuntimeCaches } from "./mcp-fluso.ts";
import { saveFlusoCredentials } from "./mcp-store.ts";

interface MockState {
  projects: { id: string; name: string }[];
  createdThreads: Record<string, unknown>[];
  deletedThreads: string[];
  threadsMeta: Record<string, Record<string, unknown>>;
  runStatuses: Record<string, string[]>;
  staleThreads: {
    thread_id: string;
    updated_at: string;
    metadata: Record<string, unknown>;
    latestRunStatus: string;
  }[];
}

function parseToolResult(res: { content: { type: "text"; text: string }[] }) {
  return JSON.parse(res.content[0]?.text ?? "{}") as Record<string, unknown>;
}

function nextRunStatus(state: MockState, rid: string): string {
  const seq = state.runStatuses[rid] ?? ["completed"];
  return seq.length > 1 ? (seq.shift() ?? "completed") : (seq[0] ?? "completed");
}

function handleThreadResourceRoute(
  state: MockState,
  pathname: string,
  method: string,
): Response | null {
  if (method === "POST") {
    const inputsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/inputs$/);
    if (!inputsMatch) return null;
    const tid = decodeURIComponent(inputsMatch[1] ?? "");
    return Response.json({ thread_id: tid, run_id: `${tid}_run2` }, { status: 202 });
  }
  if (method !== "GET") return null;
  const runMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/runs\/([^/]+)$/);
  if (runMatch) {
    const tid = decodeURIComponent(runMatch[1] ?? "");
    const rid = decodeURIComponent(runMatch[2] ?? "");
    return Response.json({ id: rid, thread_id: tid, status: nextRunStatus(state, rid) });
  }
  const runsListMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/runs$/);
  if (runsListMatch) {
    const tid = decodeURIComponent(runsListMatch[1] ?? "");
    const stale = state.staleThreads.find((t) => t.thread_id === tid);
    return Response.json({ data: stale ? [{ status: stale.latestRunStatus }] : [] });
  }
  if (/^\/v1\/threads\/[^/]+\/items$/.test(pathname)) {
    return Response.json({
      data: [{ type: "message", role: "assistant", text: "ok-answer" }],
      next_cursor: null,
    });
  }
  return null;
}

function handleThreadMetaOrApprove(
  state: MockState,
  pathname: string,
  method: string,
): Response | null {
  const threadMatch = pathname.match(/^\/v1\/threads\/([^/]+)$/);
  if (threadMatch && method === "GET") {
    const tid = decodeURIComponent(threadMatch[1] ?? "");
    return Response.json({ thread_id: tid, metadata: state.threadsMeta[tid] ?? {} });
  }
  if (threadMatch && method === "DELETE") {
    const tid = decodeURIComponent(threadMatch[1] ?? "");
    state.deletedThreads.push(tid);
    return Response.json({ deleted: true });
  }
  if (
    /^\/v1\/mcp-oauth\/permissions\/approvals\/[^/]+\/decision$/.test(pathname) &&
    method === "POST"
  ) {
    return Response.json({ status: "allowed" });
  }
  return null;
}

function makeMockFlusoServer(state: MockState) {
  let threadCounter = 0;
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/v1/projects" && req.method === "GET") {
        return Response.json({ data: state.projects });
      }
      if (pathname === "/v1/projects" && req.method === "POST") {
        const body = (await req.json()) as { name: string };
        const proj = { id: "proj-rachel-mcp", name: body.name };
        state.projects.push(proj);
        return Response.json(proj, { status: 201 });
      }
      if (pathname === "/v1/threads" && req.method === "GET") {
        return Response.json({ data: state.staleThreads });
      }
      if (pathname === "/v1/threads" && req.method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        threadCounter += 1;
        const tid = `thread_${threadCounter}`;
        state.createdThreads.push(body);
        state.threadsMeta[tid] = (body["metadata"] as Record<string, unknown>) ?? {};
        return Response.json({ thread_id: tid, run_id: `run_${threadCounter}` }, { status: 202 });
      }
      return (
        handleThreadResourceRoute(state, pathname, req.method) ??
        handleThreadMetaOrApprove(state, pathname, req.method) ??
        new Response("Not found", { status: 404 })
      );
    },
  });
}

describe("mcp-fluso isolated project and guaranteed thread cleanup", () => {
  test("routes threads to Rachel MCP project, sweeps stale orphans, and cleans up across status/approve/failed/2-step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel8-fluso-test-"));
    resetFlusoRuntimeCaches();
    const state: MockState = {
      projects: [{ id: "Home", name: "Home" }],
      createdThreads: [],
      deletedThreads: [],
      threadsMeta: {
        thread_external_ephemeral: { rachel_managed: true, rachel_ephemeral: true },
        thread_manual_user: {},
      },
      runStatuses: {
        run_1: ["failed"],
        run_2: ["completed"],
        thread_2_run2: ["completed"],
        run_status_done: ["completed"],
        run_approve_done: ["completed"],
      },
      staleThreads: [
        {
          thread_id: "thread_stale_done",
          updated_at: "2026-12-20T00:00:00.000Z",
          metadata: { rachel_ephemeral: true },
          latestRunStatus: "completed",
        },
        {
          thread_id: "thread_stale_running",
          updated_at: "2026-12-20T00:00:00.000Z",
          metadata: { rachel_ephemeral: true },
          latestRunStatus: "running",
        },
      ],
    };

    const server = makeMockFlusoServer(state);
    try {
      const baseUrl = `${server.url.origin}/v1`;
      await saveFlusoCredentials(dir, { token: "tok", baseUrl });
      const spec = { type: "fluso" as const, baseUrl, enabled: true };

      // 1. Failed ephemeral run creates Rachel MCP project, deletes thread_1, and sweeps idle stale orphan
      const r1 = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_run", { prompt: "check gmail", timeout_seconds: 5 }),
      );
      expect(r1["status"]).toBe("failed");
      expect(r1["thread_deleted"]).toBe(true);
      expect(state.createdThreads[0]?.["project_id"]).toBe("proj-rachel-mcp");
      expect(state.createdThreads[0]?.["metadata"]).toEqual({
        rachel_managed: true,
        rachel_ephemeral: true,
      });

      // Wait briefly for fire-and-forget sweep to finish
      await Bun.sleep(50);
      expect(state.deletedThreads).toContain("thread_1");
      expect(state.deletedThreads).toContain("thread_stale_done");
      expect(state.deletedThreads).not.toContain("thread_stale_running");

      // 2. Two-step keep_thread=true -> follow-up keep_thread=false deletes on step 2
      const r2a = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_run", {
          prompt: "step 1",
          keep_thread: true,
          timeout_seconds: 5,
        }),
      );
      expect(r2a["thread_deleted"]).toBe(false);
      expect(state.deletedThreads).not.toContain("thread_2");

      const r2b = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_run", {
          prompt: "step 2",
          thread_id: "thread_2",
          keep_thread: false,
          timeout_seconds: 5,
        }),
      );
      expect(r2b["thread_deleted"]).toBe(true);
      expect(state.deletedThreads).toContain("thread_2");

      // 3. fluso_status deletes cross-process ephemeral thread via metadata check, but never deletes manual threads
      const rStatus = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_status", {
          thread_id: "thread_external_ephemeral",
          run_id: "run_status_done",
          wait_seconds: 5,
        }),
      );
      expect(rStatus["thread_deleted"]).toBe(true);
      expect(state.deletedThreads).toContain("thread_external_ephemeral");

      const rManual = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_status", {
          thread_id: "thread_manual_user",
          run_id: "run_status_done",
          wait_seconds: 5,
        }),
      );
      expect(rManual["thread_deleted"]).toBe(false);
      expect(state.deletedThreads).not.toContain("thread_manual_user");

      // 4. fluso_approve deletes ephemeral thread on completion
      state.threadsMeta["thread_appr_ephemeral"] = { rachel_ephemeral: true };
      const rApprove = parseToolResult(
        await callFlusoTool(dir, spec, "fluso_approve", {
          approval_id: "appr-1",
          decision: "allow",
          thread_id: "thread_appr_ephemeral",
          run_id: "run_approve_done",
          wait_seconds: 5,
        }),
      );
      const runSummary = rApprove["run"] as Record<string, unknown>;
      expect(runSummary["thread_deleted"]).toBe(true);
      expect(state.deletedThreads).toContain("thread_appr_ephemeral");
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
      resetFlusoRuntimeCaches();
    }
  });
});
