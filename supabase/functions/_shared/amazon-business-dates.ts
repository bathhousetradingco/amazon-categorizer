const AMAZON_REPORT_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const AMAZON_BUSINESS_MAX_REPORT_DAYS = 366;

export function toAmazonBusinessReportDateTime(
  value: string | Date,
  boundary: "start" | "end",
  now = new Date(),
): string {
  const dateOnly = toIsoDate(value);
  if (!dateOnly) return "";
  if (boundary === "start") return `${dateOnly}T00:00:00Z`;

  const requestedEnd = new Date(`${dateOnly}T23:59:59Z`);
  const safeNow = new Date(now.getTime() - AMAZON_REPORT_CLOCK_SKEW_MS);
  const end = requestedEnd.getTime() > safeNow.getTime()
    ? safeNow
    : requestedEnd;
  return toSecondPrecisionIso(end);
}

export function toIsoDate(value: string | Date): string {
  const date = value instanceof Date
    ? value
    : new Date(`${String(value || "").slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

export function daysAgo(days: number, now = new Date()): Date {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - days);
  return date;
}

export function startOfUtcBookYear(value = new Date()): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), 0, 1));
}

export function capAmazonBusinessReportStart(
  requestedStartDateTime: string,
  orderEndDateTime: string,
  maxDays = AMAZON_BUSINESS_MAX_REPORT_DAYS,
): { startDateTime: string; capped: boolean } {
  if (!Number.isSafeInteger(maxDays) || maxDays <= 0) {
    throw new TypeError("maxDays must be a positive safe integer");
  }

  const requestedStart = new Date(requestedStartDateTime);
  const endDateOnly = toIsoDate(orderEndDateTime);
  if (
    Number.isNaN(requestedStart.getTime()) ||
    !endDateOnly
  ) {
    return { startDateTime: requestedStartDateTime, capped: false };
  }

  const earliestDate = new Date(`${endDateOnly}T00:00:00Z`);
  earliestDate.setUTCDate(earliestDate.getUTCDate() - (maxDays - 1));
  if (requestedStart.getTime() >= earliestDate.getTime()) {
    return { startDateTime: requestedStartDateTime, capped: false };
  }

  return {
    startDateTime: `${toIsoDate(earliestDate)}T00:00:00Z`,
    capped: true,
  };
}

function toSecondPrecisionIso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
