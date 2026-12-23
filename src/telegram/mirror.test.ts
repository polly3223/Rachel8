import { expect, test } from "bun:test";

import { Context } from "grammy";
import type { BotFullInfo, Message } from "grammy/types";

import { getChannels } from "../lib/channels.ts";
import { telegram } from "./delivery.ts";
import { acceptMessage } from "./handlers/message.ts";
import { resolveTelegramMedia } from "./mirror.ts";

const OWNER = 123_456_789;
const me = { id: 1, is_bot: true, first_name: "Test", username: "test_bot" } as BotFullInfo;

function receive(id: number, extra: Partial<Message>, chatId = OWNER): void {
  const message = {
    message_id: id,
    date: 1_788_715_620,
    chat: { id: chatId, type: "private", first_name: "Owner" },
    from: { id: OWNER, is_bot: false, first_name: "Owner" },
    ...extra,
  } as Message;
  acceptMessage(new Context({ update_id: id, message } as never, telegram, me));
}
const mirrored = (id: number) => {
  const row = getChannels().timeline.byDedupeKey(`telegram:${OWNER}:${id}`);
  return row ? getChannels().timeline.json(row) : null;
};

test("albums, captions and replies are mirrored once each", () => {
  const photo = (id: string) => [{ file_id: id, file_unique_id: id, width: 10, height: 10 }];
  receive(9_001, { photo: photo("p1"), media_group_id: "trip", caption: "The view" });
  receive(9_002, { photo: photo("p2"), media_group_id: "trip" });
  receive(9_001, { photo: photo("p1"), media_group_id: "trip", caption: "The view" });
  const first = mirrored(9_001);
  const second = mirrored(9_002);
  expect(first).toMatchObject({
    role: "user",
    source: "telegram",
    kind: "attachment",
    text: "The view",
    createdAt: 1_788_715_620_000,
    attachments: [{ kind: "image", state: "pending" }],
    delivery: { telegram: { state: "sent", messageId: 9_001 } },
  });
  expect(second?.runId).toBe(first?.runId ?? -1);

  receive(9_003, {
    text: "Print this one",
    reply_to_message: { message_id: 9_001 } as NonNullable<Message["reply_to_message"]>,
  });
  expect(mirrored(9_003)?.replyToMessageId).toBe(first?.id ?? "");
  receive(9_004, { text: "Somewhere else" }, 777);
  expect(getChannels().timeline.byDedupeKey("telegram:777:9004")).toBeNull();
});

test("a downloaded attachment is shared by the timeline and the turn", async () => {
  receive(9_010, {
    voice: { file_id: "shared-voice", file_unique_id: "s", duration: 3, file_size: 4 },
  });
  const { media } = getChannels();
  const id = mirrored(9_010)?.attachments[0]?.id ?? "";
  const path = `${Bun.env["SHARED_FOLDER_PATH"]}/telegram-voice.ogg`;
  await Bun.write(path, "opus");
  await media.markReady(id, path);
  // No network is involved: the mirrored copy is reused.
  expect(await resolveTelegramMedia("shared-voice", "voice.ogg")).toBe(path);
  expect(mirrored(9_010)?.attachments[0]).toMatchObject({ kind: "voice", state: "ready" });
});
