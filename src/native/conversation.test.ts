import { expect, test } from "bun:test";

interface Report {
  dispositions: string[];
  turns: string[];
  steers: string[];
  telegramSent: string[];
  retryRejected: boolean;
  timeline: { role: string; source: string; kind: string; text: string }[];
  voiceFile: string;
}

test("Telegram and native share one live conversation, end to end", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "./scripts/test-env.ts",
      "run",
      "src/native/fixtures/conversation.ts",
    ],
    { env: { ...process.env, NATIVE_API_ENABLED: "true" }, stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, errors }).toEqual({ code: 0, errors: "" });
  const line = output.split("\n").find((entry) => entry.startsWith("REPORT "));
  const report = JSON.parse(line?.slice("REPORT ".length) ?? "{}") as Report;

  // Both channels steer the turn that is already running, and new work queues in the same thread.
  expect(report.dispositions).toEqual(["steering", "queued"]);
  expect(report.steers).toHaveLength(2);
  expect(report.steers[0]).toContain("Continue on the Mac");
  expect(report.steers[1]).toContain("And from the phone again");
  expect(report.turns).toHaveLength(3);
  expect(report.turns[1]).toContain("[Native message native-0002] New question");
  expect(report.turns[2]).toContain("Native audio attachment (12s): call read_file on ");
  expect(report.voiceFile).toBe("ogg-bytes");

  expect(report.timeline).toEqual([
    { role: "user", source: "telegram", kind: "text", text: "Start on the phone" },
    { role: "assistant", source: "rachel", kind: "progress", text: "Working on turn 1" },
    { role: "user", source: "native", kind: "text", text: "Continue on the Mac" },
    { role: "user", source: "telegram", kind: "text", text: "And from the phone again" },
    { role: "assistant", source: "rachel", kind: "text", text: "First answer" },
    { role: "user", source: "native", kind: "text", text: "New question" },
    { role: "assistant", source: "rachel", kind: "progress", text: "Working on turn 2" },
    { role: "user", source: "telegram", kind: "voice", text: "" },
    { role: "assistant", source: "rachel", kind: "text", text: "Second answer" },
    { role: "assistant", source: "rachel", kind: "progress", text: "Working on turn 3" },
    { role: "assistant", source: "rachel", kind: "text", text: "Heard you" },
  ]);
  expect(report.telegramSent).toEqual([
    "Working on turn 1",
    "First answer",
    "Working on turn 2",
    "Second answer",
    "Working on turn 3",
    "Heard you",
  ]);
  expect(report.retryRejected).toBe(true);
}, 30_000);
