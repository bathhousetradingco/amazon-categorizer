import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  amazonBusinessLineItemAmount,
  amazonBusinessLineItemSupersedeReason,
  type AmazonBusinessOrderLineItemsReport,
  fetchAmazonBusinessOrderLineItemReport,
  getAmazonBusinessConfig,
  normalizeAmazonBusinessMarketplaceRegion,
  normalizeAmazonBusinessRegion,
  type NormalizedAmazonOrderLineItem,
  refreshAmazonBusinessAccessToken,
} from "../_shared/amazon-business.ts";
import {
  AMAZON_BUSINESS_MAX_REPORT_DAYS,
  capAmazonBusinessReportStart,
  startOfUtcBookYear,
  toAmazonBusinessReportDateTime,
  toIsoDate,
} from "../_shared/amazon-business-dates.ts";
import {
  type AmazonPlaidSupersedeMatch,
  findAmazonPlaidSupersedeMatchesWithPersistedPairs,
  partitionTransactionsByReceiptEvidence,
  type PersistedAmazonPlaidPair,
  type PlaidAmazonCandidate,
  resolveAmazonPlaidSupersedeMode,
} from "../_shared/amazon-business-supersede.ts";
import {
  corsHeaders,
  HttpError,
  jsonResponse,
  parseJsonBody,
  toHttpError,
} from "../_shared/http.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const AMAZON_BUSINESS_LINE_ITEM_SUPERSEDED_SOURCE = "amazon_business_line_item";
const AMAZON_BUSINESS_SYNC_STAGING_SOURCE = "amazon_business_sync_staging";

type AmazonPlaidReconciliationResult = {
  count: number;
  restored: number;
  matches: AmazonPlaidSupersedeMatch[];
  hiddenAmazonLineRows: number;
  restoredAmazonLineRows: number;
  plaidReceiptEvidenceMatches: AmazonPlaidSupersedeMatch[];
  plaidReceiptEvidenceConflicts: AmazonPlaidSupersedeMatch[];
  reconciliationDifferenceRows: number;
  restoredPendingReceiptRows: number;
  unlinkedPlaidReceiptEvidenceCount: number;
  transactionRowsUpserted: number;
  unreconciledStagedOrderCount: number;
  retiredMappingCount: number;
  legacyBroadPlaidReviewCount: number;
  warning?: string;
};

