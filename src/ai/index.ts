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
  buildTurnContext,
  computeCoreMemoryDigest,
  redactSecrets,
} from "../lib/memory.ts";
import type { Output, WorkStore } from "../lib/work-store.ts";
import { AntigravitySessionUnavailable, runAntigravity } from "./antigravity.ts";
import { isAntigravityAuthFailure, ProviderAuthError } from "./auth.ts";
import { type ConversationKey, normalizeConversationKey } from "./conversation.ts";
import { BASE_SYSTEM_PROMPT } from "./prompt.ts";
import { isContextOverflowError } from "./session-errors.ts";
import { getStore, SESSION_PROVIDER } from "./session-store.ts";
import type { Input, TurnOptions } from "./turn.ts";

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
  const [memoryDigest, instructions, baseTurnContext] = await Promise.all([
    computeCoreMemoryDigest(),
    buildStaticSystemPrompt(BASE_SYSTEM_PROMPT),
    buildTurnContext(key, input.text, options.runId),
  ]);
  const needsCoreRefresh =
    Boolean(sessionId) && store.sessionMemoryHash(SESSION_PROVIDER, key) !== memoryDigest;
  const coreUpdateBlock = needsCoreRefresh ? await buildCoreMemoryUpdateBlock() : "";
  const turnInput = formatInputWithContext(
    input,
    [coreUpdateBlock, baseTurnContext].filter(Boolean).join("\n\n"),
  );
  const freshFallbackInput = needsCoreRefresh
    ? formatInputWithContext(input, baseTurnContext)
    : turnInput;
  return { instructions, turnInput, freshFallbackInput, memoryDigest };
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
  return error instanceof AntigravitySessionUnavailable || isContextOverflowError(String(error));
}

async function executeTurnWithFallback(params: {
  turnOptions: TurnOptions;
  freshFallbackInput: Input;
  sessionId: string | undefined;
  memoryDigest: string;
  key: string;
  runId: number | undefined;
  control: Control;
  store: WorkStore;
}): Promise<Output> {
  const { turnOptions, freshFallbackInput, sessionId, memoryDigest, key, runId, control } = params;
  try {
    const output = await runAntigravity(turnOptions);
    params.store.saveSessionMemoryHash(SESSION_PROVIDER, key, memoryDigest);
    return output;
  } catch (error) {
    if (control.abort.signal.aborted) throw new DOMException("Stopped", "AbortError");
    if (isAntigravityAuthFailure(error)) throw new ProviderAuthError();
    if (!(sessionId && isUnusableSessionError(error))) throw error;
    // No retry for capacity, tool failures or uncertain side effects. Only an unusable session.
    const checkpoint = runId ? params.store.get(runId)?.checkpoint : null;
    const output = await runAntigravity({
      ...turnOptions,
      sessionId: undefined,
      input: {
        ...freshFallbackInput,
        text: `The previous thread (${sessionId}) could not continue. Its tools may already have completed actions. Read the current project files and saved receipts before continuing; do not repeat completed sends or deployments.\n${checkpoint ? `Saved active-work checkpoint (context only):\n${checkpoint}\n\n` : ""}${freshFallbackInput.text}`,
      },
    });
    params.store.saveSessionMemoryHash(SESSION_PROVIDER, key, memoryDigest);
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
    sessionOverride === null
      ? undefined
      : (sessionOverride ?? store.session(SESSION_PROVIDER, key));
  try {
    const { instructions, turnInput, freshFallbackInput, memoryDigest } = await prepareTurnInputs(
      key,
      input,
      options,
      sessionId,
      store,
    );
    const mcpServers = await getMcpHub().getMcpServers();
    const onSession = (id: string) => store.saveSession(SESSION_PROVIDER, key, id);
    const turnOptions: TurnOptions = {
      input: turnInput,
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
      const id = getStore().session(SESSION_PROVIDER, staged);
      if (!id) throw new Error("Fresh thread was not saved");
      const stagedHash = getStore().sessionMemoryHash(SESSION_PROVIDER, staged);
      getStore().saveSession(SESSION_PROVIDER, key, id);
      getStore().saveSessionMemoryHash(
        SESSION_PROVIDER,
        key,
        stagedHash ?? (await computeCoreMemoryDigest()),
      );
      return handoff;
    } finally {
      getStore().db.run("DELETE FROM sessions WHERE provider=? AND key=?", [
        SESSION_PROVIDER,
        staged,
      ]);
    }
  });
}
