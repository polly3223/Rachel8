import { afterEach, describe, expect, test } from "bun:test";

import {
  ANTIGRAVITY_QUOTA_TTL_MS,
  fetchAntigravityQuota,
  getCachedAntigravityQuota,
  invalidateAntigravityQuotaCache,
  parseAntigravityUsageJson,
  type UsageCliRunner,
} from "./antigravity-quota.ts";

const SAMPLE_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini family",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.2206,
              reset_time: "2026-12-19T22:28:04Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8485,
              reset_time: "2026-12-18T16:28:03Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "",
            },
          ],
        },
      ],
    },
  },
});

afterEach(() => {
  invalidateAntigravityQuotaCache();
});

describe("parseAntigravityUsageJson", () => {
  test("parses official agy usage JSON with clean rounding and optional reset_time", () => {
    const parsed = parseAntigravityUsageJson(SAMPLE_USAGE_JSON, 1_797_600_000_000);
    expect(parsed).toEqual({
      fetchedAt: 1_797_600_000_000,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingPercent: 22.1,
              resetAt: Date.parse("2026-12-19T22:28:04Z"),
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingPercent: 84.9,
              resetAt: Date.parse("2026-12-18T16:28:03Z"),
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingPercent: 100,
              resetAt: null,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingPercent: 100,
              resetAt: null,
            },
          ],
        },
      ],
    });
  });

  test("clamps out-of-range fractions and tolerates invalid reset_time", () => {
    const payload = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Edge Group",
              buckets: [
                {
                  id: "neg",
                  name: "Negative",
                  window: "5h",
                  remaining_fraction: -0.25,
                  reset_time: "not-a-timestamp",
                },
                {
                  id: "over",
                  name: "Over",
                  window: "weekly",
                  remaining_fraction: 1.42,
                  reset_time: null,
                },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAntigravityUsageJson(payload, 1000);
    expect(parsed?.groups[0]?.buckets).toEqual([
      { id: "neg", name: "Negative", window: "5h", remainingPercent: 0, resetAt: null },
      { id: "over", name: "Over", window: "weekly", remainingPercent: 100, resetAt: null },
    ]);
  });

  test("returns null on malformed JSON or non-SUCCESS payload", () => {
    expect(parseAntigravityUsageJson("not json", 1000)).toBeNull();
    expect(
      parseAntigravityUsageJson(
        JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }),
        1000,
      ),
    ).toBeNull();
    expect(
      parseAntigravityUsageJson(
        JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
        1000,
      ),
    ).toBeNull();
  });
});