type AtomicAmazonPlaidMatchResult = AmazonPlaidSupersedeMatch & {
  visible_representation: "amazon_lines";
  plaid_receipt_evidence: boolean;
  amazon_receipt_evidence: boolean;
  unlinked_plaid_receipt_evidence: boolean;
  amazon_line_amount: number;
  difference_amount: number;
  difference_transaction_id?: string | null;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const user = await requireUser(req);
    const body = await parseJsonBody(req);
    const config = getAmazonBusinessConfig();
    const requestedStart = String(body.start_date || "").trim();
    const requestedEnd = String(body.end_date || "").trim();
    const sandboxDefaults = config.sandbox && !requestedStart && !requestedEnd;
    const now = new Date();
    const orderEndDate = sandboxDefaults
      ? "2025-04-30T00:00:00Z"
      : (toAmazonBusinessReportDateTime(requestedEnd, "end", now) ||
        toAmazonBusinessReportDateTime(now, "end", now));
    const bookYearAnchor = requestedEnd ? new Date(orderEndDate) : now;
    const uncappedOrderStartDate = sandboxDefaults
      ? "2025-04-01T00:00:00Z"
      : (toAmazonBusinessReportDateTime(requestedStart, "start") ||
        toAmazonBusinessReportDateTime(
          startOfUtcBookYear(bookYearAnchor),
          "start",
        ));
    if (Date.parse(uncappedOrderStartDate) > Date.parse(orderEndDate)) {
      throw new HttpError(
        400,
        "Amazon Business sync start date must be before the end date",
      );
    }
    const cappedRange = sandboxDefaults
      ? { startDateTime: uncappedOrderStartDate, capped: false }
      : capAmazonBusinessReportStart(
        uncappedOrderStartDate,
        orderEndDate,
      );
    const orderStartDate = cappedRange.startDateTime;
    const requestedOrderIds = Array.isArray(body.order_ids)
      ? body.order_ids.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    const orderIds = requestedOrderIds.length
      ? requestedOrderIds
      : sandboxDefaults
      ? ["112-3456789-0123456"]
      : undefined;

    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE);
    const { data: connection, error: connectionError } = await supabase
      .from("amazon_business_connections")
      .select("id, user_id, region, marketplace_region, refresh_token")
      .eq("user_id", user.id)
      .maybeSingle();

    if (connectionError) {
      throw new HttpError(
        500,
        "Failed to load Amazon Business connection",
        connectionError,
      );
    }
    if (!connection?.refresh_token) {
      throw new HttpError(400, "Amazon Business is not connected");
    }

    const region = normalizeAmazonBusinessRegion(connection.region);
    const marketplaceRegion = normalizeAmazonBusinessMarketplaceRegion(
      connection.marketplace_region,
    );
    const token = await refreshAmazonBusinessAccessToken({
      refreshToken: connection.refresh_token,
      config,
    });
    const lineItemReport = await fetchAmazonBusinessOrderLineItemReport({
      accessToken: token.access_token,
      region,
      marketplaceRegion,
      sandbox: config.sandbox,
      orderStartDate,
      orderEndDate,
      orderIds,
    });
    const lineItems = lineItemReport.items;
    const syncedAt = new Date().toISOString();

    const rows = lineItems.map((item) => ({
      user_id: user.id,
      order_id: item.order_id,
      line_item_key: item.line_item_key,
      order_date: item.order_date,
      order_status: item.order_status,
      purchase_order_number: item.purchase_order_number,
      asin: item.asin,
      title: item.title,
      seller_name: item.seller_name,
      quantity: item.quantity,
      item_subtotal: item.item_subtotal,
      item_tax: item.item_tax,
      item_total: item.item_total,
      currency: item.currency,
      raw: item.raw,
      synced_at: syncedAt,
      updated_at: syncedAt,
    }));

    let upserted = 0;
    for (const chunk of chunks(rows, 500)) {
      const { error } = await supabase
        .from("amazon_business_order_line_items")
        .upsert(chunk, { onConflict: "user_id,order_id,line_item_key" });

      if (error) {
        throw new HttpError(
          500,
          "Failed to store Amazon Business order lines",
          error,
        );
      }
      upserted += chunk.length;
    }

    const transactionRows = lineItems
      .map((item) => toAmazonBusinessTransactionRow(user.id, item, syncedAt))
      .filter((row): row is Record<string, unknown> => !!row);
    const storedOrderLineRows = await countStoredAmazonOrderLineRows(
      supabase,
      user.id,
      lineItems,
    );

    const supersedeResult = await attemptSupersedeAmazonPlaidTransactions(
      supabase,
      user.id,
      lineItems,
      transactionRows,
      orderStartDate,
      orderEndDate,
      !orderIds?.length,
    );
    const hiddenLineItemCount = lineItems.filter((item) =>
      !!amazonBusinessTransactionExclusionReason(item)
    ).length;
    const audit = buildAmazonBusinessSyncAudit({
      report: lineItemReport,
      lineItems,
      transactionRows: supersedeResult.transactionRowsUpserted
        ? transactionRows
        : [],
      storedOrderLineRows,
      hiddenLineItemCount,
      supersededAmazonLineItemRows: hiddenLineItemCount,
      restoredAmazonLineItemRows: supersedeResult.restoredAmazonLineRows,
    });

    await supabase
      .from("amazon_business_connections")
      .update({
        last_sync_at: new Date().toISOString(),
        last_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", connection.id);

    return jsonResponse({
      success: true,
      region,
      marketplace_region: marketplaceRegion,
      start_date: orderStartDate,
      end_date: orderEndDate,
      requested_start_date: requestedStart || null,
      requested_end_date: requestedEnd || null,
      defaulted_to_book_year: !sandboxDefaults && !requestedStart,
      max_history_days: AMAZON_BUSINESS_MAX_REPORT_DAYS,
      history_capped: cappedRange.capped,
      history_incomplete: cappedRange.capped,
      line_items: lineItems.length,
      upserted,
      transaction_rows: supersedeResult.transactionRowsUpserted,
      hidden_amazon_line_items: hiddenLineItemCount,
      canceled_amazon_line_items: lineItems.filter((item) =>
        amazonBusinessLineItemSupersedeReason(item) === "canceled"
      ).length,
      nonfinal_status_amazon_line_items: lineItems.filter((item) =>
        amazonBusinessLineItemSupersedeReason(item) === "nonfinal_status"
      ).length,
      zero_amount_amazon_line_items: lineItems.filter((item) =>
        amazonBusinessLineItemSupersedeReason(item) === "zero_amount"
      ).length,
      unknown_status_amazon_line_items: lineItems.filter((item) =>
        amazonBusinessLineItemSupersedeReason(item) === "unknown_status"
      ).length,
      missing_date_amazon_line_items: lineItems.filter((item) =>
        !toIsoDate(item.order_date || "")
      ).length,
      superseded_amazon_line_item_rows: hiddenLineItemCount,
      restored_amazon_line_item_rows: supersedeResult.restoredAmazonLineRows,
      superseded_plaid_rows: supersedeResult.count,
      restored_plaid_rows_for_rematch: supersedeResult.restored,
      superseded_plaid_matches: supersedeResult.matches.slice(0, 10),
      hidden_amazon_line_rows_for_plaid_receipts:
        supersedeResult.hiddenAmazonLineRows,
      restored_amazon_line_rows_for_receipt_rematch:
        supersedeResult.restoredAmazonLineRows,
      plaid_receipt_evidence_matches: supersedeResult
        .plaidReceiptEvidenceMatches.slice(0, 10),
      plaid_receipt_evidence_conflicts: supersedeResult
        .plaidReceiptEvidenceConflicts.slice(0, 10),
      amazon_reconciliation_difference_rows:
        supersedeResult.reconciliationDifferenceRows,
      restored_pending_receipts_from_hidden_plaid:
        supersedeResult.restoredPendingReceiptRows,
      unlinked_plaid_receipt_evidence_count:
        supersedeResult.unlinkedPlaidReceiptEvidenceCount,
      unreconciled_amazon_order_count:
        supersedeResult.unreconciledStagedOrderCount,
      retired_amazon_plaid_mapping_count: supersedeResult.retiredMappingCount,
      legacy_broad_plaid_review_count:
        supersedeResult.legacyBroadPlaidReviewCount,
      supersede_warning: supersedeResult.warning,
      audit,
      preview: lineItems.slice(0, 10).map((item) => ({
        date: toIsoDate(item.order_date || "") || null,
        title: item.title,
        seller_name: item.seller_name,
        amount: moneyAmount(item),
        order_id: item.order_id,
      })),
    });
  } catch (error) {
    const httpError = toHttpError(error);
    return jsonResponse({
      success: false,
      message: httpError.message,
      details: sanitizeHttpErrorDetails(httpError.details),
    }, httpError.status);
  }
});

