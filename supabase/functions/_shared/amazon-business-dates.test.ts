import { assertEquals } from "jsr:@std/assert";
import {
  capAmazonBusinessReportStart,
  daysAgo,
  startOfUtcBookYear,
  toAmazonBusinessReportDateTime,
  toIsoDate,
} from "./amazon-business-dates.ts";

Deno.test("toAmazonBusinessReportDateTime keeps past end dates at end of day", () => {
  assertEquals(
    toAmazonBusinessReportDateTime(
      "2026-04-20",
      "end",
      new Date("2026-04-21T13:45:00Z"),
    ),
    "2026-04-20T23:59:59Z",
  );
});

Deno.test("toAmazonBusinessReportDateTime clamps current-day end dates before now", () => {
  assertEquals(
    toAmazonBusinessReportDateTime(
      "2026-04-21",
      "end",
      new Date("2026-04-21T13:45:00Z"),
    ),
    "2026-04-21T13:40:00Z",
  );
});

Deno.test("toAmazonBusinessReportDateTime writes start dates at midnight", () => {
  assertEquals(
    toAmazonBusinessReportDateTime(
      "2026-04-21",
      "start",
      new Date("2026-04-21T13:45:00Z"),
    ),
    "2026-04-21T00:00:00Z",
  );
});

Deno.test("daysAgo uses UTC calendar dates", () => {
  assertEquals(
    toIsoDate(daysAgo(120, new Date("2026-04-21T13:45:00Z"))),
    "2025-12-22",
  );
});

Deno.test("startOfUtcBookYear begins on January 1 UTC", () => {
  assertEquals(
    startOfUtcBookYear(new Date("2026-07-25T23:59:00-05:00")).toISOString(),
    "2026-01-01T00:00:00.000Z",
  );
});

Deno.test("Amazon report start keeps a bounded explicit range", () => {
  assertEquals(
    capAmazonBusinessReportStart(
      "2026-01-01T00:00:00Z",
      "2026-07-25T12:00:00Z",
    ),
    {
      startDateTime: "2026-01-01T00:00:00Z",
      capped: false,
    },
  );
});

Deno.test("Amazon report start caps history to 366 inclusive UTC dates", () => {
  assertEquals(
    capAmazonBusinessReportStart(
      "2024-01-01T00:00:00Z",
      "2026-07-25T12:00:00Z",
    ),
    {
      startDateTime: "2025-07-25T00:00:00Z",
      capped: true,
    },
  );
});
