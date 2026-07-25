import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { syncPlaidTransactionsForAccount } from "../_shared/plaid-sync.ts";
import {
  PlaidWebhookVerificationError,
  verifyPlaidWebhook,
} from "../_shared/plaid-webhook.ts";
import { HttpError, readRequestTextWithLimit } from "../_shared/http.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PLAID_CLIENT_ID = Deno.env.get("PLAID_CLIENT_ID")!;
const PLAID_SECRET = Deno.env.get("PLAID_SECRET")!;
const PLAID_ENV = Deno.env.get("PLAID_ENV") || "sandbox";
const MAX_PLAID_WEBHOOK_BODY_BYTES = 256 * 1024;

const PLAID_BASE = PLAID_ENV === "production"
  ? "https://production.plaid.com"
  : "https://sandbox.plaid.com";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: corsHeaders,
    });
  }

  let rawBody: string;
  try {
    rawBody = await readRequestTextWithLimit(
      req,
      MAX_PLAID_WEBHOOK_BODY_BYTES,
    );
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 400;
    return new Response(
      JSON.stringify({
        success: false,
        retryable: false,
        error: error instanceof Error
          ? error.message
          : "Unable to read webhook body",
      }),
      {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  try {
    await verifyPlaidWebhook({
      signedJwt: req.headers.get("Plaid-Verification") || "",
      rawBody,
      plaidBase: PLAID_BASE,
      plaidClientId: PLAID_CLIENT_ID,
      plaidSecret: PLAID_SECRET,
    });
  } catch (error: any) {
    const retryable = error instanceof PlaidWebhookVerificationError &&
      error.retryable;
    console.error("❌ Plaid webhook verification failed", {
      retryable,
      error: error?.message || "Webhook verification failed",
    });
    return new Response(
      JSON.stringify({
        success: false,
        retryable,
        error: error?.message || "Webhook verification failed",
      }),
      {
        status: retryable ? 503 : 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }

  try {
    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return new Response(
        JSON.stringify({
          success: false,
          retryable: false,
          error: "Invalid webhook JSON",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const webhookType = body?.webhook_type;
    const webhookCode = body?.webhook_code;
    const itemId = body?.item_id;
    console.log("📩 PLAID WEBHOOK", {
      webhook_type: webhookType,
      webhook_code: webhookCode,
      item_id: itemId,
    });

    if (!itemId) {
      console.error("⚠️ Missing item_id in webhook payload");
      return new Response("ok", { headers: corsHeaders });
    }

    // The service-role client is intentionally created only after Plaid's
    // signature, issued-at time, and exact raw-body hash are verified.
    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE);

    const { data: plaidAccount, error: accountError } = await supabase
      .from("plaid_accounts")
      .select("id, user_id, item_id, access_token, cursor")
      .eq("item_id", itemId)
      .limit(1)
      .maybeSingle();

    if (accountError) {
      console.error("❌ Unable to resolve plaid account for webhook", {
        item_id: itemId,
        error: accountError,
      });
      return new Response(
        JSON.stringify({
          success: false,
          retryable: true,
          error: "Unable to resolve Plaid account",
        }),
        {
          status: 503,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (!plaidAccount?.access_token) {
      console.error("❌ Plaid account is not configured for webhook sync", {
        item_id: itemId,
      });
      return new Response("ok", { headers: corsHeaders });
    }

    if (!plaidAccount.user_id) {
      console.error("❌ Skipping webhook sync due to missing user_id", {
        item_id: itemId,
        plaid_account_id: plaidAccount.id,
      });
      return new Response("ok", { headers: corsHeaders });
    }

    if (
      webhookType === "TRANSACTIONS" &&
      [
        // /transactions/sync webhook
        "SYNC_UPDATES_AVAILABLE",
        // legacy /transactions/get webhooks (kept for compatibility)
        "INITIAL_UPDATE",
        "HISTORICAL_UPDATE",
        "DEFAULT_UPDATE",
      ].includes(webhookCode)
    ) {
      const result = await syncPlaidTransactionsForAccount({
        plaidBase: PLAID_BASE,
        plaidClientId: PLAID_CLIENT_ID,
        plaidSecret: PLAID_SECRET,
        supabase,
        account: plaidAccount,
      });

      console.log("✅ Webhook sync complete", {
        item_id: itemId,
        upserted: result.upserted,
        removed: result.removed,
        receipts_matched: result.receiptsMatched,
      });

      const processingErrors = result.errors.filter((error) =>
        ["plaid_sync", "upsert", "delete", "cursor_update"].includes(
          error.phase,
        )
      );
      if (processingErrors.length) {
        const retryable = processingErrors.some((error) => error.retryable);
        console.error("❌ Webhook transaction sync was incomplete", {
          item_id: itemId,
          retryable,
          errors: processingErrors,
        });
        return new Response(
          JSON.stringify({
            success: false,
            retryable,
            errors: processingErrors,
          }),
          {
            // Retry storage, timeout, rate-limit, and upstream server failures.
            // A non-retryable Plaid client error is acknowledged to avoid a
            // retry storm and remains visible in logs.
            status: retryable ? 503 : 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      if (result.errors.length) {
        console.warn("⚠️ Webhook sync completed with receipt-match warnings", {
          item_id: itemId,
          errors: result.errors,
        });
      }
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err: any) {
    console.error("❌ Plaid webhook handler error", err);

    return new Response(
      JSON.stringify({
        success: false,
        retryable: true,
        error: err?.message || "Webhook failed",
      }),
      {
        status: 503,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
});
