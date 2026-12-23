import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { createHarness, type Harness, TEST_OWNER, until } from "../native/test-harness.ts";
import { oggDurationSeconds } from "./media-store.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(() => h.close());

const messages = () => h.timeline.list({ limit: 100 }).messages;
const telegramState = (id: string | null) => h.timeline.get(id ?? "")?.delivery.telegram;

describe("direct fan-out", () => {
  test("a hanging Telegram never delays the native copy or the caller", async () => {
    let release: (value?: unknown) => void = () => undefined;
    h.telegram.gate = new Promise((resolve) => {
      release = resolve;
    });
    const receipt = await h.hub.sendMessage("Milestone reached", { kind: "progress" });
    expect(receipt).toMatchObject({ native: "sent", telegram: "pending", messageId: null });
    expect(messages().map((message) => message.text)).toEqual(["Milestone reached"]);
    expect(h.telegram.sent).toEqual([]);
    release();
    await until(() => telegramState(receipt.timelineId)?.state === "sent");
    expect(h.telegram.sent).toEqual([{ text: "Milestone reached" }]);
  });

  test("Telegram sends start in parallel but keep their order", async () => {
    await h.hub.sendMessage("first");
    await h.hub.sendMessage("second");
    await h.hub.sendMessage("third");
    await until(() => h.telegram.sent.length === 3);
    expect(h.telegram.sent.map((item) => item.text)).toEqual(["first", "second", "third"]);
    expect(messages().map((message) => message.text)).toEqual(["first", "second", "third"]);
  });

  test("a transient Telegram failure retries alone, without a second native bubble", async () => {
    h.telegram.fail = (attempt) => (attempt === 1 ? new Error("network down") : null);
    const receipt = await h.hub.sendMessage("Durable");
    await until(() => telegramState(receipt.timelineId)?.attempts === 1);
    expect(telegramState(receipt.timelineId)).toMatchObject({ state: "pending" });
    await h.hub.retryDue();
    expect(h.telegram.sent).toEqual([]);
    h.store.db.run("UPDATE timeline_deliveries SET next_attempt=0");
    await h.hub.retryDue();
    expect(telegramState(receipt.timelineId)).toMatchObject({
      state: "sent",
      attempts: 2,
      messageId: 1001,
    });
    expect(messages()).toHaveLength(1);
  });

  test("a retried long message resumes at the first unsent chunk", async () => {
    h.telegram.fail = (attempt) => (attempt === 2 ? new Error("network down") : null);
    const text = "A".repeat(9_000);
    const receipt = await h.hub.sendMessage(text, { markdown: false });
    await until(() => telegramState(receipt.timelineId)?.attempts === 1);
    h.store.db.run("UPDATE timeline_deliveries SET next_attempt=0");
    await h.hub.retryDue();
    expect(h.telegram.sent.map((item) => item.text).join("")).toBe(text);
    expect(messages().map((message) => message.text)).toEqual([text]);
  });

  test("permanent failures and stale milestones are not retried", async () => {
    h.telegram.fail = () => new Error("permanent rejection");
    const rejected = await h.hub.sendMessage("Rejected");
    await until(() => telegramState(rejected.timelineId)?.state === "failed");
    h.telegram.fail = () => new Error("network down");
    const milestone = await h.hub.sendMessage("Working", { kind: "progress", retry: false });
    await until(() => telegramState(milestone.timelineId)?.state === "failed");
    h.store.db.run("UPDATE timeline_deliveries SET next_attempt=0");
    h.telegram.fail = null;
    await h.hub.retryDue();
    expect(h.telegram.sent).toEqual([]);
  });

  test("native storage trouble never blocks Telegram and recovers by itself", async () => {
    h.store.db.exec(
      "CREATE TRIGGER broken BEFORE INSERT ON timeline_messages BEGIN SELECT RAISE(ABORT,'disk'); END",
    );
    const receipt = await h.hub.sendMessage("Still delivered");
    expect(receipt).toMatchObject({ native: "pending", telegram: "sent", messageId: 1001 });
    expect(h.telegram.sent).toHaveLength(1);
    h.store.db.exec("DROP TRIGGER broken");
    await until(() => messages().length === 1);
    await until(() => messages()[0]?.delivery.telegram.state === "sent");
    expect(h.telegram.sent).toHaveLength(1);
  });

  test("a file sent by another process is retried by the service from the shared database", async () => {
    const path = await h.write("report.pdf", "%PDF-1.7");
    h.telegram.fail = () => new Error("network down");
    const receipt = await h.hub.sendFile(path, {
      caption: "Quarterly report",
      telegramWaitMs: Number.POSITIVE_INFINITY,
    });
    expect(receipt).toMatchObject({ native: "sent", telegram: "pending" });
    h.telegram.fail = null;
    h.store.db.run("UPDATE timeline_deliveries SET next_attempt=0");
    await h.hub.retryDue();
    expect(h.telegram.sent).toEqual([{ path, caption: "Quarterly report" }]);
    expect(messages()[0]).toMatchObject({
      kind: "attachment",
      text: "Quarterly report",
      attachments: [{ kind: "pdf", fileName: "report.pdf", state: "ready", sizeBytes: 8 }],
    });
  });

  test("delivered artifacts are snapshots, so later changes cannot alter them", async () => {
    const path = await h.write("chart.png", "original");
    await h.hub.sendFile(path);
    await rm(path);
    const id = messages()[0]?.attachments[0]?.id ?? "";
    expect(await Bun.file(h.media.get(id)?.path ?? "").text()).toBe("original");
    await expect(h.hub.sendFile(path)).rejects.toThrow("File not found");
  });

  test("silent responses reach no channel", async () => {
    await h.hub.sendMessage("No response needed.");
    expect(messages()).toEqual([]);
    expect(h.telegram.attempts).toBe(0);
  });
});

