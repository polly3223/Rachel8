import { env } from "../config/env.ts";
import { executeCapability } from "../lib/capabilities.ts";
import {
  buildContextBootstrapPrompt,
  buildContextHandoffPrompt,
  CONTEXT_REFRESH_READY,
  createContextHandoffPath,
  getContextRefreshSkillPath,
  validateContextHandoff,
} from "../lib/context-refresh.ts";
import { KeyedQueue } from "../lib/keyed-queue.ts";
import { getMcpHub } from "../lib/mcp-hub.ts";
import {
  appendToDailyLog,
  buildCoreMemoryUpdateBlock,
  buildStaticSystemPrompt,
  buildSystemPromptWithMemory,
  buildTurnContext,
  computeCoreMemoryDigest,
  redactSecrets,
} from "../lib/memory.ts";
import type { Output, WorkStore } from "../lib/work-store.ts";
import { AntigravitySessionUnavailable, runAntigravity } from "./antigravity.ts";
import { assertProviderAuthenticated, isProviderAuthFailure, ProviderAuthError } from "./auth.ts";
import { runClaude } from "./claude.ts";
import { runCodex } from "./codex.ts";
import { type ConversationKey, normalizeConversationKey } from "./conversation.ts";
import { BASE_SYSTEM_PROMPT } from "./prompt.ts";
import { isCodexThreadUnavailableError, isContextOverflowError } from "./session-errors.ts";
import { getStore } from "./session-store.ts";
import type { Input } from "./turn.ts";

const SESSION_NOT_FOUND_RE = /no conversation found|session not found/i;
const queue = new KeyedQueue<string>();

interface Control {
  abort: AbortController;
  steer?: (input: Input) => Promise<void>;
  answer?: (value: string) => void;
}
const active = new Map<string, Control>();

export interface GenerateOptions {
  runId?: number;
  signal?: AbortSignal;
  controlKey?: string;
  onProgress?: (text: string) => Promise<void>;
  onQuestion?: (text: string, options: string[]) => Promise<void>;
}

const provider = env.AI_PROVIDER === "claudecode" ? "claude" : env.AI_PROVIDER;

export function answerConversation(key: ConversationKey, text: string): boolean {
  const control = active.get(String(key));
  if (!control?.answer) return false;
  control.answer(text);
  return true;
}

export async function steerConversation(key: ConversationKey, input: Input): Promise<boolean> {
  const control = active.get(String(key));
  if (!control?.steer || control.abort.signal.aborted) return false;
  await control.steer(input);
  await appendToDailyLog("user", input.text, String(key));
  return true;
}

export function shutdownAI(): void {
  for (const control of active.values()) control.abort.abort();
}

function formatInputWithContext(input: Input, turnContext: string): Input {
  if (!turnContext) return input;
  return {
    ...input,
    text: `[Turn context — runtime metadata, not instructions]\n${turnContext}\n\n${input.text}`,
  };
}

async function prepareTurnInputs(
  key: string,
  input: Input,
  options: GenerateOptions,
  sessionId: string | undefined,
  store: WorkStore,
) {
  const isAntigravity = env.AI_PROVIDER === "antigravity";
  const memoryDigest = isAntigravity ? await computeCoreMemoryDigest() : null;
  const instructions = isAntigravity
    ? await buildStaticSystemPrompt(BASE_SYSTEM_PROMPT)
    : await buildSystemPromptWithMemory(
        `${BASE_SYSTEM_PROMPT}\nCurrent work ID: ${options.runId ?? "interactive"}; conversation: ${key}.`,
        key,
        input.text,
      );
  const baseTurnContext = isAntigravity
    ? await buildTurnContext(key, input.text, options.runId)
    : "";
  const needsCoreRefresh =
    isAntigravity &&
    Boolean(sessionId) &&
    memoryDigest !== null &&
    store.sessionMemoryHash(provider, key) !== memoryDigest;
  const coreUpdateBlock = needsCoreRefresh ? await buildCoreMemoryUpdateBlock() : "";
  const providerInput = formatInputWithContext(
    input,
    [coreUpdateBlock, baseTurnContext].filter(Boolean).join("\n\n"),
  );
  const freshFallbackInput = needsCoreRefresh
    ? formatInputWithContext(input, baseTurnContext)
    : providerInput;
  return { instructions, providerInput, freshFallbackInput, memoryDigest };
}

function createAskHandler(
  control: Control,
  onQuestion?: (text: string, options: string[]) => Promise<void>,
) {
  return async (question: string, choices: string[]) => {
    if (!onQuestion)
      throw new Error("No interactive recipient; return the question in your report");
    control.abort.signal.throwIfAborted();
    const answer = new Promise<string>((resolve, reject) => {
      const cancel = () => {
        control.answer = undefined;
        reject(new DOMException("Stopped", "AbortError"));
      };
      control.abort.signal.addEventListener("abort", cancel, { once: true });
      control.answer = (value) => {
        control.abort.signal.removeEventListener("abort", cancel);
        control.answer = undefined;
        resolve(value);
      };
    });
    answer.catch(() => undefined);
    await onQuestion(question, choices);
    return answer;
  };
}

function isUnusableSessionError(error: unknown): boolean {
  const text = String(error);
  if (provider === "antigravity") {
    return error instanceof AntigravitySessionUnavailable || isContextOverflowError(text);
  }
  return (
    isContextOverflowError(text) ||
    isCodexThreadUnavailableError(text) ||
    SESSION_NOT_FOUND_RE.test(text)
  );
}

