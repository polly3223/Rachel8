import { describe, expect, test } from "bun:test";

import { isContextOverflowError } from "./session-errors.ts";

describe("isContextOverflowError", () => {
  test("recognizes common context limit errors", () => {
    expect(isContextOverflowError("maximum context length exceeded")).toBe(true);
    expect(isContextOverflowError("Prompt is too long")).toBe(true);
    expect(
      isContextOverflowError("The input token count exceeds the maximum number of tokens allowed"),
    ).toBe(true);
  });

  test("does not match ordinary context references", () => {
    expect(isContextOverflowError("Could not read context file")).toBe(false);
  });
});
