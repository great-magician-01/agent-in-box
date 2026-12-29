/**
 * Pure schedule arithmetic for task rules: five-field cron expressions
 * evaluated in an IANA timezone with deterministic DST handling.
 *
 * - Nonexistent local times (spring-forward gaps) are skipped.
 * - Ambiguous local times (fall-back folds) run once, at the earlier instant.
 * - Day-of-month and day-of-week follow Vixie cron: when both fields are
 *   restricted (neither starts with "*"), either may match; otherwise both
 *   must match (a wildcard field always matches).
 */

export class CronExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronExpressionError";
  }
}

export interface ParsedCronExpression {
  /** Five space-separated fields after macro expansion. */
  readonly expression: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 = Sunday ... 6 = Saturday. */
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

const CRON_MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  names?: Record<string, number>;
  /** Day-of-week accepts 7 as an alias for Sunday. */
  sevenIsSunday?: boolean;
}

function parseFieldValue(token: string, spec: FieldSpec): number {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new CronExpressionError(`${spec.label} field is empty`);
  }
  const named = spec.names?.[trimmed.toUpperCase()];
  const value = named ?? (/^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN);
  if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
    throw new CronExpressionError(
      `invalid ${spec.label} value "${token}" (expected ${spec.min}-${spec.max})`,
    );
  }
  return value;
}

function parseField(raw: string, spec: FieldSpec): number[] {
  if (!raw) throw new CronExpressionError(`${spec.label} field is empty`);
  const values = new Set<number>();
  const normalize = (value: number): number => (spec.sevenIsSunday && value === 7 ? 0 : value);
  for (const part of raw.split(",")) {
    if (!part) {
      throw new CronExpressionError(`invalid ${spec.label} list "${raw}"`);
    }
    const slash = part.split("/");
    if (slash.length > 2) {
      throw new CronExpressionError(`invalid ${spec.label} step "${part}"`);
    }
    const base = slash[0] ?? "";
    let step = 1;
    if (slash.length === 2) {
      const stepToken = slash[1] ?? "";
      if (!/^\d+$/.test(stepToken) || Number(stepToken) < 1) {
        throw new CronExpressionError(`invalid ${spec.label} step "${part}"`);
      }
      step = Number(stepToken);
    }
    let start: number;
    let end: number;
    if (base === "*") {
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) {
        throw new CronExpressionError(`invalid ${spec.label} range "${base}"`);
      }
      start = parseFieldValue(bounds[0] ?? "", spec);
      end = parseFieldValue(bounds[1] ?? "", spec);
      if (start > end) {
        throw new CronExpressionError(`invalid ${spec.label} range "${base}"`);
      }
    } else {
      start = parseFieldValue(base, spec);
      // Vixie cron treats "5/15" as "5-max/15"; a bare "5" is a single value.
      end = slash.length === 2 ? spec.max : start;
    }
    for (let value = start; value <= end; value += step) {
      values.add(normalize(value));
    }
  }
  return [...values].sort((left, right) => left - right);
}

const cronCache = new Map<string, ParsedCronExpression>();

