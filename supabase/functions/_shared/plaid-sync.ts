import { fetchWithTimeout } from "./fetch.ts";
import { matchPendingReceiptsForUser } from "./pending-receipts.ts";

type SyncAccount = {
  id: string;
  user_id: string | null;
  item_id: string;
  access_token: string;
  cursor: string | null;
};

type SyncResult = {
  upserted: number;
  removed: number;
  receiptsMatched: number;
  finalCursor: string | null;
  errors: Array<{
    phase:
      | "plaid_sync"
      | "upsert"
      | "delete"
      | "cursor_update"
      | "pending_receipts_select"
      | "pending_receipts_limit"
      | "transactions_select"
      | "transaction_update"
      | "pending_receipt_update";
    message: string;
    retryable?: boolean;
  }>;
};

type SyncContext = {
  plaidBase: string;
  plaidClientId: string;
  plaidSecret: string;
  supabase: any;
  account: SyncAccount;
  amazonBusinessSupersedePlaidMode?: string;
  legacyBroadAmazonSupersedeEnabled?: boolean;
  fetcher?: typeof fetchWithTimeout;
};

const MAX_SYNC_MUTATION_RESTARTS = 3;

function normalizeText(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function normalizePlaidCategory(value: unknown): string {
  return normalizeText(value).replace(/[_-]+/g, " ");
}

function isExcludedPlaidTransaction(transaction: any): boolean {
  const amount = Number(transaction?.amount);
  if (!Number.isFinite(amount)) return true;

  // Only keep debit/outflow transactions.
  if (amount <= 0) return true;

  const topCategory =
    normalizePlaidCategory(transaction?.personal_finance_category?.primary) ||
    normalizePlaidCategory(transaction?.category?.[0]);
  const detailCategory =
    normalizePlaidCategory(transaction?.personal_finance_category?.detailed) ||
    normalizePlaidCategory(transaction?.category?.[1]);
  const name = normalizeText(transaction?.name);
  const merchant = normalizeText(transaction?.merchant_name);
  const combined = `${name} ${merchant}`.trim();

  if (
    topCategory.includes("transfer") ||
    topCategory.includes("loan") ||
    detailCategory.includes("transfer") ||
    detailCategory.includes("loan") ||
    detailCategory.includes("credit card payment")
  ) {
    return true;
  }

  const excludedPatterns = [
    "transfer",
    "payment thank you",
    "credit card payment",
    "autopay",
    "ach payment",
    "online payment",
    "mobile banking transfer",
    "internet banking transfer",
    "electronic withdrawal",
  ];

  return excludedPatterns.some((pattern) => combined.includes(pattern));
}

function shouldIncludePlaidTransaction(
  transaction: any,
  amazonBusinessSupersedesPlaid: boolean,
): boolean {
  return !isExcludedPlaidTransaction(transaction) &&
    !(amazonBusinessSupersedesPlaid &&
      isLikelyAmazonPlaidTransaction(transaction));
}

function isLikelyAmazonPlaidTransaction(transaction: any): boolean {
  const name = normalizeText(transaction?.name);
  const merchant = normalizeText(transaction?.merchant_name);
  return `${name} ${merchant}`.includes("amazon");
}

function toTransactionRow(transaction: any, account: SyncAccount) {
  // Do not sync Plaid's category into the app category field; that field is user-reviewed accounting state.
  return {
    user_id: account.user_id,
    item_id: account.item_id,
    plaid_transaction_id: transaction.transaction_id,
    date: transaction.date,
    amount: transaction.amount,
    name: transaction.name,
    merchant_name: transaction.merchant_name,
    pending: transaction.pending,
  };
}

function plaidErrorSummary(payload: any) {
  const source = payload?.error && typeof payload.error === "object"
    ? payload.error
    : payload;
  return {
    error_type: source?.error_type || null,
    error_code: source?.error_code || null,
    error_message: source?.error_message || source?.display_message || null,
    request_id: source?.request_id || payload?.request_id || null,
  };
}

export async function syncPlaidTransactionsForAccount(
  context: SyncContext,
): Promise<SyncResult> {
  const { plaidBase, plaidClientId, plaidSecret, supabase, account } = context;
  const syncFetch = context.fetcher ?? fetchWithTimeout;

  if (!account.user_id) {
    console.error("❌ Cannot sync Plaid transactions without user_id", {
      item_id: account.item_id,
      account_id: account.id,
    });

    return {
      upserted: 0,
      removed: 0,
      receiptsMatched: 0,
      finalCursor: account.cursor,
      errors: [],
    };
  }

  const originalCursor = account.cursor;
  let finalCursor = originalCursor;
  const upsertedTransactionIds = new Set<string>();
  let totalRemoved = 0;
  const errors: SyncResult["errors"] = [];
  const persistedCursorResult = await loadPersistedPlaidCursor(
    supabase,
    account,
  );
  if (persistedCursorResult.error) {
    errors.push({
      phase: "cursor_update",
      message: persistedCursorResult.error,
      retryable: true,
    });
    return {
      upserted: 0,
      removed: 0,
      receiptsMatched: 0,
      finalCursor,
      errors,
    };
  }
  const expectedPersistedCursor = persistedCursorResult.cursor;
  // Amazon reconciliation is matched-only. Legacy "all" configuration must
  // never discard every Amazon-looking bank charge: unmatched Amazon lines may
  // be staged until one of these charges can be paired on a later Amazon sync.
  const amazonBusinessSupersedesPlaid = false;

  let sequenceComplete = false;
  let terminalCursor = originalCursor;
  let mutationRestarts = 0;

  syncAttempts:
  while (!sequenceComplete) {
    let hasMore = true;
    let requestCursor = originalCursor;

    while (hasMore) {
      let plaidRes: Response;
      let plaidData: any;
      try {
        plaidRes = await syncFetch(`${plaidBase}/transactions/sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: plaidClientId,
            secret: plaidSecret,
            access_token: account.access_token,
            cursor: requestCursor,
          }),
        });
        plaidData = await plaidRes.json();
      } catch (error: any) {
        const message = error?.message || "Plaid sync request failed";
        console.error("❌ Plaid sync request failed", {
          item_id: account.item_id,
          error: message,
        });
        errors.push({
          phase: "plaid_sync",
          message,
          retryable: true,
        });
        break syncAttempts;
      }

      if (!plaidRes.ok || plaidData.error) {
        const summary = plaidErrorSummary(plaidData);
        if (
          summary.error_code ===
            "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" &&
          mutationRestarts < MAX_SYNC_MUTATION_RESTARTS
        ) {
          mutationRestarts += 1;
          console.warn(
            "Plaid transaction history mutated during pagination; restarting from the original cursor",
            {
              item_id: account.item_id,
              restart: mutationRestarts,
            },
          );
          continue syncAttempts;
        }

        const message = JSON.stringify(summary);
        console.error("❌ Plaid sync failed", {
          item_id: account.item_id,
          status: plaidRes.status,
          plaid_error: summary,
        });
        errors.push({
          phase: "plaid_sync",
          message,
          retryable: summary.error_code ===
              "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" ||
            plaidRes.status === 429 ||
            plaidRes.status >= 500,
        });
        break syncAttempts;
      }

      const added = Array.isArray(plaidData.added) ? plaidData.added : [];
      const modified = Array.isArray(plaidData.modified)
        ? plaidData.modified
        : [];
      const explicitRemovedIds = (plaidData.removed ?? [])
        .map((removed: any) => String(removed?.transaction_id || "").trim())
        .filter(Boolean);
      const excludedModifiedIds = modified
        .filter((transaction: any) =>
          !shouldIncludePlaidTransaction(
            transaction,
            amazonBusinessSupersedesPlaid,
          )
        )
        .map((transaction: any) =>
          String(transaction?.transaction_id || "").trim()
        )
        .filter(Boolean);
      const excludedIdSet = new Set([
        ...explicitRemovedIds,
        ...excludedModifiedIds,
      ]);
      const includedById = new Map<string, any>();

      for (const transaction of [...added, ...modified]) {
        const transactionId = String(
          transaction?.transaction_id || "",
        ).trim();
        if (
          !transactionId ||
          excludedIdSet.has(transactionId) ||
          !shouldIncludePlaidTransaction(
            transaction,
            amazonBusinessSupersedesPlaid,
          )
        ) {
          continue;
        }
        includedById.set(transactionId, transaction);
      }

      const includedIds = [...includedById.keys()];
      const excludedIds = [...excludedIdSet];
      const rows = [...includedById.values()]
        .map((transaction: any) => toTransactionRow(transaction, account))
        .filter((row: any) => !!row.user_id && !!row.plaid_transaction_id);

      if (includedIds.length > 0 || excludedIds.length > 0) {
        const { data: visibilityResult, error: visibilityError } =
          await supabase.rpc("reconcile_plaid_transaction_visibility", {
            p_user_id: account.user_id,
            p_item_id: account.item_id,
            p_included_plaid_transaction_ids: includedIds,
            p_excluded_plaid_transaction_ids: excludedIds,
            p_transaction_rows: rows,
          });

        if (visibilityError) {
          console.error("❌ Plaid transaction reconcile failed", {
            item_id: account.item_id,
            error: visibilityError,
          });
          errors.push({
            phase: rows.length > 0 ? "upsert" : "delete",
            message: visibilityError.message ||
              JSON.stringify(visibilityError),
            retryable: true,
          });
          break syncAttempts;
        }

        const transactionRowCount = Number(
          visibilityResult?.transaction_row_count,
        );
        if (
          !Number.isSafeInteger(transactionRowCount) ||
          transactionRowCount !== rows.length
        ) {
          errors.push({
            phase: "upsert",
            message: "Plaid reconcile RPC returned an invalid source row count",
            retryable: true,
          });
          break syncAttempts;
        }

        const supersededCount = Number(
          visibilityResult?.superseded_count,
        );
        if (
          !Number.isSafeInteger(supersededCount) ||
          supersededCount < 0 ||
          supersededCount > excludedIds.length
        ) {
          errors.push({
            phase: "delete",
            message: "Plaid visibility RPC returned an invalid result",
            retryable: true,
          });
          break syncAttempts;
        }
        totalRemoved += supersededCount;
        for (const row of rows) {
          upsertedTransactionIds.add(String(row.plaid_transaction_id));
        }
      }

      const nextCursor = plaidData.next_cursor;
      if (typeof nextCursor !== "string" || !nextCursor) {
        const message = "Plaid sync response did not include a next_cursor";
        console.error("❌ Plaid sync response missing next_cursor", {
          item_id: account.item_id,
        });
        errors.push({
          phase: "plaid_sync",
          message,
          retryable: true,
        });
        break syncAttempts;
      }

      requestCursor = nextCursor;
      terminalCursor = nextCursor;
      hasMore = Boolean(plaidData.has_more);
      sequenceComplete = !hasMore;
    }
  }

  if (sequenceComplete && errors.length === 0) {
    if (typeof terminalCursor !== "string" || !terminalCursor) {
      errors.push({
        phase: "plaid_sync",
        message: "Plaid sync completed without a terminal cursor",
        retryable: true,
      });
    } else {
      const cursorResult = await persistTerminalCursor(
        supabase,
        account,
        expectedPersistedCursor,
        terminalCursor,
      );
      if (cursorResult.error) {
        errors.push({
          phase: "cursor_update",
          message: cursorResult.error,
          retryable: true,
        });
      } else {
        finalCursor = terminalCursor;
      }
    }
  }

  let receiptsMatched = 0;
  if (sequenceComplete && errors.length === 0) {
    const receiptMatchResult = await matchPendingReceiptsForUser(
      supabase,
      account.user_id,
    );
    receiptsMatched = receiptMatchResult.matched;
    errors.push(
      ...receiptMatchResult.errors.map((error) => ({
        ...error,
        retryable: false,
      })) as SyncResult["errors"],
    );
  }

  return {
    upserted: upsertedTransactionIds.size,
    removed: totalRemoved,
    receiptsMatched,
    finalCursor,
    errors,
  };
}

async function loadPersistedPlaidCursor(
  supabase: any,
  account: SyncAccount,
): Promise<{ cursor: string | null; error: string | null }> {
  const { data, error } = await supabase
    .from("plaid_accounts")
    .select("cursor")
    .eq("id", account.id)
    .eq("user_id", account.user_id)
    .maybeSingle();

  if (error) {
    return {
      cursor: account.cursor,
      error: error.message || JSON.stringify(error),
    };
  }
  if (!data) {
    return {
      cursor: account.cursor,
      error: "Plaid account disappeared before sync began",
    };
  }
  return {
    cursor: typeof data.cursor === "string" ? data.cursor : null,
    error: null,
  };
}

async function persistTerminalCursor(
  supabase: any,
  account: SyncAccount,
  expectedPersistedCursor: string | null,
  terminalCursor: string,
): Promise<{ error: string | null }> {
  let update = supabase
    .from("plaid_accounts")
    .update({ cursor: terminalCursor })
    .eq("id", account.id)
    .eq("user_id", account.user_id);

  update = expectedPersistedCursor === null
    ? update.is("cursor", null)
    : update.eq("cursor", expectedPersistedCursor);

  const { data, error } = await update.select("id");
  if (error) {
    return { error: error.message || JSON.stringify(error) };
  }
  if (!Array.isArray(data) || data.length !== 1) {
    return {
      error:
        "Plaid cursor changed during sync; refusing to overwrite a concurrent sync",
    };
  }
  return { error: null };
}
