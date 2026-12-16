import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMethod } from "./delivery.ts";
import {
  DEFAULT_ELEVENLABS_MODEL_ID,
  DEFAULT_ELEVENLABS_SPEED,
  DEFAULT_ELEVENLABS_VOICE_ID,
  ELEVENLABS_OUTPUT_FORMAT,
  MAX_SPEAK_CHARS,
  loadElevenLabsKey,
  loadPronunciationLocators,
  normalizeSpeechText,
  renderVoiceTrack,
  resolveAmbientPath,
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
      await Bun.write(join(dir, "vault", "elevenlabs.json"), JSON.stringify({ api_key: "sk_vault" }));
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
    expect(
      normalizeSpeechText("Usa `attest()` con **fail-closed** a 46 tok/s su ENG-1321"),
    ).toBe("Usa attest con fail closed a 46 token al secondo su ENG 1321");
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
        JSON.stringify({ pronunciation_dictionary_id: "dict_1", version_id: "ver_1", name: "extra" }),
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

describe("synthesizeSpeech", () => {
  test("calls ElevenLabs TTS with eleven_v4, opus_48000_64, speed 1.12, and parses character-cost", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, ...new Array(32).fill(1)]);
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(fakeOgg, {
        status: 200,
        headers: { "Content-Type": "audio/opus", "character-cost": "12" },
      });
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
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      text: "Ciao Lorenzo!",
      model_id: DEFAULT_ELEVENLABS_MODEL_ID,
      voice_settings: { speed: DEFAULT_ELEVENLABS_SPEED },
    });
    expect(result.speed).toBe(DEFAULT_ELEVENLABS_SPEED);
    expect(result.characters).toBe(13);
    expect(result.creditsUsed).toBe(12);
    expect(result.audio.byteLength).toBe(fakeOgg.byteLength);
  });

  test("forwards pronunciation_dictionary_locators when configured", async () => {
    const bodies: unknown[] = [];
    const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, ...new Array(32).fill(1)]);
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(fakeOgg, { status: 200 });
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
    const mockFetch = (async () => {
      called = true;
      return new Response();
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
    const mockFetch = (async () =>
      new Response("quota exceeded", { status: 402 })) as unknown as typeof fetch;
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
    const text = "Prima frase lunga abbastanza. Seconda frase chiara! Terza frase breve? Quarta frase finale.";
    const parts = splitSpeechChunks(text, 40);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.length <= 40)).toBe(true);
    expect(parts.join(" ")).toBe(text);

    const bodies: Array<Record<string, unknown>> = [];
    const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, ...new Array(32).fill(1)]);
    let n = 0;
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      n += 1;
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(fakeOgg, {
        status: 200,
        headers: { "character-cost": "10", "request-id": `req_${n}` },
      });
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
    const v3Bodies: Array<Record<string, unknown>> = [];
    await synthesizeSpeechChunks("Uno. Due. Tre.", {
      apiKey: "sk_test",
      modelId: "eleven_v3",
      pronunciationLocators: [],
      chunkChars: 8,
      fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) => {
        v3Bodies.push(JSON.parse(String(init?.body)));
        return new Response(fakeOgg, { status: 200, headers: { "request-id": "req_v3" } });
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
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=0.4`,
            "-c:a", "libopus", "-b:a", "64k", "-ar", "48000", "-ac", "1", path,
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