async function requireUser(req: Request) {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) throw new HttpError(401, "Unauthorized");

  const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user }, error } = await authClient.auth.getUser();

  if (error || !user) throw new HttpError(401, "Unauthorized");
  return user;
}

async function attemptSupersedeAmazonPlaidTransactions(
  supabase: any,
  userId: string,
  lineItems: NormalizedAmazonOrderLineItem[],
  transactionRows: Record<string, unknown>[],
  orderStartDate: string,
  orderEndDate: string,
  allowLegacyBroadRepair: boolean,
): Promise<
  AmazonPlaidReconciliationResult
> {
  return await maybeSupersedeAmazonPlaidTransactions(
    supabase,
    userId,
    lineItems,
    transactionRows,
    orderStartDate,
    orderEndDate,
    allowLegacyBroadRepair,
  );
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

async function countStoredAmazonOrderLineRows(
  supabase: any,
  userId: string,
  lineItems: NormalizedAmazonOrderLineItem[],
): Promise<number> {
  const orderIds = Array.from(
    new Set(
      lineItems.map((item) => String(item.order_id || "").trim()).filter(
        Boolean,
      ),
    ),
  );
  let count = 0;

  for (const orderIdChunk of chunks(orderIds, 200)) {
    const { count: chunkCount, error } = await supabase
      .from("amazon_business_order_line_items")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .in("order_id", orderIdChunk);

    if (error) {
      throw new HttpError(
        500,
        "Failed to audit stored Amazon Business order lines",
        error,
      );
    }
    count += chunkCount || 0;
  }

  return count;
}

function buildAmazonBusinessSyncAudit(input: {
  report: AmazonBusinessOrderLineItemsReport;
  lineItems: NormalizedAmazonOrderLineItem[];
  transactionRows: Record<string, unknown>[];
  storedOrderLineRows: number;
  hiddenLineItemCount: number;
  supersededAmazonLineItemRows: number;
  restoredAmazonLineItemRows: number;
}): Record<string, unknown> {
  const uniqueKeys = new Set(
    input.lineItems.map((item) => `${item.order_id}::${item.line_item_key}`),
  );
  const missingOrderIdCount =
    input.lineItems.filter((item) => item.order_id === "unknown-order").length;
  const missingTitleCount =
    input.lineItems.filter((item) => !item.title).length;
  const missingAmountCount =
    input.lineItems.filter((item) => moneyAmount(item) === null).length;
  const missingOrderDateCount =
    input.lineItems.filter((item) => !toIsoDate(item.order_date || "")).length;
  const unknownOrderStatusCount =
    input.lineItems.filter((item) =>
      amazonBusinessLineItemSupersedeReason(item) === "unknown_status"
    ).length;
  const nonfinalOrderStatusCount =
    input.lineItems.filter((item) =>
      amazonBusinessLineItemSupersedeReason(item) === "nonfinal_status"
    ).length;
  const canceledOrderStatusCount =
    input.lineItems.filter((item) =>
      amazonBusinessLineItemSupersedeReason(item) === "canceled"
    ).length;
  const zeroAmountCount =
    input.lineItems.filter((item) =>
      amazonBusinessLineItemSupersedeReason(item) === "zero_amount"
    ).length;
  const duplicateKeyCount = Math.max(
    0,
    input.lineItems.length - uniqueKeys.size,
  );
  const warnings: string[] = [];

  if (input.report.raw_count !== input.lineItems.length) {
    warnings.push(
      "Amazon raw line item count did not match normalized line item count.",
    );
  }
  if (duplicateKeyCount > 0) {
    warnings.push(
      `${duplicateKeyCount} duplicate Amazon order/line keys were returned.`,
    );
  }
  if (input.storedOrderLineRows < uniqueKeys.size) {
    warnings.push(
      "Stored Amazon line item row count is lower than fetched unique line items.",
    );
  }
  if (missingOrderIdCount > 0) {
    warnings.push(
      `${missingOrderIdCount} Amazon line items were missing order IDs.`,
    );
  }
  if (missingAmountCount > 0) {
    warnings.push(
      `${missingAmountCount} Amazon line items had no usable amount and were not converted to review transactions.`,
    );
  }
  if (missingOrderDateCount > 0) {
    warnings.push(
      `${missingOrderDateCount} Amazon line items had no authoritative order date and were quarantined without assigning a tax year.`,
    );
  }
  if (missingTitleCount > 0) {
    warnings.push(
      `${missingTitleCount} Amazon line items were missing product titles.`,
    );
  }
  if (unknownOrderStatusCount > 0) {
    warnings.push(
      `${unknownOrderStatusCount} Amazon line items had no authoritative order status and were quarantined outside accounting totals.`,
    );
  }
  if (nonfinalOrderStatusCount > 0) {
    warnings.push(
      `${nonfinalOrderStatusCount} Amazon line items were not CLOSED and were held outside accounting totals.`,
    );
  }

  return {
    complete: warnings.length === 0,
    page_count: input.report.page_count,
    raw_line_items: input.report.raw_count,
    normalized_line_items: input.lineItems.length,
    unique_line_items: uniqueKeys.size,
    duplicate_key_count: duplicateKeyCount,
    stored_order_line_rows: input.storedOrderLineRows,
    transaction_rows: input.transactionRows.length,
    hidden_line_items: input.hiddenLineItemCount,
    superseded_amazon_line_item_rows: input.supersededAmazonLineItemRows,
    restored_amazon_line_item_rows: input.restoredAmazonLineItemRows,
    missing_order_id_count: missingOrderIdCount,
    missing_title_count: missingTitleCount,
    missing_amount_count: missingAmountCount,
    missing_order_date_count: missingOrderDateCount,
    canceled_order_status_count: canceledOrderStatusCount,
    nonfinal_order_status_count: nonfinalOrderStatusCount,
    zero_amount_count: zeroAmountCount,
    unknown_order_status_count: unknownOrderStatusCount,
    request_ids: input.report.request_ids,
    warnings,
  };
}

function toAmazonBusinessTransactionRow(
  userId: string,
  item: NormalizedAmazonOrderLineItem,
  syncedAt: string,
): Record<string, unknown> | null {
  const amount = moneyAmount(item);
  if (amount === null) return null;

  const date = toIsoDate(item.order_date || "") || null;
  const title = item.title || item.asin ||
    `Amazon Business order ${item.order_id}`;
  const supersedeReason = amazonBusinessTransactionExclusionReason(item);
  const sourcePayload = {
    ...item.raw,
    amazon_business_order_status: item.order_status,
    amazon_business_exclusion_reason: supersedeReason,
  };

  // Keep every user-authored accounting field out of sync upserts. Source
  // visibility is recomputed independently and must never erase tax work.
  const row: Record<string, unknown> = {
    user_id: userId,
    date,
    amount,
    name: title,
    merchant_name: item.seller_name || "Amazon Business",
    pending: false,
    source: "amazon_business",
    source_payload: sourcePayload,
    amazon_business_order_id: item.order_id,
    amazon_business_line_item_key: item.line_item_key,
  };

  if (supersedeReason) {
    Object.assign(
      row,
      amazonBusinessLineItemSupersedePatch(syncedAt),
    );
  } else {
    // The database reconciliation RPC activates these rows in the same
    // transaction that hides the duplicate representation. If that RPC fails,
    // a first sync fails closed with the new Amazon rows still hidden.
    Object.assign(row, {
      superseded_by_source: AMAZON_BUSINESS_SYNC_STAGING_SOURCE,
      superseded_at: syncedAt,
    });
  }

  return row;
}

function amazonBusinessTransactionExclusionReason(
  item: NormalizedAmazonOrderLineItem,
): string | null {
  const sourceReason = amazonBusinessLineItemSupersedeReason(item);
  if (sourceReason) return sourceReason;
  if (!toIsoDate(item.order_date || "")) return "missing_date";
  return null;
}

function moneyAmount(item: NormalizedAmazonOrderLineItem): number | null {
  return amazonBusinessLineItemAmount(item);
}

function amazonBusinessLineItemSupersedePatch(
  syncedAt: string,
): Record<string, unknown> {
  return {
    superseded_by_source: AMAZON_BUSINESS_LINE_ITEM_SUPERSEDED_SOURCE,
    superseded_at: syncedAt,
  };
}

async function maybeSupersedeAmazonPlaidTransactions(
  supabase: any,
  userId: string,
  lineItems: NormalizedAmazonOrderLineItem[],
  transactionRows: Record<string, unknown>[],
  orderStartDate: string,
  orderEndDate: string,
  allowLegacyBroadRepair: boolean,
): Promise<AmazonPlaidReconciliationResult> {
  const mode = resolveAmazonPlaidSupersedeMode(
    Deno.env.get("AMAZON_BUSINESS_SUPERSEDE_PLAID_MODE"),
    (Deno.env.get("AMAZON_BUSINESS_SUPERSEDE_PLAID") || "").toLowerCase() ===
      "true",
  );
  const orderIds = Array.from(
    new Set(
      lineItems.map((item) => String(item.order_id || "").trim()).filter(
        Boolean,
      ),
    ),
  );
  const baseResult: AmazonPlaidReconciliationResult = {
    count: 0,
    restored: 0,
    matches: [],
    hiddenAmazonLineRows: 0,
    restoredAmazonLineRows: 0,
    plaidReceiptEvidenceMatches: [],
    plaidReceiptEvidenceConflicts: [],
    reconciliationDifferenceRows: 0,
    restoredPendingReceiptRows: 0,
    unlinkedPlaidReceiptEvidenceCount: 0,
    transactionRowsUpserted: 0,
    unreconciledStagedOrderCount: 0,
    retiredMappingCount: 0,
    legacyBroadPlaidReviewCount: 0,
  };
  if (!lineItems.length) return baseResult;

  if (mode === "off") {
    return {
      ...baseResult,
      warning:
        "Amazon financial transaction ingestion is disabled; raw order lines were synced without adding rows to accounting totals.",
    };
  }

  const startDate = shiftIsoDate(orderStartDate, -14);
  const endDate = shiftIsoDate(orderEndDate, 14);
  const allPersistedPairs = await loadPersistedAmazonPlaidPairs(
    supabase,
    userId,
  );
  const holdUnmatchedForPlaid = await hasCompetingPlaidConnection(
    supabase,
    userId,
  );
  const currentOrderIdSet = new Set(orderIds);
  const persistedPairs = allPersistedPairs.filter((pair) =>
    currentOrderIdSet.has(pair.order_id)
  );
  const outsideMappedIds = new Set(
    allPersistedPairs
      .filter((pair) => !currentOrderIdSet.has(pair.order_id))
      .map((pair) => pair.transaction_id),
  );
  const candidates = (await loadActiveAmazonPlaidCandidates(
    supabase,
    userId,
    startDate,
    endDate,
  )).filter((candidate) => !outsideMappedIds.has(candidate.id));
  const mappedPlaidTransactionIds = persistedPairs.map((pair) =>
    pair.transaction_id
  );
  const mappedCandidates = await loadMappedAmazonPlaidCandidates(
    supabase,
    userId,
    mappedPlaidTransactionIds,
  );
  const candidatesById = new Map<string, PlaidAmazonCandidate>();
  for (const candidate of [...candidates, ...mappedCandidates]) {
    const transactionId = String(candidate.id || "").trim();
    if (transactionId) candidatesById.set(transactionId, candidate);
  }
  const completeCandidates = Array.from(candidatesById.values());
  const legacyBroadPlaidIds = holdUnmatchedForPlaid && allowLegacyBroadRepair
    ? completeCandidates
      .filter((candidate) =>
        isLegacyBroadHiddenPlaidCandidate(
          candidate,
          orderStartDate,
          orderEndDate,
        )
      )
      .map((candidate) => candidate.id)
    : [];
  const matchedReceiptTransactionIds = await loadMatchedReceiptTransactionIds(
    supabase,
    userId,
    completeCandidates.map((candidate) => candidate.id),
  );
  const candidatePartition = partitionTransactionsByReceiptEvidence(
    completeCandidates,
    matchedReceiptTransactionIds,
  );

  // Receipt evidence wins first. Within each evidence class, preserve the
  // persisted pair so a repeat sync cannot oscillate to another similar charge.
  const mappedIds = new Set(mappedPlaidTransactionIds);
  const prioritizedCandidates = [
    ...candidatePartition.withReceiptEvidence.filter((candidate) =>
      mappedIds.has(candidate.id)
    ),
    ...candidatePartition.withReceiptEvidence.filter((candidate) =>
      !mappedIds.has(candidate.id)
    ),
    ...candidatePartition.withoutReceiptEvidence.filter((candidate) =>
      mappedIds.has(candidate.id)
    ),
    ...candidatePartition.withoutReceiptEvidence.filter((candidate) =>
      !mappedIds.has(candidate.id)
    ),
  ];
  const orderLinesForMatch = lineItems
    .filter((item) => !amazonBusinessTransactionExclusionReason(item))
    .map((item) => ({
      order_id: item.order_id,
      order_date: item.order_date,
      amount: moneyAmount(item),
    }));
  const matches = findAmazonPlaidSupersedeMatchesWithPersistedPairs(
    prioritizedCandidates,
    orderLinesForMatch,
    persistedPairs,
  );
  return await reconcileAmazonPlaidVisibilityAtomically(
    supabase,
    userId,
    orderIds,
    matches,
    transactionRows,
    holdUnmatchedForPlaid,
    legacyBroadPlaidIds,
  );
}

function isLegacyBroadHiddenPlaidCandidate(
  candidate: PlaidAmazonCandidate,
  orderStartDate: string,
  orderEndDate: string,
): boolean {
  const candidateDate = toIsoDate(candidate.date || "");
  return (
    candidateDate >= toIsoDate(orderStartDate) &&
    candidateDate <= toIsoDate(orderEndDate) &&
    candidate.superseded_by_source === "amazon_business" &&
    candidate.review_status === "Superseded by Amazon Business" &&
    candidate.review_note ===
      "Hidden from normal review because Amazon Business line-item rows are now the source of record."
  );
}

async function hasCompetingPlaidConnection(
  supabase: any,
  userId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("plaid_accounts")
    .select("id")
    .eq("user_id", userId)
    .not("access_token", "is", null)
    .neq("access_token", "")
    .limit(1);

  if (error) {
    throw new HttpError(
      500,
      "Failed to determine whether Plaid can supply a competing bank charge",
      error,
    );
  }

  return (data?.length || 0) > 0;
}

async function loadActiveAmazonPlaidCandidates(
  supabase: any,
  userId: string,
  startDate: string,
  endDate: string,
): Promise<PlaidAmazonCandidate[]> {
  const candidates: PlaidAmazonCandidate[] = [];

  for (let offset = 0;; offset += 1000) {
    const { data, error } = await supabase
      .from("transactions")
      .select(
        "id, date, amount, name, merchant_name, receipt_url, receipt_verified, receipt_verified_at, receipt_verified_by, superseded_by_source, review_status, review_note",
      )
      .eq("user_id", userId)
      .not("plaid_transaction_id", "is", null)
      .or(
        "superseded_at.is.null,superseded_by_source.like.amazon_business*",
      )
      .gte("date", startDate)
      .lte("date", endDate)
      .or("merchant_name.ilike.%amazon%,name.ilike.%amazon%")
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + 999);

    if (error) {
      throw new HttpError(
        500,
        "Failed to load Amazon Plaid match candidates",
        error,
      );
    }
    candidates.push(...((data || []) as PlaidAmazonCandidate[]));
    if ((data?.length || 0) < 1000) break;
  }

  return candidates;
}

