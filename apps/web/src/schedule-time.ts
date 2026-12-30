/** Browser-side wall-time helpers for the rule editor (IANA timezones, DST-aware). */

export const COMMON_TIME_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Kolkata",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Australia/Sydney",
] as const;

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function normalizeTimeZone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100 || /^[+-]/.test(trimmed)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function supportedTimeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    const zones = intl.supportedValuesOf?.("timeZone");
    if (zones && zones.length > 0) return zones;
  } catch {
    // Older runtimes fall back to the common list.
  }
  return [...COMMON_TIME_ZONES];
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function zonedParts(instantMs: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const result: ZonedParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of parts) {
    if (part.type === "year") result.year = Number(part.value);
    else if (part.type === "month") result.month = Number(part.value);
    else if (part.type === "day") result.day = Number(part.value);
    else if (part.type === "hour") result.hour = Number(part.value);
    else if (part.type === "minute") result.minute = Number(part.value);
    else if (part.type === "second") result.second = Number(part.value);
  }
  return result;
}

function zoneOffsetAt(instantMs: number, timeZone: string): number {
  const truncated = Math.trunc(instantMs / 1000) * 1000;
  const parts = zonedParts(truncated, timeZone);
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    truncated
  );
}

const LOCAL_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Converts a datetime-local wall time in the given IANA timezone to a UTC ISO
 * instant. Returns the earlier instant for ambiguous fall-back times and null
 * when the wall time does not exist (spring-forward gap) or input is invalid.
 */
export function wallTimeToIso(local: string, timeZone: string): string | null {
  const zone = normalizeTimeZone(timeZone);
  if (!zone) return null;
  const match = LOCAL_INPUT_RE.exec(local.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const dayMs = 86_400_000;
  const offsets = new Set<number>([
    zoneOffsetAt(wallAsUtc - dayMs, zone),
    zoneOffsetAt(wallAsUtc, zone),
    zoneOffsetAt(wallAsUtc + dayMs, zone),
  ]);
  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = wallAsUtc - offset;
    const parts = zonedParts(candidate, zone);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      matches.push(candidate);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((left, right) => left - right);
  return new Date(matches[0]!).toISOString();
}

/** Formats an instant as datetime-local value ("YYYY-MM-DDTHH:mm") in the zone. */
export function toWallTimeInput(date: Date, timeZone: string): string {
  const zone = normalizeTimeZone(timeZone) ?? "UTC";
  const parts = zonedParts(date.getTime(), zone);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** Displays a UTC ISO instant in the rule timezone (falls back to the raw value). */
export function formatInTimeZone(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const zone = normalizeTimeZone(timeZone);
  if (!zone) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return iso;
  }
}