describe("fetchAntigravityQuota & getCachedAntigravityQuota", () => {
  test("invokes official agy usage --json command and degrades gracefully on errors", async () => {
    const calls: string[][] = [];
    const okRunner: UsageCliRunner = (command) => {
      calls.push(command);
      return Promise.resolve({ exitCode: 0, stdout: SAMPLE_USAGE_JSON });
    };

    const snapshot = await fetchAntigravityQuota({
      cliPath: "/usr/local/bin/agy",
      runner: okRunner,
      now: () => 5_000,
    });
    expect(calls).toEqual([["/usr/local/bin/agy", "usage", "--json"]]);
    expect(snapshot?.fetchedAt).toBe(5_000);
    expect(snapshot?.groups).toHaveLength(2);

    const failExit = await fetchAntigravityQuota({
      cliPath: "/usr/local/bin/agy",
      runner: () => Promise.resolve({ exitCode: 1, stdout: SAMPLE_USAGE_JSON }),
    });
    expect(failExit).toBeNull();

    const failThrow = await fetchAntigravityQuota({
      cliPath: "/usr/local/bin/agy",
      runner: () => Promise.reject(new Error("spawn failed")),
    });
    expect(failThrow).toBeNull();
  });

  test("caches for 60s TTL, deduplicates concurrent calls, and falls back to stale on error", async () => {
    let clock = 100_000;
    let runs = 0;
    let shouldFail = false;
    let fraction = 0.85;

    const runner: UsageCliRunner = async () => {
      runs += 1;
      await Bun.sleep(10);
      if (shouldFail) return { exitCode: 1, stdout: "" };
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: fraction,
                    },
                  ],
                },
              ],
            },
          },
        }),
      };
    };

    const opts = {
      cliPath: "/usr/local/bin/agy",
      cacheKey: "test-cache",
      runner,
      now: () => clock,
    };

    const remaining = (q: Awaited<ReturnType<typeof getCachedAntigravityQuota>>) =>
      q?.groups[0]?.buckets[0]?.remainingPercent;

    // Concurrent calls share one in-flight execution
    const [a, b] = await Promise.all([
      getCachedAntigravityQuota(opts),
      getCachedAntigravityQuota(opts),
    ]);
    expect(runs).toBe(1);
    expect(remaining(a)).toBe(85);
    expect(remaining(b)).toBe(85);

    // Within 60s TTL -> cache hit, no extra runner calls
    clock += ANTIGRAVITY_QUOTA_TTL_MS - 1_000;
    const hit = await getCachedAntigravityQuota(opts);
    expect(runs).toBe(1);
    expect(remaining(hit)).toBe(85);

    // After TTL expiry + CLI failure -> returns stale cached value gracefully
    clock += 2_000;
    shouldFail = true;
    const stale = await getCachedAntigravityQuota(opts);
    expect(runs).toBe(2);
    expect(remaining(stale)).toBe(85);

    // After failure backoff expires + recovery -> refreshes fresh value
    clock += 31_000;
    shouldFail = false;
    fraction = 0.64;
    const refreshed = await getCachedAntigravityQuota(opts);
    expect(runs).toBe(3);
    expect(remaining(refreshed)).toBe(64);
  });

  test("staleWhileRevalidate returns immediately, deduplicates concurrent callers, notifies all listeners, and never loops on failure", async () => {
    const createGate = () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      return { promise, open: () => resolve(undefined) };
    };
    let clock = 500_000;
    let runs = 0;
    let gate = createGate();
    let shouldFail = false;
    let fraction = 0.75;

    const makeUsageStdout = (rem: number) =>
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: rem,
                  },
                ],
              },
            ],
          },
        },
      });

    const runner: UsageCliRunner = async () => {
      runs += 1;
      await gate.promise;
      if (shouldFail) return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: makeUsageStdout(fraction) };
    };

    const baseOpts = {
      cliPath: "/usr/local/bin/agy",
      cacheKey: "test-swr-cache",
      runner,
      now: () => clock,
    };

    // 1. Cold start SWR returns null immediately without awaiting slow runner;
    //    concurrent SWR + throwing listener + second listener all attach to 1 in-flight fetch.
    let listenerACalls = 0;
    let listenerBCalls = 0;
    const listenerADone = createGate();
    const listenerBDone = createGate();

    const first = await getCachedAntigravityQuota({
      ...baseOpts,
      staleWhileRevalidate: true,
      onRefresh: () => {
        listenerACalls += 1;
        listenerADone.open();
        throw new Error("listener error must be isolated");
      },
    });
    const second = await getCachedAntigravityQuota({
      ...baseOpts,
      staleWhileRevalidate: true,
      onRefresh: () => {
        listenerBCalls += 1;
        listenerBDone.open();
      },
    });

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(runs).toBe(1);
    expect(listenerACalls).toBe(0);
    expect(listenerBCalls).toBe(0);

    // Release slow fetch -> both listeners fire and cache is now warm with 75%
    gate.open();
    await Promise.all([listenerADone.promise, listenerBDone.promise]);
    expect(listenerACalls).toBe(1);
    expect(listenerBCalls).toBe(1);

    const warm = await getCachedAntigravityQuota({ ...baseOpts, staleWhileRevalidate: true });
    expect(warm?.groups[0]?.buckets[0]?.remainingPercent).toBe(75);
    expect(runs).toBe(1);

    // 2. After TTL expiry, SWR returns stale value (75%) immediately while refreshing in background;
    //    on failure, expiresAt is committed BEFORE invoking onRefresh so re-calling SWR inside onRefresh never loops!
    clock += ANTIGRAVITY_QUOTA_TTL_MS + 1_000;
    shouldFail = true;
    gate = createGate();

    let failNotifications = 0;
    const failNotified = createGate();
    const onFailRefresh = () => {
      failNotifications += 1;
      // Simulate server triggerRefresh -> getHubSnapshot -> getCachedAntigravityQuota(SWR)
      getCachedAntigravityQuota({
        ...baseOpts,
        staleWhileRevalidate: true,
        onRefresh: onFailRefresh,
      }).catch(() => undefined);
      failNotified.open();
    };

    const staleImmediate = await getCachedAntigravityQuota({
      ...baseOpts,
      staleWhileRevalidate: true,
      onRefresh: onFailRefresh,
    });
    expect(staleImmediate?.groups[0]?.buckets[0]?.remainingPercent).toBe(75);
    expect(runs).toBe(2);

    gate.open();
    await failNotified.promise;
    await Bun.sleep(20);
    // Must stay at 2 runs (ZERO infinite loop on failure!) and retain stale value during backoff.
    expect(runs).toBe(2);
    expect(failNotifications).toBe(1);

    // 3. Invalidation during an in-flight refresh prevents stale settlement from polluting cache
    clock += 31_000;
    shouldFail = false;
    fraction = 0.42;
    gate = createGate();
    let staleListenerCalled = false;

    const beforeInvalidate = await getCachedAntigravityQuota({
      ...baseOpts,
      staleWhileRevalidate: true,
      onRefresh: () => {
        staleListenerCalled = true;
      },
    });
    expect(beforeInvalidate?.groups[0]?.buckets[0]?.remainingPercent).toBe(75);
    expect(runs).toBe(3);

    invalidateAntigravityQuotaCache("test-swr-cache");
    gate.open();
    await Bun.sleep(20);
    expect(staleListenerCalled).toBe(false);

    // Cache remains cleared until next explicit read
    gate = createGate();
    const afterInvalidate = await getCachedAntigravityQuota({
      ...baseOpts,
      staleWhileRevalidate: true,
    });
    expect(afterInvalidate).toBeNull();
    expect(runs).toBe(4);
    gate.open();
    await Bun.sleep(10);
  });
});
