import { HttpError } from "./http.ts";

export type AiUsageLimit = {
  operation: string;
  burstLimit: number;
  dailyLimit: number;
  windowSeconds?: number;
};

type AiUsageResult = {
  allowed?: boolean;
  reason?: string | null;
  retry_after_seconds?: number;
  burst_remaining?: number;
  daily_remaining?: number;
};

export async function enforceAiUsageLimit(
  serviceClient: any,
  userId: string,
  limit: AiUsageLimit,
): Promise<AiUsageResult> {
  const { data, error } = await serviceClient.rpc(
    "consume_ai_operation_quota",
    {
      p_user_id: userId,
      p_operation: limit.operation,
      p_burst_limit: limit.burstLimit,
      p_daily_limit: limit.dailyLimit,
      p_window_seconds: limit.windowSeconds ?? 60,
    },
  );

  if (error) {
    throw new HttpError(
      503,
      "AI usage controls are unavailable; no model request was sent.",
      error,
    );
  }

  const result = data && typeof data === "object" ? data as AiUsageResult : {};
  if (result.allowed !== true) {
    const retryAfter = Math.max(
      1,
      Number(result.retry_after_seconds) || 60,
    );
    throw new HttpError(
      429,
      result.reason === "daily_limit"
        ? "Daily AI usage limit reached. Try again tomorrow."
        : "AI requests are arriving too quickly. Wait briefly and try again.",
      {
        retry_after_seconds: retryAfter,
        burst_remaining: Number(result.burst_remaining) || 0,
        daily_remaining: Number(result.daily_remaining) || 0,
      },
    );
  }

  return result;
}
