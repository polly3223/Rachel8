import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { env } from "../config/env.ts";
import { toolDefinitions } from "../lib/capabilities.ts";
import { getReasoningEffort, type ReasoningEffort } from "../lib/reasoning-effort.ts";
import { resolveCliPath } from "./cli-path.ts";
import { connectStdio, type RpcClient } from "./rpc.ts";
import type { Input, TurnOptions } from "./turn.ts";

export class AntigravitySessionUnavailable extends Error {}

const FIXED_EFFORT_MODEL_RE = /(?:-(?:low|medium|high|xhigh)|orchestrator)/;
const SESSION_UNAVAILABLE_RE = /session not found|conversation not found|trajectory not found/i;

export function resolveAntigravityModel(
  effort: ReasoningEffort,
  configured = Bun.env["ANTIGRAVITY_MODEL"]?.trim(),
): string {
  if (!configured) return `gemini-4-neon-${effort}`;
  if (FIXED_EFFORT_MODEL_RE.test(configured)) return configured;
  return `${configured}-${effort}`;
}

function startToolBridge(tool: NonNullable<TurnOptions["tool"]>) {
  const dir = mkdtempSync(join(tmpdir(), "rachel-acp-"));
  const socket = join(dir, "tools.sock");
  try {
    const server = Bun.serve({
      unix: socket,
      async fetch(req) {
        if (req.method === "GET")
          return Response.json(toolDefinitions.map(({ type, ...definition }) => definition));
        try {
          const call = z
            .object({ name: z.string(), arguments: z.unknown() })
            .parse(await req.json());
          return Response.json(await tool(call.name, call.arguments));
        } catch (error) {
          return new Response(String(error), { status: 400 });
        }
      },
    });
    return {
      config: {
        name: "rachel",
        command: process.execPath,
        args: [join(process.cwd(), "scripts/antigravity-tools.ts"), socket],
        env: [],
      },
      async close() {
        await server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function promptBlocks(input: Input) {
  return [
    { type: "text", text: input.text },
    ...(await Promise.all(
      (input.images ?? []).map(async (path) => {
        const file = Bun.file(path);
        return {
          type: "image",
          mimeType: file.type.split(";")[0]?.trim() || "image/jpeg",
          data: (await file.bytes()).toBase64(),
        };
      }),
    )),
  ];
}

type PromptResult = {
  stopReason: string;
  usage?: { totalTokens?: number };
};

const updateSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
    content: z.unknown().optional(),
    kind: z.string().optional(),
  }),
});
const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.string() }),
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});

