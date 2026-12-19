import { z } from "zod";

import { env } from "../config/env.ts";
import { persistArtifact, toolDefinitions } from "../lib/capabilities.ts";
import { getReasoningEffort } from "../lib/reasoning-effort.ts";
import type { Output } from "../lib/work-store.ts";
import { resolveCliPath } from "./cli-path.ts";
import { connectCodex, type RpcClient } from "./rpc.ts";
import type { Input, TurnOptions } from "./turn.ts";

const CODEX_ACTIVITIES: Record<string, string> = {
  commandExecution: "Running a command",
  fileChange: "Editing files",
  webSearch: "Searching the web",
  mcpToolCall: "Using a connector",
  imageGeneration: "Generating an image",
  contextCompaction: "Saving conversation context",
};

const eventSchema = z.object({
  threadId: z.string().optional(),
  turnId: z.string().optional(),
  tokenUsage: z.unknown().optional(),
  turn: z
    .object({
      id: z.string(),
      status: z.string(),
      error: z.object({ message: z.string() }).nullish(),
    })
    .optional(),
  item: z
    .object({
      id: z.string(),
      type: z.string(),
      text: z.string().optional(),
      phase: z.string().nullish(),
      savedPath: z.string().nullish(),
      result: z.unknown().optional(),
      status: z.string().optional(),
      questions: z
        .array(z.object({ title: z.string(), options: z.array(z.string()).nullish() }))
        .nullish(),
    })
    .optional(),
});

type CodexEvent = z.infer<typeof eventSchema>;

function inputItems(input: Input) {
  return [
    { type: "text", text: input.text },
    ...(input.images ?? []).map((path) => ({ type: "localImage", path })),
  ];
}

function buildCodexMcpServers(mcpServers: TurnOptions["mcpServers"]) {
  if (!mcpServers?.length) return;
  return Object.fromEntries(
    mcpServers.map((s) => [
      s.name,
      {
        command: s.command,
        args: s.args,
        ...(Object.keys(s.env).length ? { env: s.env } : {}),
      },
    ]),
  );
}

function formatCompletedMessage(item: NonNullable<CodexEvent["item"]>): string {
  if (!item.questions?.length) return item.text ?? "";
  return item.questions
    .map((q) => `${q.title}\n${(q.options ?? []).map((o) => `- ${o}`).join("\n")}`)
    .join("\n\n");
}

function handleCodexCompletedItem(
  item: NonNullable<CodexEvent["item"]>,
  options: TurnOptions,
  state: {
    setFinal: (text: string) => void;
    enqueueSideEffect: (task: () => Promise<void>) => void;
    artifacts: string[];
  },
): void {
  if (item.type === "agentMessage" && item.text) {
    if (item.phase === "commentary" || item.questions?.length) {
      const text = formatCompletedMessage(item);
      state.enqueueSideEffect(async () => {
        await options.onProgress?.(text);
      });
    } else {
      state.setFinal(item.text);
    }
  }
  if (item.type === "imageGeneration" && item.status === "completed") {
    state.enqueueSideEffect(async () => {
      const path = await persistArtifact(
        item.savedPath ?? undefined,
        typeof item.result === "string" ? item.result : undefined,
      );
      if (path) state.artifacts.push(path);
    });
  }
}

async function handleCodexRequest(
  method: string,
  raw: unknown,
  threadId: string,
  options: TurnOptions,
): Promise<unknown> {
  if (method === "item/tool/call") {
    const request = z
      .object({ tool: z.string(), arguments: z.unknown(), threadId: z.string() })
      .parse(raw);
    if (request.threadId !== threadId || !options.tool)
      throw new Error("Tool unavailable for this conversation");
    try {
      return {
        success: true,
        contentItems: [
          {
            type: "inputText",
            text: JSON.stringify(await options.tool(request.tool, request.arguments)),
          },
        ],
      };
    } catch (error) {
      return { success: false, contentItems: [{ type: "inputText", text: String(error) }] };
    }
  }
  if (method === "item/tool/requestUserInput" || method === "tool/requestUserInput") {
    const request = z
      .object({
        threadId: z.string(),
        questions: z.array(
          z.object({
            id: z.string(),
            question: z.string(),
            options: z.array(z.object({ label: z.string() })).nullish(),
          }),
        ),
      })
      .parse(raw);
    if (request.threadId !== threadId || !options.ask)
      throw new Error("Interactive input is unavailable here");
    const answers: Record<string, { answers: string[] }> = {};
    for (const question of request.questions)
      answers[question.id] = {
        answers: [
          await options.ask(question.question, question.options?.map((o) => o.label) ?? []),
        ],
      };
    return { answers };
  }
  throw new Error(`Unsupported interactive request: ${method}`);
}

