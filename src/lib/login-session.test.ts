import { describe, expect, test } from "bun:test";

import {
  cancelLoginSession,
  extractAntigravityLoginUrl,
  submitLoginCode,
} from "./login-session.ts";

describe("Antigravity login session helpers", () => {
  test("extracts Google OAuth URL only once the authorization code prompt arrives", () => {
    const partial = "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=abc";
    expect(extractAntigravityLoginUrl(partial)).toBeUndefined();

    const ready = `${partial}\nThen paste the authorization code below:`;
    expect(extractAntigravityLoginUrl(ready)).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=123&scope=abc",
    );
  });

  test("returns idle messages when no login session is active", async () => {
    expect(await submitLoginCode("abc")).toBe("No login is in progress.");
    expect(await cancelLoginSession()).toBe("No login is in progress.");
  });
});