/** Parses and validates a five-field cron expression (or @daily-style macro). */
export function parseCronExpression(expression: string): ParsedCronExpression {
  if (typeof expression !== "string") {
    throw new CronExpressionError("cron expression must be a string");
  }
  const trimmed = expression.trim();
  const cached = cronCache.get(trimmed);
  if (cached) return cached;
  if (!trimmed) throw new CronExpressionError("cron expression is empty");

  let expanded = trimmed;
  if (trimmed.startsWith("@")) {
    const macro = CRON_MACROS[trimmed.toLowerCase()];
    if (!macro) throw new CronExpressionError(`unknown cron macro "${trimmed}"`);
    expanded = macro;
  }
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronExpressionError(
      `cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseField(minuteRaw, { label: "minute", min: 0, max: 59 });
  const hours = parseField(hourRaw, { label: "hour", min: 0, max: 23 });
  const daysOfMonth = parseField(domRaw, { label: "day-of-month", min: 1, max: 31 });
  const months = parseField(monthRaw, { label: "month", min: 1, max: 12, names: MONTH_NAMES });
  const daysOfWeek = parseField(dowRaw, {
    label: "day-of-week",
    min: 0,
    max: 7,
    names: WEEKDAY_NAMES,
    sevenIsSunday: true,
  });

  const parsed: ParsedCronExpression = {
    expression: fields.join(" "),
    minutes,
    hours,
    daysOfMonth: new Set(daysOfMonth),
    months: new Set(months),
    daysOfWeek: new Set(daysOfWeek),
    // Vixie cron flags a field as unrestricted only when it starts with "*".
    domWildcard: domRaw.startsWith("*"),
    dowWildcard: dowRaw.startsWith("*"),
  };
  if (cronCache.size >= 64) {
    const oldest = cronCache.keys().next().value;
    if (oldest !== undefined) cronCache.delete(oldest);
  }
  cronCache.set(trimmed, parsed);
  return parsed;
}

/** Returns the canonical IANA name, or null when the value is not a valid zone. */
export function normalizeTimeZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100 || /^[+-]/.test(trimmed)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function isValidTimeZone(value: unknown): value is string {
  return normalizeTimeZone(value) !== null;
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
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

/** Offset of the zone at an instant: local wall clock interpreted as UTC minus instant. */
function zoneOffsetAt(instantMs: number, timeZone: string): number {
  const truncated = Math.trunc(instantMs / 1000) * 1000;
  const parts = zonedParts(truncated, timeZone);
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    truncated
  );
}

/**
 * All UTC instants showing the given local wall time, earliest first. Empty
 * means the wall time does not exist (DST gap); two entries mean it is
 * ambiguous (DST fold).
 */
function resolveWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number[] {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const dayMs = 86_400_000;
  const offsets = new Set<number>([
    zoneOffsetAt(wallAsUtc - dayMs, timeZone),
    zoneOffsetAt(wallAsUtc, timeZone),
    zoneOffsetAt(wallAsUtc + dayMs, timeZone),
  ]);
  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = wallAsUtc - offset;
    const local = zonedParts(candidate, timeZone);
    if (
      local.year === year &&
      local.month === month &&
      local.day === day &&
      local.hour === hour &&
      local.minute === minute &&
      local.second === 0
    ) {
      matches.push(candidate);
    }
  }
  matches.sort((left, right) => left - right);
  return matches.filter((value, index) => index === 0 || value !== matches[index - 1]);
}

function matchesDay(schedule: ParsedCronExpression, year: number, month: number, day: number) {
  if (!schedule.months.has(month)) return false;
  const domMatch = schedule.daysOfMonth.has(day);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dowMatch = schedule.daysOfWeek.has(weekday);
  if (schedule.domWildcard || schedule.dowWildcard) {
    return domMatch && dowMatch;
  }
  return domMatch || dowMatch;
}

function addCivilDays(
  year: number,
  month: number,
  day: number,
  delta: number,
): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** Long enough for a Feb 29 rule to cross an 8-year leap gap. */
const MAX_SCAN_DAYS = 366 * 9;

/**
 * First occurrence strictly after `after`. Returns null when the expression
 * cannot match within the scan horizon (for example February 30).
 */
export function nextCronOccurrence(
  schedule: ParsedCronExpression | string,
  timeZone: string,
  after: Date,
): Date | null {
  const parsed = typeof schedule === "string" ? parseCronExpression(schedule) : schedule;
  const zone = normalizeTimeZone(timeZone);
  if (!zone) throw new CronExpressionError(`invalid time zone "${String(timeZone)}"`);
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) throw new CronExpressionError("invalid reference time");
  let cursor: { year: number; month: number; day: number } = zonedParts(afterMs, zone);
  for (let scanned = 0; scanned < MAX_SCAN_DAYS; scanned += 1) {
    if (matchesDay(parsed, cursor.year, cursor.month, cursor.day)) {
      for (const hour of parsed.hours) {
        for (const minute of parsed.minutes) {
          const instants = resolveWallTime(
            cursor.year,
            cursor.month,
            cursor.day,
            hour,
            minute,
            zone,
          );
          // Ambiguous local times run once, at the earlier instant.
          const candidate = instants[0];
          if (candidate !== undefined && candidate > afterMs) {
            return new Date(candidate);
          }
        }
      }
    }
    cursor = addCivilDays(cursor.year, cursor.month, cursor.day, 1);
  }
  return null;
}

/**
 * Latest occurrence strictly before `before`. Returns null when the expression
 * cannot match within the scan horizon.
 */
export function previousCronOccurrence(
  schedule: ParsedCronExpression | string,
  timeZone: string,
  before: Date,
): Date | null {
  const parsed = typeof schedule === "string" ? parseCronExpression(schedule) : schedule;
  const zone = normalizeTimeZone(timeZone);
  if (!zone) throw new CronExpressionError(`invalid time zone "${String(timeZone)}"`);
  const beforeMs = before.getTime();
  if (!Number.isFinite(beforeMs)) throw new CronExpressionError("invalid reference time");
  let cursor: { year: number; month: number; day: number } = zonedParts(beforeMs - 1, zone);
  for (let scanned = 0; scanned < MAX_SCAN_DAYS; scanned += 1) {
    if (matchesDay(parsed, cursor.year, cursor.month, cursor.day)) {
      for (let hourIndex = parsed.hours.length - 1; hourIndex >= 0; hourIndex -= 1) {
        const hour = parsed.hours[hourIndex]!;
        for (let minuteIndex = parsed.minutes.length - 1; minuteIndex >= 0; minuteIndex -= 1) {
          const minute = parsed.minutes[minuteIndex]!;
          const instants = resolveWallTime(
            cursor.year,
            cursor.month,
            cursor.day,
            hour,
            minute,
            zone,
          );
          const candidate = instants[0];
          if (candidate !== undefined && candidate < beforeMs) {
            return new Date(candidate);
          }
        }
      }
    }
    cursor = addCivilDays(cursor.year, cursor.month, cursor.day, -1);
  }
  return null;
}

const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO-8601 instant that carries an explicit UTC designator or
 * numeric offset. Local date-times without an offset are rejected on purpose:
 * the caller must resolve the rule's timezone first.
 */
export function parseIsoInstant(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = ISO_INSTANT_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const zone = match[8] ?? "";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  if (zone !== "Z") {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms) : null;
}