function handleCodexTurnCompletion(
  turn: NonNullable<CodexEvent["turn"]>,
  complete: () => void,
  fail: (error: Error) => void,
): void {
  if (turn.status === "completed") {
    complete();
    return;
  }
  fail(
    turn.status === "interrupted"
      ? new DOMException("Stopped", "AbortError")
      : new Error(turn.error?.message ?? "Codex turn failed"),
  );
}

function handleCodexEvent(
  method: string,
  event: CodexEvent,
  options: TurnOptions,
  state: {
    setTurnId: (id: string) => void;
    setFinal: (text: string) => void;
    enqueueSideEffect: (task: () => Promise<void>) => void;
    artifacts: string[];
    complete: () => void;
    fail: (error: Error) => void;
  },
): void {
  if (method === "turn/started" && event.turn) state.setTurnId(event.turn.id);
  if (method === "thread/tokenUsage/updated") options.onActivity?.("Working", event.tokenUsage);
  if (method === "turn/completed" && event.turn) {
    handleCodexTurnCompletion(event.turn, state.complete, state.fail);
  }
  if (!event.item) return;
  if (method === "item/started") {
    const activity = CODEX_ACTIVITIES[event.item.type];
    if (activity) options.onActivity?.(activity);
    return;
  }
  if (method === "item/completed") handleCodexCompletedItem(event.item, options, state);
}

export async function runCodex(options: TurnOptions, connection?: RpcClient): Promise<Output> {
  options.signal.throwIfAborted();
  const client = connection ?? (await connectCodex(await resolveCliPath("codex"), options.signal));
  let threadId = "";
  let turnId = "";
  let final = "";
  const artifacts: string[] = [];
  let sideEffects = Promise.resolve();
  const {
    promise: done,
    resolve: complete,
    reject: fail,
  }: PromiseWithResolvers<void> = Promise.withResolvers();
  done.catch(() => undefined);

  const enqueueSideEffect = (task: () => Promise<void>) => {
    sideEffects = sideEffects.then(task);
    sideEffects.catch(fail);
  };
  const abort = () => {
    if (threadId && turnId) {
      client
        .call("turn/interrupt", { threadId, turnId }, 5000)
        .catch(() => undefined)
        .finally(() => client.close());
    } else {
      client.close();
    }
    fail(new DOMException("Stopped", "AbortError"));
  };
  options.signal.addEventListener("abort", abort, { once: true });

  client.onEvent = (method, raw) => {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.threadId && parsed.data.threadId !== threadId) return;
    handleCodexEvent(method, parsed.data, options, {
      setTurnId: (id) => {
        turnId = id;
      },
      setFinal: (text) => {
        final = text;
      },
      enqueueSideEffect,
      artifacts,
      complete,
      fail,
    });
  };
  client.onRequest = (method, raw) => handleCodexRequest(method, raw, threadId, options);

  try {
    const externalMcp = buildCodexMcpServers(options.mcpServers);
    const common = {
      cwd: process.cwd(),
      model: env.CODEX_MODEL ?? "gpt-6.2-astra",
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      developerInstructions: options.instructions,
      config: {
        web_search: "live",
        ...(externalMcp ? { mcp_servers: externalMcp } : {}),
      },
    };
    const response = await client.call<{ thread: { id: string } }>(
      options.sessionId ? "thread/resume" : "thread/start",
      {
        ...common,
        ...(options.sessionId
          ? { threadId: options.sessionId, excludeTurns: true }
          : { dynamicTools: toolDefinitions }),
      },
    );
    threadId = response.thread.id;
    options.onSession(threadId);
    options.signal.throwIfAborted();
    const turn = await client.call<{ turn: { id: string } }>("turn/start", {
      threadId,
      input: inputItems(options.input),
      effort: await getReasoningEffort(env.SHARED_FOLDER_PATH, Bun.env["CODEX_REASONING_EFFORT"]),
    });
    turnId = turn.turn.id;
    options.onControl?.(async (input) => {
      await client.call("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: inputItems(input),
      });
    });
    await Promise.race([done, client.closed]);
    await sideEffects;
    return { text: final.trim(), artifacts };
  } finally {
    options.signal.removeEventListener("abort", abort);
    client.close();
  }
}