test("without a native channel, a Telegram failure still surfaces to the caller", async () => {
  const legacy = await createHarness(false);
  try {
    legacy.telegram.fail = () => new Error("network down");
    await expect(legacy.hub.sendMessage("Hello")).rejects.toThrow("network down");
    legacy.telegram.fail = null;
    expect(await legacy.hub.sendMessage("Hello")).toMatchObject({ messageId: 1001 });
  } finally {
    await legacy.close();
  }
});

describe("run results", () => {
  const finishedRun = (text: string, artifacts?: string[]) => {
    const run = h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
    h.store.finish(run.id, "succeeded", { text, artifacts });
    return run;
  };
  const idle = () => h.runner(() => Promise.reject(new Error("Must not execute")));

  test("results publish natively while Telegram is in backoff, then converge", async () => {
    const run = finishedRun("Final answer");
    const runner = idle();
    h.telegram.fail = () => new Error("network down");
    await Promise.all([runner.publish(), runner.deliver()]);
    expect(messages()).toHaveLength(1);
    expect(h.store.get(run.id)).toMatchObject({ attempts: 1, delivered: 0, native_delivered: -1 });
    expect(messages()[0]?.delivery.telegram).toMatchObject({ state: "pending", attempts: 1 });

    const second = finishedRun("Another answer");
    await runner.publish();
    expect(messages().map((message) => message.text)).toEqual(["Final answer", "Another answer"]);
    expect(h.store.get(second.id)?.delivered).toBe(0);

    h.telegram.fail = null;
    h.store.db.run("UPDATE runs SET next_delivery=0");
    await runner.deliver();
    expect(messages().map((message) => message.delivery.telegram.state)).toEqual(["sent", "sent"]);
    expect(h.telegram.sent.map((item) => item.text)).toEqual(["Final answer", "Another answer"]);
  });

  test("a native failure backs off alone and never repeats the Telegram send", async () => {
    const run = finishedRun("Answer");
    const runner = idle();
    h.store.db.exec(
      "CREATE TRIGGER broken BEFORE INSERT ON timeline_messages BEGIN SELECT RAISE(ABORT,'disk'); END",
    );
    await Promise.all([runner.publish(), runner.deliver()]);
    expect(h.telegram.sent).toHaveLength(1);
    expect(h.store.get(run.id)).toMatchObject({ delivered: -1, native_delivered: 0 });
    h.store.db.exec("DROP TRIGGER broken; UPDATE runs SET native_next=0");
    await runner.publish();
    expect(messages()[0]).toMatchObject({
      text: "Answer",
      delivery: { telegram: { state: "sent" } },
    });
    expect(h.telegram.sent).toHaveLength(1);
  });

  test("long results stay one native bubble while Telegram receives chunks", async () => {
    const artifact = await h.write("chart.png", "image");
    finishedRun("B".repeat(40_000), [artifact]);
    const runner = idle();
    await Promise.all([runner.publish(), runner.deliver()]);
    expect(h.telegram.sent.filter((item) => item.text)).toHaveLength(2);
    expect(messages().map((message) => [message.kind, message.text.length])).toEqual([
      ["text", 40_000],
      ["attachment", 0],
    ]);
    expect(messages().map((message) => message.delivery.telegram.state)).toEqual(["sent", "sent"]);
  });

  test("worker reports and other chats stay off the owner's timeline", async () => {
    const other = h.store.enqueue("telegram", "555", { messages: [] });
    h.store.finish(other.id, "succeeded", { text: "Other chat" });
    const scheduled = h.store.enqueue("task", "scheduled:daily", {});
    h.store.finish(scheduled.id, "succeeded", { text: "Reminder" });
    await idle().publish();
    expect(messages().map(({ text, source }) => ({ text, source }))).toEqual([
      { text: "Reminder", source: "scheduled" },
    ]);
  });

  test("an executed turn appears natively without waiting for the delivery tick", async () => {
    h.store.enqueue("telegram", String(TEST_OWNER), { messages: [] });
    const runner = h.runner(() => Promise.resolve({ text: "Instant" }));
    runner.tick();
    await until(() => messages().length === 1, 500);
    expect(h.telegram.sent).toEqual([]);
  });
});

test("reads the duration from the last Ogg page", () => {
  const page = Buffer.alloc(27);
  page.write("OggS");
  page.writeBigInt64LE(48_000n * 5n, 6);
  expect(oggDurationSeconds(Buffer.concat([Buffer.from("OggS junk"), page]))).toBe(5);
  expect(oggDurationSeconds(Buffer.from("not audio"))).toBeNull();
});