async function loadPersistedAmazonPlaidPairs(
  supabase: any,
  userId: string,
): Promise<PersistedAmazonPlaidPair[]> {
  const pairs: PersistedAmazonPlaidPair[] = [];

  for (let offset = 0;; offset += 1000) {
    const { data, error } = await supabase
      .from("amazon_plaid_reconciliations")
      .select("order_id, plaid_transaction_id")
      .eq("user_id", userId)
      .eq("active", true)
      .order("order_id", { ascending: true })
      .range(offset, offset + 999);

    if (error) {
      throw new HttpError(
        500,
        "Failed to load prior Amazon/Plaid reconciliation mappings",
        error,
      );
    }
    for (const row of data || []) {
      const orderId = String(row.order_id || "").trim();
      const transactionId = String(row.plaid_transaction_id || "").trim();
      if (orderId && transactionId) {
        pairs.push({ order_id: orderId, transaction_id: transactionId });
      }
    }
    if ((data?.length || 0) < 1000) break;
  }

  return pairs;
}

async function loadMappedAmazonPlaidCandidates(
  supabase: any,
  userId: string,
  transactionIds: string[],
): Promise<PlaidAmazonCandidate[]> {
  const candidates: PlaidAmazonCandidate[] = [];

  for (const idChunk of chunks(transactionIds, 200)) {
    const { data, error } = await supabase
      .from("transactions")
      .select(
        "id, date, amount, name, merchant_name, receipt_url, receipt_verified, receipt_verified_at, receipt_verified_by, superseded_by_source, review_status, review_note",
      )
      .eq("user_id", userId)
      .not("plaid_transaction_id", "is", null)
      .in("id", idChunk)
      .or(
        "superseded_at.is.null,superseded_by_source.like.amazon_business*",
      );

    if (error) {
      throw new HttpError(
        500,
        "Failed to load mapped Amazon Plaid candidates",
        error,
      );
    }
    candidates.push(...((data || []) as PlaidAmazonCandidate[]));
  }

  return candidates;
}

