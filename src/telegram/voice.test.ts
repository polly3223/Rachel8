import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileMethod } from "./delivery.ts";
import {
  DEFAULT_ELEVENLABS_MODEL_ID,
  DEFAULT_ELEVENLABS_SPEED,
  DEFAULT_ELEVENLABS_VOICE_ID,
  ELEVENLABS_OUTPUT_FORMAT,
  fetchElevenLabsQuota,
  getCachedElevenLabsQuota,
  invalidateElevenLabsQuotaCache,
  loadElevenLabsKey,
  loadPronunciationLocators,
  MAX_SPEAK_CHARS,
  normalizeSpeechText,
  renderVoiceTrack,
  resolveAmbientPath,
  resolveElevenLabsModelId,
  resolveSpeed,
  splitSpeechChunks,
  synthesizeSpeech,
  synthesizeSpeechChunks,
} from "./voice.ts";

describe("fileMethod voice routing", () => {
  test("routes ogg/oga/opus to sendVoice unless original=true", () => {
    expect(fileMethod("/tmp/reply.ogg")).toBe("sendVoice");
    expect(fileMethod("/tmp/reply.OGA")).toBe("sendVoice");
    expect(fileMethod("/tmp/reply.opus")).toBe("sendVoice");
    expect(fileMethod("/tmp/reply.ogg", true)).toBe("sendDocument");
    expect(fileMethod("/tmp/sample.mp3")).toBe("sendAudio");
  });
});

