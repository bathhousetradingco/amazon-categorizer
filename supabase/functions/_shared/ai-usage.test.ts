import { assertEquals, assertRejects } from "jsr:@std/assert";
import { enforceAiUsageLimit } from "./ai-usage.ts";
import { HttpError } from "./http.ts";

Deno.test("AI usage guard sends bounded service-only quota inputs", async () => {
  let payload: Record<string, unknown> | null = null;
  const client = {
    rpc(_name: string, value: Record<string, unknown>) {
      payload = value;
      return Promise.resolve({
        data: {
          allowed: true,
          burst_remaining: 3,
          daily_remaining: 40,
        },
        error: null,
      });
    },
  };

  const result = await enforceAiUsageLimit(client, "user-1", {
    operation: "ask-ai",
    burstLimit: 12,
    dailyLimit: 200,
  });

  assertEquals(payload, {
    p_user_id: "user-1",
    p_operation: "ask-ai",
    p_burst_limit: 12,
    p_daily_limit: 200,
    p_window_seconds: 60,
  });
  assertEquals(result.allowed, true);
});

Deno.test("AI usage guard fails closed when quota storage is unavailable", async () => {
  const client = {
    rpc() {
      return Promise.resolve({
        data: null,
        error: { message: "missing migration" },
      });
    },
  };

  const error = await assertRejects(
    () =>
      enforceAiUsageLimit(client, "user-1", {
        operation: "analyze-receipt",
        burstLimit: 6,
        dailyLimit: 100,
      }),
    HttpError,
  );
  assertEquals(error.status, 503);
});

Deno.test("AI usage guard returns an explicit retryable rate limit", async () => {
  const client = {
    rpc() {
      return Promise.resolve({
        data: {
          allowed: false,
          reason: "burst_limit",
          retry_after_seconds: 17,
        },
        error: null,
      });
    },
  };

  const error = await assertRejects(
    () =>
      enforceAiUsageLimit(client, "user-1", {
        operation: "ask-ai",
        burstLimit: 12,
        dailyLimit: 200,
      }),
    HttpError,
  );
  assertEquals(error.status, 429);
  assertEquals(error.details, {
    retry_after_seconds: 17,
    burst_remaining: 0,
    daily_remaining: 0,
  });
});
