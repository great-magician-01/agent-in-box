import { describe, expect, it } from "vitest";
import {
  CronExpressionError,
  isValidTimeZone,
  nextCronOccurrence,
  normalizeTimeZone,
  parseCronExpression,
  parseIsoInstant,
  previousCronOccurrence,
} from "./schedule";

describe("cron expression parsing", () => {
  it("parses ranges, lists, steps, names and macros", () => {
    const parsed = parseCronExpression("*/15 9-17 1,15 JAN-MAR MON-FRI");
    expect(parsed.minutes).toEqual([0, 15, 30, 45]);
    expect(parsed.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...parsed.daysOfMonth]).toEqual([1, 15]);
    expect([...parsed.months]).toEqual([1, 2, 3]);
    expect([...parsed.daysOfWeek].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.domWildcard).toBe(false);
    expect(parseCronExpression("@daily").expression).toBe("0 0 * * *");
  });

  it("treats day-of-week 7 as Sunday", () => {
    expect([...parseCronExpression("0 0 * * 7").daysOfWeek]).toEqual([0]);
    expect([...parseCronExpression("0 0 * * 5-7").daysOfWeek].sort()).toEqual([0, 5, 6]);
  });

  it("rejects malformed expressions", () => {
    expect(() => parseCronExpression("")).toThrow(CronExpressionError);
    expect(() => parseCronExpression("* * * *")).toThrow(/5 fields/);
    expect(() => parseCronExpression("60 * * * *")).toThrow(/minute/);
    expect(() => parseCronExpression("0 24 * * *")).toThrow(/hour/);
    expect(() => parseCronExpression("0 0 0 * *")).toThrow(/day-of-month/);
    expect(() => parseCronExpression("0 0 * 13 *")).toThrow(/month/);
    expect(() => parseCronExpression("0 0 * * 8")).toThrow(/day-of-week/);
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(/step/);
    expect(() => parseCronExpression("5-1 * * * *")).toThrow(/range/);
    expect(() => parseCronExpression("@sometimes")).toThrow(/macro/);
  });

  it("validates and canonicalizes IANA time zones", () => {
    expect(normalizeTimeZone("Asia/Shanghai")).toBe("Asia/Shanghai");
    expect(normalizeTimeZone("utc")).toBe("UTC");
    expect(normalizeTimeZone("Mars/Olympus")).toBeNull();
    expect(normalizeTimeZone("+08:00")).toBeNull();
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
  });
});

describe("nextCronOccurrence", () => {
  it("evaluates cron wall time in the rule timezone", () => {
    const next = nextCronOccurrence("0 9 * * *", "Asia/Shanghai", new Date("2026-12-29T00:30:00Z"));
    expect(next?.toISOString()).toBe("2026-12-29T01:00:00.000Z");
  });

  it("returns the next matching weekday in UTC", () => {
    // 2026-01-01 is a Thursday.
    expect(
      nextCronOccurrence("0 9 * * 1-5", "UTC", new Date("2026-01-01T10:00:00Z"))?.toISOString(),
    ).toBe("2026-01-02T09:00:00.000Z");
    expect(
      nextCronOccurrence("0 9 * * 1-5", "UTC", new Date("2026-01-02T09:00:00Z"))?.toISOString(),
    ).toBe("2026-01-05T09:00:00.000Z");
  });

  it("uses Vixie OR semantics when both day-of-month and day-of-week are restricted", () => {
    // 2026-01-02 is a Friday, 2026-01-13 is a Tuesday.
    expect(
      nextCronOccurrence("0 0 13 * 5", "UTC", new Date("2026-01-01T00:00:00Z"))?.toISOString(),
    ).toBe("2026-01-02T00:00:00.000Z");
    expect(
      nextCronOccurrence("0 0 13 * 5", "UTC", new Date("2026-01-03T00:00:00Z"))?.toISOString(),
    ).toBe("2026-01-09T00:00:00.000Z");
    expect(
      nextCronOccurrence("0 0 13 * *", "UTC", new Date("2026-01-03T00:00:00Z"))?.toISOString(),
    ).toBe("2026-01-13T00:00:00.000Z");
  });

  it("skips a nonexistent local time on spring-forward DST", () => {
    // 2026-03-08 02:30 does not exist in America/New_York.
    const next = nextCronOccurrence(
      "30 2 * * *",
      "America/New_York",
      new Date("2026-03-07T12:00:00Z"),
    );
    expect(next?.toISOString()).toBe("2026-03-09T06:30:00.000Z");
  });

  it("runs an ambiguous fall-back local time once at the earlier instant", () => {
    // 2026-11-01 01:30 occurs twice in America/New_York: 05:30Z (EDT) and 06:30Z (EST).
    const first = nextCronOccurrence(
      "30 1 * * *",
      "America/New_York",
      new Date("2026-10-31T12:00:00Z"),
    );
    expect(first?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    // Between the two 01:30 instants, the repeated wall time must not fire again.
    const afterFirst = nextCronOccurrence(
      "30 1 * * *",
      "America/New_York",
      new Date("2026-11-01T06:00:00Z"),
    );
    expect(afterFirst?.toISOString()).toBe("2026-11-02T06:30:00.000Z");
  });

  it("crosses year and leap-day boundaries", () => {
    expect(
      nextCronOccurrence("0 0 29 2 *", "UTC", new Date("2026-03-01T00:00:00Z"))?.toISOString(),
    ).toBe("2028-02-29T00:00:00.000Z");
    expect(
      nextCronOccurrence("0 0 29 2 *", "UTC", new Date("2096-03-01T00:00:00Z"))?.toISOString(),
    ).toBe("2104-02-29T00:00:00.000Z");
  });

  it("returns null for an impossible calendar date", () => {
    expect(nextCronOccurrence("0 0 31 2 *", "UTC", new Date("2026-01-01T00:00:00Z"))).toBeNull();
  });
});

describe("previousCronOccurrence", () => {
  it("finds the latest occurrence strictly before the reference time", () => {
    expect(
      previousCronOccurrence(
        "0 9 * * *",
        "Asia/Shanghai",
        new Date("2026-12-29T02:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-29T01:00:00.000Z");
    expect(
      previousCronOccurrence(
        "0 9 * * *",
        "Asia/Shanghai",
        new Date("2026-12-29T01:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-28T01:00:00.000Z");
  });

  it("skips the fall-back fold's second instant consistently with next", () => {
    const afterFold = previousCronOccurrence(
      "30 1 * * *",
      "America/New_York",
      new Date("2026-11-01T06:00:00Z"),
    );
    expect(afterFold?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    const nextDay = previousCronOccurrence(
      "30 1 * * *",
      "America/New_York",
      new Date("2026-11-02T00:00:00Z"),
    );
    expect(nextDay?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
  });
});

describe("parseIsoInstant", () => {
  it("accepts instants with an explicit offset and normalizes to UTC", () => {
    expect(parseIsoInstant("2026-12-30T09:00:00+08:00")?.toISOString()).toBe(
      "2026-12-30T01:00:00.000Z",
    );
    expect(parseIsoInstant("2026-12-30T01:00Z")?.toISOString()).toBe("2026-12-30T01:00:00.000Z");
  });

  it("rejects local date-times without an offset and invalid calendar dates", () => {
    expect(parseIsoInstant("2026-12-30T09:00:00")).toBeNull();
    expect(parseIsoInstant("2026-02-30T09:00:00Z")).toBeNull();
    expect(parseIsoInstant("2026-12-30T25:00:00Z")).toBeNull();
    expect(parseIsoInstant("not-a-date")).toBeNull();
    expect(parseIsoInstant(123)).toBeNull();
  });
});
