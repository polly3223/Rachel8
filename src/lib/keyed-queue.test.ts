import { describe, expect, test } from "bun:test";

import { KeyedQueue } from "./keyed-queue.ts";

describe("KeyedQueue", () => {
  test("serializes work for the same key", async () => {
    const queue = new KeyedQueue<number>();
    const events: string[] = [];
    const { promise: firstGate, resolve: releaseFirst }: PromiseWithResolvers<void> =
      Promise.withResolvers();

    const first = queue.run(1, async () => {
      events.push("first-start");
      await firstGate;
      events.push("first-end");
    });
    const second = queue.run(1, () => {
      events.push("second-start");
      return Promise.resolve();
    });

    await Bun.sleep(0);
    expect(events).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-end", "second-start"]);
  });

  test("continues after a failed task", async () => {
    const queue = new KeyedQueue<string>();
    const failed = queue.run("chat", () => Promise.reject(new Error("failed")));
    const next = queue.run("chat", () => Promise.resolve("ok"));

    await expect(failed).rejects.toThrow("failed");
    await expect(next).resolves.toBe("ok");
  });

  test("runs different keys concurrently", async () => {
    const queue = new KeyedQueue<number>();
    const started: number[] = [];
    const { promise: gate, resolve: release }: PromiseWithResolvers<void> = Promise.withResolvers();

    const one = queue.run(1, async () => {
      started.push(1);
      await gate;
    });
    const two = queue.run(2, async () => {
      started.push(2);
      await gate;
    });

    await Bun.sleep(0);
    expect(started).toEqual([1, 2]);
    release();
    await Promise.all([one, two]);
  });
});