async function loadMatchedReceiptTransactionIds(
  supabase: any,
  userId: string,
  transactionIds: Iterable<string>,
): Promise<Set<string>> {
  const candidateIds = Array.from(
    new Set(
      Array.from(
        transactionIds,
        (transactionId) => String(transactionId || "").trim(),
      ).filter(Boolean),
    ),
  );
  const matchedReceiptTransactionIds = new Set<string>();

  for (const idChunk of chunks(candidateIds, 200)) {
    for (let offset = 0;; offset += 1000) {
      const { data, error } = await supabase
        .from("pending_receipts")
        .select("id, matched_transaction_id")
        .eq("user_id", userId)
        .eq("status", "matched")
        .in("matched_transaction_id", idChunk)
        .order("id", { ascending: true })
        .range(offset, offset + 999);

      if (error) {
        throw new HttpError(
          500,
          "Failed to protect matched receipt evidence during Amazon reconciliation",
          error,
        );
      }

      for (const row of data || []) {
        const transactionId = String(row.matched_transaction_id || "").trim();
        if (transactionId) matchedReceiptTransactionIds.add(transactionId);
      }
      if ((data?.length || 0) < 1000) break;
    }
  }

  return matchedReceiptTransactionIds;
}

async function reconcileAmazonPlaidVisibilityAtomically(
  supabase: any,
  userId: string,
  orderIds: string[],
  matches: AmazonPlaidSupersedeMatch[],
  transactionRows: Record<string, unknown>[],
  holdUnmatchedForPlaid: boolean,
  legacyBroadPlaidIds: string[],
): Promise<AmazonPlaidReconciliationResult> {
  const { data, error } = await supabase.rpc(
    "reconcile_amazon_plaid_visibility",
    {
      p_user_id: userId,
      p_order_ids: orderIds,
      p_matches: matches.map((match) => ({
        transaction_id: match.transaction_id,
        order_id: match.order_id,
      })),
      p_transaction_rows: transactionRows,
      p_hold_unmatched_for_plaid: holdUnmatchedForPlaid,
      p_legacy_broad_transaction_ids: legacyBroadPlaidIds,
    },
  );

  if (error) {
    throw new HttpError(
      500,
      "Failed to atomically reconcile Amazon and Plaid visibility",
      error,
    );
  }

  const result = data && typeof data === "object"
    ? data as Record<string, unknown>
    : {};
  const rawMatchResults = Array.isArray(result.matches)
    ? result.matches as Array<Record<string, unknown>>
    : [];
  if (rawMatchResults.length !== matches.length) {
    throw new HttpError(
      500,
      "Amazon/Plaid reconciliation returned an incomplete match result",
    );
  }

  const originalMatches = new Map(
    matches.map((match) => [
      `${match.order_id}::${match.transaction_id}`,
      match,
    ]),
  );
  const reconciledMatches: AtomicAmazonPlaidMatchResult[] = [];
  for (const row of rawMatchResults) {
    const transactionId = String(row.transaction_id || "").trim();
    const orderId = String(row.order_id || "").trim();
    const original = originalMatches.get(`${orderId}::${transactionId}`);
    if (!original) continue;
    if (row.visible_representation !== "amazon_lines") {
      throw new HttpError(
        500,
        "Amazon/Plaid reconciliation violated item-level visibility",
      );
    }
    reconciledMatches.push({
      ...original,
      visible_representation: "amazon_lines",
      plaid_receipt_evidence: row.plaid_receipt_evidence === true,
      amazon_receipt_evidence: row.amazon_receipt_evidence === true,
      unlinked_plaid_receipt_evidence:
        row.unlinked_plaid_receipt_evidence === true,
      amazon_line_amount: Number(row.amazon_line_amount || 0),
      difference_amount: Number(row.difference_amount || 0),
      difference_transaction_id:
        String(row.difference_transaction_id || "").trim() || null,
    });
  }
  if (reconciledMatches.length !== matches.length) {
    throw new HttpError(
      500,
      "Amazon/Plaid reconciliation returned an unknown match",
    );
  }

  const plaidHiddenMatches = reconciledMatches;
  const receiptEvidenceMatches = reconciledMatches
    .filter((match) => match.plaid_receipt_evidence);
  const receiptEvidenceConflicts = receiptEvidenceMatches
    .filter((match) => match.amazon_receipt_evidence);
  const differenceCount = numberResult(
    result.difference_transaction_count,
  );
  const unreconciledOrderCount = numberResult(
    result.unreconciled_staged_order_count,
  );
  const warnings: string[] = [];
  if (differenceCount > 0) {
    warnings.push(
      `${differenceCount} Amazon reconciliation difference ${
        differenceCount === 1 ? "row requires" : "rows require"
      } review before export.`,
    );
  }
  if (unreconciledOrderCount > 0) {
    warnings.push(
      `${unreconciledOrderCount} unmatched Amazon ${
        unreconciledOrderCount === 1 ? "order is" : "orders are"
      } held outside accounting totals until a confident bank match is available.`,
    );
  }
  const unlinkedPlaidReceiptEvidenceCount = numberResult(
    result.unlinked_plaid_receipt_evidence_count,
  );
  if (unlinkedPlaidReceiptEvidenceCount > 0) {
    warnings.push(
      `${unlinkedPlaidReceiptEvidenceCount} hidden Plaid ${
        unlinkedPlaidReceiptEvidenceCount === 1
          ? "audit row retains"
          : "audit rows retain"
      } direct receipt evidence that is not linked to the individual Amazon items; those items remain unready until receipt evidence is linked explicitly.`,
    );
  }
  const legacyBroadPlaidReviewCount = numberResult(
    result.legacy_broad_review_count,
  );
  if (legacyBroadPlaidReviewCount > 0) {
    warnings.push(
      `${legacyBroadPlaidReviewCount} legacy broad-hidden Plaid ${
        legacyBroadPlaidReviewCount === 1 ? "charge remains" : "charges remain"
      } excluded to avoid double counting and require manual reconciliation.`,
    );
  }

  return {
    count: numberResult(result.superseded_plaid_count),
    restored: numberResult(result.restored_plaid_count),
    matches: plaidHiddenMatches,
    hiddenAmazonLineRows: numberResult(result.hidden_amazon_line_count),
    restoredAmazonLineRows: numberResult(result.restored_amazon_line_count),
    plaidReceiptEvidenceMatches: receiptEvidenceMatches,
    plaidReceiptEvidenceConflicts: receiptEvidenceConflicts,
    reconciliationDifferenceRows: differenceCount,
    restoredPendingReceiptRows: numberResult(
      result.restored_pending_receipt_count,
    ),
    unlinkedPlaidReceiptEvidenceCount,
    transactionRowsUpserted: numberResult(result.transaction_row_count),
    unreconciledStagedOrderCount: unreconciledOrderCount,
    retiredMappingCount: numberResult(result.retired_mapping_count),
    legacyBroadPlaidReviewCount,
    warning: warnings.length ? warnings.join(" ") : undefined,
  };
}

function shiftIsoDate(value: string, days: number): string {
  const dateOnly = toIsoDate(value);
  const date = new Date(`${dateOnly}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return toIsoDate(date);
}

function numberResult(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sanitizeHttpErrorDetails(details: unknown): unknown {
  if (!details || typeof details !== "object") return undefined;
  const record = details as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  for (
    const key of [
      "status",
      "request_id",
      "body",
      "code",
      "message",
      "details",
      "hint",
    ]
  ) {
    if (record[key] !== undefined) sanitized[key] = record[key];
  }
  return Object.keys(sanitized).length ? sanitized : undefined;
}