describe("loadElevenLabsKey", () => {
  test("prefers explicit env key over vault file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-voice-"));
    try {
      mkdirSync(join(dir, "vault"), { recursive: true });
      await Bun.write(
        join(dir, "vault", "elevenlabs.json"),
        JSON.stringify({ api_key: "sk_vault" }),
      );
      expect(await loadElevenLabsKey(dir, "sk_env")).toBe("sk_env");
      expect(await loadElevenLabsKey(dir, "")).toBe("sk_vault");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("throws clear error when no key is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-voice-empty-"));
    try {
      await expect(loadElevenLabsKey(dir, "")).rejects.toThrow("ElevenLabs API key not configured");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("speed and ambient resolution", () => {
  test("defaults speed to 1.12 and rejects out-of-range values", () => {
    expect(resolveSpeed(undefined, undefined)).toBe(DEFAULT_ELEVENLABS_SPEED);
    expect(resolveSpeed(1.2, undefined)).toBe(1.2);
    expect(resolveSpeed(undefined, "1.05")).toBe(1.05);
    expect(() => resolveSpeed(1.5, undefined)).toThrow("Invalid ElevenLabs voice speed");
    expect(() => resolveSpeed(0.5, undefined)).toThrow("Invalid ElevenLabs voice speed");
  });

  test("normalizes markdown, code identifiers, and tok/s without mangling URLs", () => {
    expect(normalizeSpeechText("Usa `attest()` con **fail-closed** a 46 tok/s su ENG-1321")).toBe(
      "Usa attest con fail closed a 46 token al secondo su ENG 1321",
    );
    expect(normalizeSpeechText("Runs at 46 tok/s with stale-while-revalidate")).toBe(
      "Runs at 46 tokens per second with stale while revalidate",
    );
    expect(normalizeSpeechText("See https://example.com/foo-bar for e-mail")).toBe(
      "See https://example.com/foo-bar for e-mail",
    );
  });

  test("resolves shared ambient file when present and respects off/none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-amb-"));
    try {
      expect(await resolveAmbientPath(dir, undefined)).toBeNull();
      mkdirSync(join(dir, "voice"), { recursive: true });
      const file = join(dir, "voice", "ambient-office.mp3");
      await Bun.write(file, "stub");
      expect(await resolveAmbientPath(dir, undefined)).toBe(file);
      expect(await resolveAmbientPath(dir, "off")).toBeNull();
      expect(await resolveAmbientPath(dir, "none")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("loads optional pronunciation dictionary locator from shared voice folder or env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-pron-"));
    try {
      expect(await loadPronunciationLocators(dir, undefined)).toEqual([]);
      mkdirSync(join(dir, "voice"), { recursive: true });
      await Bun.write(
        join(dir, "voice", "pronunciation-locator.json"),
        JSON.stringify({
          pronunciation_dictionary_id: "dict_1",
          version_id: "ver_1",
          name: "extra",
        }),
      );
      expect(await loadPronunciationLocators(dir, undefined)).toEqual([
        { pronunciation_dictionary_id: "dict_1", version_id: "ver_1" },
      ]);
      expect(await loadPronunciationLocators(dir, "off")).toEqual([]);
      expect(await loadPronunciationLocators(dir, "none")).toEqual([]);
      expect(await loadPronunciationLocators(dir, "dict_env:ver_env")).toEqual([
        { pronunciation_dictionary_id: "dict_env", version_id: "ver_env" },
      ]);
      await Bun.write(join(dir, "voice", "pronunciation-locator.json"), "{not-json");
      expect(await loadPronunciationLocators(dir, undefined)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const FAKE_OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, ...Array.from({ length: 32 }, () => 1)]);

function fetchUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function parseJsonBody(body: RequestInit["body"]): Record<string, unknown> {
  if (typeof body !== "string") throw new Error("Expected JSON string body");
  return JSON.parse(body) as Record<string, unknown>;
}

describe("synthesizeSpeech", () => {
  test("calls ElevenLabs TTS with eleven_v4_turbo, opus_48000_64, speed 1.12, and parses character-cost", async () => {
    expect(DEFAULT_ELEVENLABS_MODEL_ID).toBe("eleven_v4_turbo");
    expect(resolveElevenLabsModelId(undefined, undefined)).toBe("eleven_v4_turbo");
    expect(resolveElevenLabsModelId(undefined, "eleven_v4")).toBe("eleven_v4");
    expect(resolveElevenLabsModelId("eleven_v3", "eleven_v4")).toBe("eleven_v3");
    const calls: { url: string; init?: RequestInit }[] = [];
    const mockFetch = ((input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: fetchUrl(input), init });
      return Promise.resolve(
        new Response(FAKE_OGG, {
          status: 200,
          headers: { "Content-Type": "audio/opus", "character-cost": "12" },
        }),
      );
    }) as typeof fetch;

    const result = await synthesizeSpeech("  Ciao Lorenzo!  ", {
      apiKey: "sk_test_dummy",
      pronunciationLocators: [],
      fetchImpl: mockFetch,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://api.elevenlabs.io/v1/text-to-speech/${DEFAULT_ELEVENLABS_VOICE_ID}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`,
    );
    expect(parseJsonBody(calls[0]?.init?.body)).toEqual({
      text: "Ciao Lorenzo!",
      model_id: DEFAULT_ELEVENLABS_MODEL_ID,
      voice_settings: { speed: DEFAULT_ELEVENLABS_SPEED },
    });
    expect(result.speed).toBe(DEFAULT_ELEVENLABS_SPEED);
    expect(result.characters).toBe(13);
    expect(result.creditsUsed).toBe(12);
    expect(result.audio.byteLength).toBe(FAKE_OGG.byteLength);
  });

  test("forwards pronunciation_dictionary_locators when configured", async () => {
    const bodies: unknown[] = [];
    const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(parseJsonBody(init?.body));
      return Promise.resolve(new Response(FAKE_OGG, { status: 200 }));
    }) as typeof fetch;

    await synthesizeSpeech("Hello", {
      apiKey: "sk_test_dummy",
      pronunciationLocators: [{ pronunciation_dictionary_id: "dict_a", version_id: "ver_a" }],
      fetchImpl: mockFetch,
    });

    expect(bodies).toEqual([
      {
        text: "Hello",
        model_id: DEFAULT_ELEVENLABS_MODEL_ID,
        voice_settings: { speed: DEFAULT_ELEVENLABS_SPEED },
        pronunciation_dictionary_locators: [
          { pronunciation_dictionary_id: "dict_a", version_id: "ver_a" },
        ],
      },
    ]);
  });

  test("rejects empty or oversized text before calling network", async () => {
    let called = false;
    const mockFetch = (() => {
      called = true;
      return Promise.resolve(new Response());
    }) as unknown as typeof fetch;

    await expect(synthesizeSpeech("   ", { apiKey: "sk_x", fetchImpl: mockFetch })).rejects.toThrow(
      "cannot be empty",
    );
    await expect(
      synthesizeSpeech("a".repeat(MAX_SPEAK_CHARS + 1), { apiKey: "sk_x", fetchImpl: mockFetch }),
    ).rejects.toThrow("exceeds");
    expect(called).toBe(false);
  });

  test("propagates HTTP failure without leaking api key", async () => {
    const secret = "sk_super_secret_should_not_appear";
    const mockFetch = (() =>
      Promise.resolve(new Response("quota exceeded", { status: 402 }))) as unknown as typeof fetch;
    try {
      await synthesizeSpeech("Hello", { apiKey: secret, fetchImpl: mockFetch });
      throw new Error("expected throw");
    } catch (err) {
      const msg = String(err);
      expect(msg).toContain("HTTP 402");
      expect(msg).not.toContain(secret);
    }
  });

  test("splits long text cleanly at sentence/paragraph boundaries and stitches up to 3 request IDs", async () => {
    const text =
      "Prima frase lunga abbastanza. Seconda frase chiara! Terza frase breve? Quarta frase finale.";
    const parts = splitSpeechChunks(text, 40);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.length <= 40)).toBe(true);
    expect(parts.join(" ")).toBe(text);

    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    const mockFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      n += 1;
      bodies.push(parseJsonBody(init?.body));
      return Promise.resolve(
        new Response(FAKE_OGG, {
          status: 200,
          headers: { "character-cost": "10", "request-id": `req_${n}` },
        }),
      );
    }) as typeof fetch;

    const multi = await synthesizeSpeechChunks("Uno. Due. Tre. Quattro. Cinque.", {
      apiKey: "sk_test",
      pronunciationLocators: [],
      chunkChars: 10,
      fetchImpl: mockFetch,
    });
    expect(multi.chunks.length).toBe(4);
    expect(multi.creditsUsed).toBe(40);
    expect(bodies[0]?.["previous_request_ids"]).toBeUndefined();
    expect(bodies[1]?.["previous_request_ids"]).toEqual(["req_1"]);
    expect(bodies[2]?.["previous_request_ids"]).toEqual(["req_1", "req_2"]);
    expect(bodies[3]?.["previous_request_ids"]).toEqual(["req_1", "req_2", "req_3"]);

    // Verify eleven_v3 omits previous_request_ids
    const v3Bodies: Record<string, unknown>[] = [];
    await synthesizeSpeechChunks("Uno. Due. Tre.", {
      apiKey: "sk_test",
      modelId: "eleven_v3",
      pronunciationLocators: [],
      chunkChars: 8,
      fetchImpl: ((_u: string | URL | Request, init?: RequestInit) => {
        v3Bodies.push(parseJsonBody(init?.body));
        return Promise.resolve(
          new Response(FAKE_OGG, { status: 200, headers: { "request-id": "req_v3" } }),
        );
      }) as typeof fetch,
    });
    expect(v3Bodies.length).toBeGreaterThan(1);
    expect(v3Bodies.every((b) => b["previous_request_ids"] === undefined)).toBe(true);
  });

  test("concatenates multiple Opus chunks with ffmpeg into a single playable OGG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-concat-"));
    try {
      const c1 = join(dir, "c1.ogg");
      const c2 = join(dir, "c2.ogg");
      const out = join(dir, "joined.ogg");
      const makeTone = async (path: string, freq: number) => {
        const proc = Bun.spawn(
          [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=${freq}:duration=0.4`,
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            "-ar",
            "48000",
            "-ac",
            "1",
            path,
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        expect(await proc.exited).toBe(0);
      };
      await makeTone(c1, 440);
      await makeTone(c2, 660);
      expect(await renderVoiceTrack([c1, c2], null, out)).toBe(true);
      const probe = Bun.spawn(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out],
        { stdout: "pipe", stderr: "ignore" },
      );
      const dur = Number((await new Response(probe.stdout).text()).trim());
      expect(dur).toBeGreaterThan(0.7);
      expect(dur).toBeLessThan(1.2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ElevenLabs quota", () => {
  test("fetches subscription credits cleanly without leaking api key on error", async () => {
    const calls: { url: string; headers: RequestInit["headers"] }[] = [];
    const mockFetch = ((input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: fetchUrl(input), headers: init?.headers });
      return Promise.resolve(
        Response.json({
          tier: "creator",
          status: "active",
          character_count: 120_776,
          character_limit: 231_026,
          next_character_count_reset_unix: 1_798_624_858,
          can_extend_character_limit: false,
        }),
      );
    }) as typeof fetch;

    const quota = await fetchElevenLabsQuota({
      apiKey: "sk_quota_secret",
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.elevenlabs.io/v1/user/subscription");
    expect(quota).toEqual({
      tier: "creator",
      status: "active",
      used: 120_776,
      limit: 231_026,
      remaining: 110_250,
      percentUsed: 52.3,
      nextResetAt: 1_798_624_858_000,
      canExtend: false,
      fetchedAt: 1_700_000_000_000,
    });
    expect(JSON.stringify(quota)).not.toContain("sk_quota_secret");

    const secret = "sk_secret_err_999";
    await expect(
      fetchElevenLabsQuota({
        apiKey: secret,
        fetchImpl: (() =>
          Promise.resolve(
            new Response("unauthorized", { status: 401 }),
          )) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("HTTP 401");
  });

  test("caches quota by sharedDir, returns null without key, and falls back to stale on transient error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-quota-"));
    try {
      invalidateElevenLabsQuotaCache(dir);
      let networkCalls = 0;
      const noKey = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        fetchImpl: (() => {
          networkCalls += 1;
          return Promise.resolve(Response.json({}));
        }) as unknown as typeof fetch,
      });
      expect(noKey).toBeNull();
      expect(networkCalls).toBe(0);

      mkdirSync(join(dir, "vault"), { recursive: true });
      await Bun.write(
        join(dir, "vault", "elevenlabs.json"),
        JSON.stringify({ api_key: "sk_cached" }),
      );

      let nowMs = 1_000;
      let shouldFail = false;
      const mockFetch = (() => {
        networkCalls += 1;
        if (shouldFail) return Promise.resolve(new Response("down", { status: 503 }));
        return Promise.resolve(
          Response.json({
            tier: "creator",
            status: "active",
            character_count: 10_000 * networkCalls,
            character_limit: 100_000,
            next_character_count_reset_unix: 1_800_000_000,
          }),
        );
      }) as unknown as typeof fetch;

      const first = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        ttlMs: 60_000,
        fetchImpl: mockFetch,
        now: () => nowMs,
      });
      expect(first?.used).toBe(10_000);
      expect(first?.remaining).toBe(90_000);
      expect(networkCalls).toBe(1);

      // Within TTL: served from cache
      nowMs = 30_000;
      const second = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        ttlMs: 60_000,
        fetchImpl: mockFetch,
        now: () => nowMs,
      });
      expect(second?.used).toBe(10_000);
      expect(networkCalls).toBe(1);

      // Expired + upstream failure: gracefully returns stale cached value
      nowMs = 70_000;
      shouldFail = true;
      const stale = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        ttlMs: 60_000,
        fetchImpl: mockFetch,
        now: () => nowMs,
      });
      expect(stale?.used).toBe(10_000);
      expect(networkCalls).toBe(2);

      // After invalidation + recovery: fetches fresh value
      invalidateElevenLabsQuotaCache(dir);
      shouldFail = false;
      const refreshed = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        ttlMs: 60_000,
        fetchImpl: mockFetch,
        now: () => nowMs,
      });
      expect(refreshed?.used).toBe(30_000);
      expect(networkCalls).toBe(3);
    } finally {
      invalidateElevenLabsQuotaCache(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("staleWhileRevalidate returns immediately, deduplicates concurrent calls, notifies all listeners, and never loops on failure or missing key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rachel-quota-swr-"));
    try {
      invalidateElevenLabsQuotaCache(dir);
      let networkCalls = 0;
      let nowMs = 10_000;

      // 1. Missing API key with SWR + onRefresh must return null and NEVER trigger a loop
      let noKeyNotifyCalls = 0;
      const noKeySwr = await getCachedElevenLabsQuota({
        sharedDir: dir,
        envKey: "",
        staleWhileRevalidate: true,
        onRefresh: () => {
          noKeyNotifyCalls += 1;
        },
        fetchImpl: (() => {
          networkCalls += 1;
          return Promise.resolve(Response.json({}));
        }) as unknown as typeof fetch,
        now: () => nowMs,
      });
      expect(noKeySwr).toBeNull();
      await Bun.sleep(20);
      expect(networkCalls).toBe(0);
      expect(noKeyNotifyCalls).toBe(0);

      // Configure vault key
      mkdirSync(join(dir, "vault"), { recursive: true });
      await Bun.write(
        join(dir, "vault", "elevenlabs.json"),
        JSON.stringify({ api_key: "sk_swr_test" }),
      );

      const createGate = () => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        return { promise, open: () => resolve(undefined) };
      };
      let gate = createGate();
      let shouldFail = false;
      let usedCount = 12_000;
      const mockFetch = (async () => {
        networkCalls += 1;
        await gate.promise;
        if (shouldFail) return new Response("service unavailable", { status: 503 });
        return Response.json({
          tier: "creator",
          status: "active",
          character_count: usedCount,
          character_limit: 100_000,
          next_character_count_reset_unix: 1_800_000_000,
        });
      }) as unknown as typeof fetch;

      const baseOpts = {
        sharedDir: dir,
        envKey: "",
        ttlMs: 60_000,
        fetchImpl: mockFetch,
        now: () => nowMs,
      };

      // 2. Concurrent SWR calls deduplicate into 1 network request and notify ALL listeners
      let listenerOneCount = 0;
      let listenerTwoCount = 0;
      const listenerOneDone = createGate();
      const listenerTwoDone = createGate();

      const [coldA, coldB] = await Promise.all([
        getCachedElevenLabsQuota({
          ...baseOpts,
          staleWhileRevalidate: true,
          onRefresh: () => {
            listenerOneCount += 1;
            listenerOneDone.open();
            throw new Error("isolated listener error");
          },
        }),
        getCachedElevenLabsQuota({
          ...baseOpts,
          staleWhileRevalidate: true,
          onRefresh: () => {
            listenerTwoCount += 1;
            listenerTwoDone.open();
          },
        }),
      ]);
      expect(coldA).toBeNull();
      expect(coldB).toBeNull();

      gate.open();
      await Promise.all([listenerOneDone.promise, listenerTwoDone.promise]);
      expect(networkCalls).toBe(1);
      expect(listenerOneCount).toBe(1);
      expect(listenerTwoCount).toBe(1);

      const warm = await getCachedElevenLabsQuota({ ...baseOpts, staleWhileRevalidate: true });
      expect(warm?.used).toBe(12_000);
      expect(networkCalls).toBe(1);

      // 3. Expired + failing fetch returns stale immediately and commits backoff BEFORE onRefresh
      nowMs += 61_000;
      shouldFail = true;
      usedCount = 25_000;
      gate = createGate();

      let failNotifications = 0;
      const failDone = createGate();
      const onFailRefresh = () => {
        failNotifications += 1;
        getCachedElevenLabsQuota({
          ...baseOpts,
          staleWhileRevalidate: true,
          onRefresh: onFailRefresh,
        }).catch(() => undefined);
        failDone.open();
      };

      const staleRes = await getCachedElevenLabsQuota({
        ...baseOpts,
        staleWhileRevalidate: true,
        onRefresh: onFailRefresh,
      });
      expect(staleRes?.used).toBe(12_000);

      gate.open();
      await failDone.promise;
      await Bun.sleep(20);
      expect(networkCalls).toBe(2);
      expect(failNotifications).toBe(1);
    } finally {
      invalidateElevenLabsQuotaCache(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