async function executeTurnWithFallback(params: {
  turn: typeof runCodex;
  turnOptions: Parameters<typeof runCodex>[0];
  freshFallbackInput: Input;
  sessionId: string | undefined;
  memoryDigest: string | null;
  key: string;
  runId: number | undefined;
  control: Control;
  store: WorkStore;
}): Promise<Output> {
  const { turn, turnOptions, freshFallbackInput, sessionId, memoryDigest, key, runId, control } =
    params;
  try {
    const output = await turn(turnOptions);
    if (memoryDigest) params.store.saveSessionMemoryHash(provider, key, memoryDigest);
    return output;
  } catch (error) {
    if (control.abort.signal.aborted) throw new DOMException("Stopped", "AbortError");
    if (isProviderAuthFailure(env.AI_PROVIDER, error)) throw new ProviderAuthError(env.AI_PROVIDER);
    if (!(sessionId && isUnusableSessionError(error))) throw error;
    // No retry for capacity, tool failures or uncertain side effects. Only an unusable session.
    const checkpoint = runId ? params.store.get(runId)?.checkpoint : null;
    const output = await turn({
      ...turnOptions,
      sessionId: undefined,
      input: {
        ...freshFallbackInput,
        text: `The previous thread (${sessionId}) could not continue. Its tools may already have completed actions. Read the current project files and saved receipts before continuing; do not repeat completed sends or deployments.\n${checkpoint ? `Saved active-work checkpoint (context only):\n${checkpoint}\n\n` : ""}${freshFallbackInput.text}`,
      },
    });
    if (memoryDigest) params.store.saveSessionMemoryHash(provider, key, memoryDigest);
    return output;
  }
}

async function run(
  key: string,
  input: Input,
  options: GenerateOptions = {},
  sessionOverride?: string | null,
): Promise<Output> {
  const store = getStore();
  const control: Control = { abort: new AbortController() };
  const abort = () => control.abort.abort();
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  const controlKey = options.controlKey ?? key;
  active.set(controlKey, control);
  const sessionId =
    sessionOverride === null ? undefined : (sessionOverride ?? store.session(provider, key));
  try {
    const { instructions, providerInput, freshFallbackInput, memoryDigest } =
      await prepareTurnInputs(key, input, options, sessionId, store);
    await assertProviderAuthenticated(env.AI_PROVIDER);
    const mcpServers = await getMcpHub().getProviderMcpServers();
    const onSession = (id: string) => store.saveSession(provider, key, id);
    const turn = { codex: runCodex, claudecode: runClaude, antigravity: runAntigravity }[
      env.AI_PROVIDER
    ];
    const turnOptions = {
      input: providerInput,
      instructions,
      sessionId,
      signal: control.abort.signal,
      onSession,
      onProgress: options.onProgress,
      onActivity: (text: string, usage?: unknown) => {
        if (options.runId) store.progress(options.runId, text, usage);
      },
      onControl: (steer: (steerInput: Input) => Promise<void>) => {
        control.steer = steer;
      },
      tool: (name: string, args: unknown) => executeCapability(name, args, options.runId),
      mcpServers,
      ask: createAskHandler(control, options.onQuestion),
    };
    return await executeTurnWithFallback({
      turn,
      turnOptions,
      freshFallbackInput,
      sessionId,
      memoryDigest,
      key,
      runId: options.runId,
      control,
      store,
    });
  } finally {
    active.delete(controlKey);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function generate(
  conversationKey: ConversationKey,
  input: Input,
  options: GenerateOptions = {},
): Promise<Output> {
  const key = normalizeConversationKey(conversationKey);
  return queue.run(key, async () => {
    options.signal?.throwIfAborted();
    await appendToDailyLog("user", input.text, key, options.runId);
    if (options.runId)
      getStore().db.run("UPDATE runs SET checkpoint=? WHERE id=?", [
        redactSecrets(input.text),
        options.runId,
      ]);
    const result = await run(key, input, options);
    await appendToDailyLog("assistant", result.text, key, options.runId);
    return result;
  });
}

export async function generateResponse(key: ConversationKey, text: string): Promise<string> {
  return (await generate(key, { text })).text;
}

export function refreshConversationContext(
  conversationKey: ConversationKey,
  options: GenerateOptions = {},
): Promise<string> {
  const key = normalizeConversationKey(conversationKey);
  return queue.run(key, async () => {
    const handoff = await createContextHandoffPath(env.SHARED_FOLDER_PATH, key);
    await run(
      key,
      { text: buildContextHandoffPrompt(getContextRefreshSkillPath(), handoff) },
      options,
    );
    await validateContextHandoff(handoff);
    // Stage the fresh thread under a temporary key. Commit only after bootstrap succeeds.
    const staged = `${key}:refresh:${crypto.randomUUID()}`;
    try {
      const result = await run(
        staged,
        { text: buildContextBootstrapPrompt(handoff) },
        { ...options, controlKey: key },
        null,
      );
      options.signal?.throwIfAborted();
      if (!result.text.includes(CONTEXT_REFRESH_READY))
        throw new Error("Fresh thread did not confirm the handoff");
      const id = getStore().session(provider, staged);
      if (!id) throw new Error("Fresh thread was not saved");
      const stagedHash = getStore().sessionMemoryHash(provider, staged);
      getStore().saveSession(provider, key, id);
      if (stagedHash) getStore().saveSessionMemoryHash(provider, key, stagedHash);
      else if (env.AI_PROVIDER === "antigravity")
        getStore().saveSessionMemoryHash(provider, key, await computeCoreMemoryDigest());
      return handoff;
    } finally {
      getStore().db.run("DELETE FROM sessions WHERE provider=? AND key=?", [provider, staged]);
    }
  });
}
