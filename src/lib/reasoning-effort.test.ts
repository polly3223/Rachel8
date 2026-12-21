import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getReasoningEffort,
  getVoiceReplies,
  parseReasoningEffort,
  setReasoningEffort,
  setVoiceReplies,
} from "./reasoning-effort.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("reasoning effort", () => {
  test("normalizes supported Neon values and rejects unsupported levels", () => {
    expect(parseReasoningEffort("low")).toBe("low");
    expect(parseReasoningEffort("medium")).toBe("medium");
    expect(parseReasoningEffort("HIGH")).toBe("high");
    expect(parseReasoningEffort("extra high")).toBe("xhigh");
    expect(parseReasoningEffort("extra-high")).toBe("xhigh");
    expect(parseReasoningEffort("max")).toBeNull();
    expect(parseReasoningEffort("ultra")).toBeNull();
    expect(parseReasoningEffort("minimal")).toBeNull();
  });

  test("defaults to xhigh, honors fallback when unset, and persists to antigravity-settings.json", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rachel-effort-"));
    temporaryDirectories.push(directory);

    expect(await getReasoningEffort(directory)).toBe("xhigh");
    expect(await getReasoningEffort(directory, "medium")).toBe("medium");

    await setReasoningEffort(directory, "high");
    expect(await getReasoningEffort(directory)).toBe("high");
    expect(await getReasoningEffort(directory, "low")).toBe("high");

    const saved = (await Bun.file(
      join(directory, "rachel-memory", "antigravity-settings.json"),
    ).json()) as { reasoningEffort?: string };
    expect(saved.reasoningEffort).toBe("high");
  });

  test("persists voiceReplies default false and toggles without clobbering reasoningEffort", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rachel-voice-pref-"));
    temporaryDirectories.push(directory);

    expect(await getVoiceReplies(directory)).toBe(false);

    await setReasoningEffort(directory, "medium");
    expect(await getVoiceReplies(directory)).toBe(false);

    await setVoiceReplies(directory, true);
    expect(await getVoiceReplies(directory)).toBe(true);
    expect(await getReasoningEffort(directory)).toBe("medium");

    await setReasoningEffort(directory, "high");
    expect(await getReasoningEffort(directory)).toBe("high");
    expect(await getVoiceReplies(directory)).toBe(true);

    await setVoiceReplies(directory, false);
    expect(await getVoiceReplies(directory)).toBe(false);
    expect(await getReasoningEffort(directory)).toBe("high");
  });
});