async function openAntigravitySession(
  client: RpcClient,
  options: TurnOptions,
  bridge: ReturnType<typeof startToolBridge> | undefined,
): Promise<string> {
  const info = await client.call<{
    agentCapabilities?: { _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } } };
  }>("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "rachel8", version: "1" },
  });
  if (info.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true)
    throw new Error(
      "This Antigravity CLI cannot apply Rachel’s instructions. Update agy and try again.",
    );
  const externalMcpServers = (options.mcpServers ?? []).map((server) => ({
    name: server.name,
    command: server.command,
    args: server.args,
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
  const base = {
    cwd: process.cwd(),
    mcpServers: [...(bridge ? [bridge.config] : []), ...externalMcpServers],
  };
  let sessionId: string;
  if (options.sessionId) {
    // Omit systemPrompt on resume: ACP keeps the session/new append and preserves prompt caching.
    try {
      await client.call("session/resume", {
        ...base,
        sessionId: options.sessionId,
        _meta: { antigravity: { eagerMcpServers: ["rachel"] } },
      });
    } catch (error) {
      if (SESSION_UNAVAILABLE_RE.test(String(error)))
        throw new AntigravitySessionUnavailable("Antigravity session not found", {
          cause: error,
        });
      throw error;
    }
    sessionId = options.sessionId;
  } else {
    sessionId = z.object({ sessionId: z.string().min(1) }).parse(
      await client.call("session/new", {
        ...base,
        _meta: {
          antigravity: {
            systemPrompt: { append: options.instructions },
            eagerMcpServers: ["rachel"],
          },
        },
      }),
    ).sessionId;
  }
  const effort = await getReasoningEffort(env.SHARED_FOLDER_PATH, env.ANTIGRAVITY_REASONING_EFFORT);
  await client.call("session/set_model", {
    sessionId,
    modelId: resolveAntigravityModel(effort),
  });
  return sessionId;
}

function attachAntigravityHandlers(
  client: RpcClient,
  options: TurnOptions,
  state: {
    getSessionId: () => string | undefined;
    appendText: (chunk: string) => void;
    flushProgress: () => void;
  },
): void {
  let permissionPending = false;
  client.onEvent = (method, params) => {
    if (method !== "session/update") return;
    const event = updateSchema.parse(params);
    if (event.sessionId !== state.getSessionId()) return;
    const u = event.update;
    if (u.sessionUpdate === "agent_message_chunk") {
      const chunk = z.object({ type: z.literal("text"), text: z.string() }).safeParse(u.content);
      if (chunk.success) state.appendText(chunk.data.text);
    }
    if (u.sessionUpdate === "tool_call") {
      options.onActivity?.(`Using tool (${u.kind ?? "other"})`);
      state.flushProgress();
    }
  };
  client.onRequest = async (method, params) => {
    if (method !== "session/request_permission") throw new Error("Unsupported ACP request");
    const q = permissionSchema.parse(params);
    const once = q.options.find((o) => o.kind === "allow_once");
    if (q.sessionId !== state.getSessionId() || !options.ask || !once || permissionPending)
      return { outcome: { outcome: "cancelled" } };
    permissionPending = true;
    try {
      const choice = await options.ask(`Antigravity requests permission: ${q.toolCall.title}`, [
        "Allow once",
        "Deny",
      ]);
      if (choice === "Allow once")
        return { outcome: { outcome: "selected", optionId: once.optionId } };
    } finally {
      permissionPending = false;
    }
    return { outcome: { outcome: "cancelled" } };
  };
}

export async function runAntigravity(options: TurnOptions, connection?: RpcClient) {
  options.signal.throwIfAborted();
  const client =
    connection ??
    connectStdio("Antigravity", await resolveCliPath(env.ANTIGRAVITY_CLI_PATH), [
      "acp",
      "--disable-telemetry",
      "--add-dir",
      env.SHARED_FOLDER_PATH,
      ...(Bun.env["ANTIGRAVITY_AUTO_APPROVE_TOOLS"] === "true"
        ? ["--dangerously-skip-permissions"]
        : []),
    ]);
  let sessionId: string | undefined;
  let text = "";
  let acceptingSteer = false;
  let progress = Promise.resolve();
  let bridge: ReturnType<typeof startToolBridge> | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;

  const flushProgress = () => {
    const message = text.trim();
    text = "";
    const onProgress = options.onProgress;
    if (!(message && onProgress)) return;
    progress = progress.then(() => onProgress(message));
    progress.catch(() => undefined);
  };
  const abort = () => {
    acceptingSteer = false;
    if (!sessionId) {
      client.close(new DOMException("Stopped", "AbortError"));
      return;
    }
    try {
      client.send({ method: "session/cancel", params: { sessionId } });
    } catch {
      client.close(new DOMException("Stopped", "AbortError"));
      return;
    }
    cancelTimer = setTimeout(() => client.close(new DOMException("Stopped", "AbortError")), 1500);
    cancelTimer.unref?.();
  };

  options.signal.addEventListener("abort", abort, { once: true });
  attachAntigravityHandlers(client, options, {
    getSessionId: () => sessionId,
    appendText: (chunk) => {
      text += chunk;
    },
    flushProgress,
  });

  try {
    if (options.tool) bridge = startToolBridge(options.tool);
    sessionId = await openAntigravitySession(client, options, bridge);
    options.onSession(sessionId);
    const prompt = await promptBlocks(options.input);
    options.signal.throwIfAborted();
    const sendPrompt = (blocks: Awaited<ReturnType<typeof promptBlocks>>) =>
      client.call<PromptResult>("session/prompt", { sessionId, prompt: blocks }, 0);
    let activePrompt = sendPrompt(prompt);
    acceptingSteer = true;
    options.onControl?.(async (steerInput) => {
      if (!acceptingSteer || options.signal.aborted) throw new Error("No active turn");
      const blocks = await promptBlocks(steerInput);
      if (!acceptingSteer || options.signal.aborted) throw new Error("No active turn");
      // Flush pre-steer commentary before sending `next` so chunks from `next` are never cleared.
      flushProgress();
      const previous = activePrompt;
      const next = sendPrompt(blocks);
      next.catch(() => undefined);
      activePrompt = next;
      // ACP hands off the turn by resolving `previous` immediately when `next` is accepted.
      await Promise.race([previous, next]);
    });
    let current = activePrompt;
    let result = await current;
    while (activePrompt !== current) {
      current = activePrompt;
      result = await current;
    }
    acceptingSteer = false;
    if (result.usage) options.onActivity?.("Finishing", { last: result.usage });
    await progress;
    if (options.signal.aborted) throw new DOMException("Stopped", "AbortError");
    if (result.stopReason !== "end_turn")
      throw new Error(`Antigravity stopped: ${result.stopReason}`);
    if (!text.trim()) throw new Error("Antigravity returned no answer");
    return { text: text.trim() };
  } finally {
    acceptingSteer = false;
    clearTimeout(cancelTimer);
    options.signal.removeEventListener("abort", abort);
    client.close();
    await bridge?.close();
  }
}
