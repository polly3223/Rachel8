/**
 * Runs the real intake, runtime and delivery wiring in its own process, with only the model and the
 * Telegram network replaced. Prints a JSON report that conversation.test.ts verifies.
 */
import { mock } from "bun:test";

import { Context } from "grammy";
import type { BotFullInfo, Message } from "grammy/types";

import type { TurnOptions } from "../../ai/turn.ts";

const OWNER = 123_456_789;
const turns: string[] = [];
const steers: string[] = [];
let finishTurn: (text: string) => void = () => undefined;

await mock.module("../../ai/auth.ts", () => ({
  isAntigravityAuthFailure: () => false,
  ProviderAuthError: Error,
}));
await mock.module("../../ai/antigravity.ts", () => ({
  AntigravitySessionUnavailable: class extends Error {},
  runAntigravity: async (options: TurnOptions) => {
    turns.push(options.input.text);
    options.onSession("session-1");
    options.onControl?.((input) => {
      steers.push(input.text);
      return Promise.resolve();
    });
    await options.onProgress?.(`Working on turn ${turns.length}`);
    const text = await new Promise<string>((resolve) => {
      finishTurn = resolve;
    });
    return { text };
  },
}));

const { getStore } = await import("../../ai/session-store.ts");
const { answerConversation } = await import("../../ai/index.ts");
const { getChannels } = await import("../../lib/channels.ts");
const { retryDelivery, shutdownRuntime, startRuntime, stopWork, wakeRuntime } =
  await import("../../lib/runtime.ts");
const { telegram } = await import("../../telegram/delivery.ts");
const { acceptMessage, steerOrQueue } = await import("../../telegram/handlers/message.ts");
const { acceptNativeMessage } = await import("../intake.ts");
const { until } = await import("../test-harness.ts");

const telegramSent: string[] = [];
telegram.config.use((_previous, method, payload) => {
  if (method === "getFile") {
    return Promise.resolve({
      ok: true,
      result: { file_id: "voice-1", file_unique_id: "v", file_path: "voice/file.ogg" },
    } as never);
  }
  const body = payload as {
    text?: string;
    markdown?: string;
    rich_message?: { markdown?: string };
  };
  const text = body.text ?? body.markdown ?? body.rich_message?.markdown;
  if (method !== "sendChatAction") telegramSent.push(text ?? JSON.stringify(payload));
  return Promise.resolve({ ok: true, result: { message_id: 500 + telegramSent.length } } as never);
});
globalThis.fetch = Object.assign(() => Promise.resolve(new Response("ogg-bytes")), {
  preconnect: () => undefined,
});

const me = { id: 1, is_bot: true, first_name: "Test", username: "test_bot" } as BotFullInfo;
const fromTelegram = (id: number, extra: Partial<Message>) => {
  const message = {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: { id: OWNER, type: "private", first_name: "Owner" },
    from: { id: OWNER, is_bot: false, first_name: "Owner" },
    ...extra,
  } as Message;
  acceptMessage(new Context({ update_id: id, message } as never, telegram, me));
};
const { hub, media, timeline } = getChannels();
const fromNative = (clientMessageId: string, text: string) =>
  acceptNativeMessage(
    {
      ownerId: OWNER,
      store: getStore(),
      hub,
      media,
      timeline,
      steer: steerOrQueue,
      answer: answerConversation,
      stop: stopWork,
      wake: wakeRuntime,
    },
    { clientMessageId, text, attachmentIds: [] },
  ).disposition;

startRuntime();
fromTelegram(1, { text: "Start on the phone" });
await until(() => turns.length === 1);
const dispositions = [fromNative("native-0001", "Continue on the Mac")];
await until(() => steers.length === 1);
fromTelegram(2, { text: "And from the phone again" });
await until(() => steers.length === 2);
finishTurn("First answer");
await until(() => telegramSent.includes("First answer"), 5_000);

dispositions.push(fromNative("native-0002", "New question"));
await until(() => turns.length === 2);
fromTelegram(3, {
  voice: { file_id: "voice-1", file_unique_id: "v", duration: 12, file_size: 9 },
});
const voice = () =>
  timeline.list({ limit: 50 }).messages.find((message) => message.kind === "voice");
await until(() => voice()?.attachments[0]?.state === "ready");
finishTurn("Second answer");
await until(() => turns.length === 3, 5_000);
finishTurn("Heard you");
await until(() => telegramSent.includes("Heard you"), 5_000);
await until(() => {
  const last = timeline.list({ limit: 1 }).messages[0];
  return last?.delivery.telegram.state === "sent";
});

console.log(
  `REPORT ${JSON.stringify({
    dispositions,
    turns,
    steers,
    telegramSent,
    retryRejected: (() => {
      try {
        retryDelivery(1);
        return false;
      } catch {
        return true;
      }
    })(),
    timeline: timeline
      .list({ limit: 50 })
      .messages.map(({ role, source, kind, text }) => ({ role, source, kind, text })),
    voiceFile: await Bun.file(
      media.get(voice()?.attachments[0]?.id ?? "")?.path ?? "/missing",
    ).text(),
  })}`,
);
await shutdownRuntime();
process.exit(0);
