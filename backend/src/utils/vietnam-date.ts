export const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Returns the current calendar date (YYYY-MM-DD) in Vietnam time (UTC+7, fixed offset).
 */
export function getVietnamTodayDateString(now: Date = new Date()): string {
  return new Date(now.getTime() + VIETNAM_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Converts a Vietnam calendar date (YYYY-MM-DD, UTC+7) into a half-open UTC DATETIME2(3)
 * boundary [startUtc, endUtcExclusive) matching SQL Server SYSUTCDATETIME() timestamps.
 *
 * Example: "2026-11-30" (00:00:00.000+07:00 .. 23:59:59.999+07:00)
 *   -> startUtc:        "2026-11-29T17:00:00.000"
 *   -> endUtcExclusive: "2026-11-30T17:00:00.000"
 */
export function getVietnamDateUtcBounds(isoDate: string): {
  startUtc: string;
  endUtcExclusive: string;
} {
  if (!ISO_DATE_RE.test(isoDate)) {
    throw new Error(`Invalid Vietnam ISO date: ${isoDate}`);
  }
  const midnightUtcMs = Date.parse(`${isoDate}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtcMs) || !new Date(midnightUtcMs).toISOString().startsWith(isoDate)) {
    throw new Error(`Invalid calendar date: ${isoDate}`);
  }
  const startMs = midnightUtcMs - VIETNAM_UTC_OFFSET_MS;
  const endMs = startMs + DAY_MS;
  return {
    startUtc: new Date(startMs).toISOString().slice(0, 23),
    endUtcExclusive: new Date(endMs).toISOString().slice(0, 23),
  };
}

