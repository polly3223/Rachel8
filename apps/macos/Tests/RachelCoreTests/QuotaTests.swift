import Foundation
import Testing

@testable import RachelCore

@Suite struct QuotaTests {
    private let gemini = QuotaGroup(
        name: "Gemini Models",
        buckets: [
            QuotaBucket(id: "w", name: "Weekly Limit Remaining", window: "weekly", remainingPercent: 46, resetAt: nil),
            QuotaBucket(id: "m", name: "Monthly", window: "30d", remainingPercent: 80, resetAt: nil),
            QuotaBucket(id: "h", name: "Five Hour Limit Remaining", window: "5h", remainingPercent: 95, resetAt: nil),
        ])
    private let thirdParty = QuotaGroup(name: "Claude and GPT models", buckets: [])

    @Test func onlyTheGroupOfTheModelInUseIsActive() {
        let quota = EngineQuota(groups: [gemini, thirdParty], fetchedAt: nil)
        #expect(quota.activeGroup(for: "gemini-pro") == gemini)
        #expect(quota.activeGroup(for: "Claude-Opus") == thirdParty)
        #expect(quota.activeGroup(for: "gpt-large") == thirdParty)
        #expect(quota.activeGroup(for: "something-else") == gemini)
        // Without a match the first group is better than nothing.
        #expect(EngineQuota(groups: [thirdParty], fetchedAt: nil).activeGroup(for: "gemini-pro") == thirdParty)
        #expect(EngineQuota(groups: [], fetchedAt: nil).activeGroup(for: "gemini-pro") == nil)
    }

    @Test func bucketsAreShortAndOrdered() {
        #expect(gemini.shortName == "Gemini")
        #expect(thirdParty.shortName == "Claude and GPT")
        #expect(gemini.orderedBuckets.map(\.label) == ["5-hour", "Weekly", "Monthly"])
    }

    @Test(arguments: [
        (24_170, 100_000, "24.2k left"), (24_000, 100_000, "24k left"), (1_000, 100_000, "1k left"),
        (999, 100_000, "999 left"), (-5, 100_000, "0 left"), (10, 0, "Credits"),
    ]) func voiceCharactersAreCompact(remaining: Int, limit: Int, expected: String) {
        #expect(voice(remaining: remaining, limit: limit).compactLeft == expected)
    }

    @Test func voicePercentComesFromTheCharacters() {
        #expect(voice(remaining: 25, limit: 100).remainingPercent == 25)
        #expect(voice(remaining: 25, limit: 0).remainingPercent == 0)
    }

    @Test(arguments: [
        (0.0, QuotaLevel.critical), (10, .critical), (10.1, .low), (30, .low), (30.1, .ok), (100, .ok),
    ]) func levelsUseTheSameLimitsAsTheHub(percent: Double, expected: QuotaLevel) {
        #expect(QuotaLevel(remainingPercent: percent) == expected)
    }

    @Test func resetsNameTheExactMoment() throws {
        let rome = try #require(TimeZone(identifier: "Europe/Rome"))
        func text(_ iso: String, now: String = "2026-12-23T11:00:00+01:00") throws -> String? {
            let parse = Date.ISO8601FormatStyle()
            let at = Int(try parse.parse(iso).timeIntervalSince1970 * 1_000)
            return QuotaReset.text(at: at, now: try parse.parse(now), timeZone: rome)
        }
        #expect(try text("2026-12-23T13:15:00+01:00") == "Resets today 13:15")
        #expect(try text("2026-12-24T08:00:00+01:00") == "Resets tomorrow 08:00")
        #expect(try text("2026-12-26T15:00:00+01:00") == "Resets Dec 26, 15:00")
        // The day changes at local midnight, also across the night when the clocks change.
        #expect(try text("2026-12-22T23:30:00Z") == "Resets today 00:30")
        #expect(
            try text("2026-10-25T23:30:00+01:00", now: "2026-10-24T23:45:00+02:00") == "Resets tomorrow 23:30")
        #expect(QuotaReset.text(at: nil) == nil)
        #expect(QuotaReset.text(at: 0) == nil)
    }

    private func voice(remaining: Int, limit: Int) -> VoiceQuota {
        VoiceQuota(
            tier: "creator", status: "active", used: 0, limit: limit, remaining: remaining, percentUsed: 0,
            nextResetAt: nil, canExtend: false)
    }
}
