import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const migration = await readFile(
  new URL(
    "supabase/migrations/202607250006_atomic_amazon_plaid_reconciliation.sql",
    root,
  ),
  "utf8",
);
const syncSource = await readFile(
  new URL("supabase/functions/amazon-business-sync/index.ts", root),
  "utf8",
);
const amazonSource = await readFile(
  new URL("supabase/functions/_shared/amazon-business.ts", root),
  "utf8",
);

test("Amazon visibility is applied by one service-only locked RPC", () => {
  assert.match(
    migration,
    /create or replace function public\.reconcile_amazon_plaid_visibility\(\s*p_user_id uuid,\s*p_order_ids text\[\],\s*p_matches jsonb,\s*p_transaction_rows jsonb,\s*p_hold_unmatched_for_plaid boolean,\s*p_legacy_broad_transaction_ids uuid\[\]\s*\)/i,
  );
  assert.match(migration, /language plpgsql\s+security definer/i);
  assert.match(
    migration,
    /pg_advisory_xact_lock\(hashtextextended\(p_user_id::text, 0\)\)/i,
  );
  assert.match(
    migration,
    /from public\.pending_receipts[\s\S]*for update;[\s\S]*from public\.transactions[\s\S]*for update;/i,
  );
  assert.match(
    migration,
    /revoke all on function public\.reconcile_amazon_plaid_visibility\(\s*uuid,\s*text\[\],\s*jsonb,\s*jsonb,\s*boolean,\s*uuid\[\]\s*\) from public, anon, authenticated/i,
  );
  assert.match(
    migration,
    /grant execute on function public\.reconcile_amazon_plaid_visibility\(\s*uuid,\s*text\[\],\s*jsonb,\s*jsonb,\s*boolean,\s*uuid\[\]\s*\) to service_role/i,
  );
});

test("financial Amazon row upsert and duplicate visibility share the RPC transaction", () => {
  assert.match(
    migration,
    /jsonb_array_elements\(coalesce\(p_transaction_rows, '\[\]'::jsonb\)\)[\s\S]*insert into public\.transactions as existing[\s\S]*on conflict \(\s*user_id,\s*amazon_business_order_id,\s*amazon_business_line_item_key\s*\)/i,
  );
  assert.match(
    syncSource,
    /\.rpc\(\s*"reconcile_amazon_plaid_visibility"[\s\S]*p_transaction_rows:\s*transactionRows[\s\S]*p_hold_unmatched_for_plaid:\s*holdUnmatchedForPlaid[\s\S]*p_legacy_broad_transaction_ids:\s*legacyBroadPlaidIds/i,
  );
  assert.doesNotMatch(
    syncSource,
    /\.from\("transactions"\)\s*\.upsert\(/i,
  );
  assert.doesNotMatch(
    syncSource,
    /reconcileAmazonBusinessLineItemVisibility|restoreAmazonPlaidTransactionsForRematch|hidePlaidMatches/i,
  );
});

test("persisted pairs are stable and one Plaid charge cannot back two orders", () => {
  assert.match(
    migration,
    /amazon_plaid_reconciliations_active_plaid_unique_idx[\s\S]*where active/i,
  );
  assert.match(
    migration,
    /Plaid charge is already paired to another Amazon order/i,
  );
  assert.match(
    syncSource,
    /loadPersistedAmazonPlaidPairs[\s\S]*findAmazonPlaidSupersedeMatchesWithPersistedPairs/i,
  );
  assert.match(syncSource, /outsideMappedIds/);
});

test("legacy broad-hidden Plaid charges remain excluded unless confidently paired", () => {
  const functionStart = migration.indexOf(
    "create or replace function public.reconcile_amazon_plaid_visibility",
  );
  assert.ok(functionStart > 0);
  assert.doesNotMatch(
    migration.slice(0, functionStart),
    /update public\.transactions/i,
    "migration must not globally expose legacy bank aggregates",
  );
  assert.match(
    migration,
    /id = any\(v_legacy_broad_transaction_ids\)\s+and id = any\(v_match_transaction_ids\)[\s\S]*review_note =\s*'Hidden from normal review because Amazon Business line-item rows are now the source of record\.'/i,
  );
  assert.match(
    migration,
    /not \(transaction_row\.id = any\(v_match_transaction_ids\)\)[\s\S]*'legacy_broad_review_count', v_legacy_broad_review_count/i,
  );
  assert.match(
    syncSource,
    /legacyBroadPlaidReviewCount[\s\S]*excluded to avoid double counting and require manual reconciliation/i,
  );
});

test("matched Amazon orders always expose item lines, never the aggregate Plaid charge", () => {
  assert.match(
    migration,
    /amazon_plaid_reconciliations_representation_check\s+check \(visible_representation = 'amazon_lines'\)/i,
  );
  assert.match(
    migration,
    /v_visible_representation := 'amazon_lines'/i,
  );
  assert.doesNotMatch(
    migration,
    /v_visible_representation\s*:=\s*case|then\s+'plaid_charge'|if\s+v_visible_representation\s*=\s*'plaid_charge'/i,
  );
  assert.match(
    syncSource,
    /row\.visible_representation !== "amazon_lines"[\s\S]*violated item-level visibility/i,
  );
});

test("default Amazon history covers the UTC book year and reports any API cap", () => {
  assert.doesNotMatch(syncSource, /daysAgo\(120\)/);
  assert.match(
    syncSource,
    /startOfUtcBookYear\(bookYearAnchor\)/,
  );
  assert.match(
    syncSource,
    /capAmazonBusinessReportStart\(\s*uncappedOrderStartDate,\s*orderEndDate,/,
  );
  assert.match(
    syncSource,
    /defaulted_to_book_year: !sandboxDefaults && !requestedStart,[\s\S]*max_history_days: AMAZON_BUSINESS_MAX_REPORT_DAYS,[\s\S]*history_capped: cappedRange\.capped,[\s\S]*history_incomplete: cappedRange\.capped/,
  );
});

test("missing Amazon dates stay null and cannot fabricate a tax year", () => {
  const transactionBuilder = syncSource.match(
    /function toAmazonBusinessTransactionRow[\s\S]*?\n}\n\nfunction amazonBusinessTransactionExclusionReason/,
  )?.[0] || "";
  assert.match(
    migration,
    /alter table if exists public\.transactions\s+alter column date drop not null/i,
  );
  assert.match(
    transactionBuilder,
    /const date = toIsoDate\(item\.order_date \|\| ""\) \|\| null/i,
  );
  assert.doesNotMatch(
    transactionBuilder,
    /fallbackDateTime|toIsoDate\(new Date\(\)\)/i,
  );
  assert.match(
    syncSource,
    /if \(!toIsoDate\(item\.order_date \|\| ""\)\) return "missing_date"/i,
  );
  assert.match(
    syncSource,
    /quarantined without assigning a tax year/i,
  );
  assert.match(
    syncSource,
    /missing_order_date_count: missingOrderDateCount/i,
  );
});

test("reconciliation differences preserve bank totals and reset stale approvals", () => {
  assert.match(
    migration,
    /v_difference_amount := round\(v_plaid_amount - v_amazon_amount, 2\)/i,
  );
  assert.match(
    migration,
    /'amazon-plaid-difference:'[\s\S]*'Needs Review'[\s\S]*'Review Required'/i,
  );
  assert.match(
    migration,
    /when\s+existing\.amount is distinct from excluded\.amount\s+or existing\.date is distinct from excluded\.date\s+then 'Needs Review'/i,
  );
  assert.match(
    migration,
    /when\s+existing\.amount is distinct from excluded\.amount\s+or existing\.date is distinct from excluded\.date\s+then '\[\]'::jsonb/i,
  );
  assert.match(
    migration,
    /receipt_verified = case\s+when\s+existing\.amount is distinct from excluded\.amount\s+or existing\.date is distinct from excluded\.date\s+then false/i,
  );
});

test("Amazon source amount or date changes retain category but require fresh review", () => {
  const sourceUpsert = migration.match(
    /insert into public\.transactions as existing \([\s\S]*?v_transaction_row_count := v_transaction_row_count \+ 1;/i,
  )?.[0] || "";
  assert.doesNotMatch(sourceUpsert, /category\s*=/i);
  assert.match(
    sourceUpsert,
    /splits = case\s+when\s+existing\.amount is distinct from excluded\.amount\s+or existing\.date is distinct from excluded\.date\s+then '\[\]'::jsonb/i,
  );
  assert.match(
    sourceUpsert,
    /deduction_status = case[\s\S]*?then 'Review Required'/i,
  );
  assert.match(
    sourceUpsert,
    /receipt_verified = case[\s\S]*?then false/i,
  );
  assert.match(
    sourceUpsert,
    /receipt_verified_at = case[\s\S]*?then null/i,
  );
  assert.match(
    sourceUpsert,
    /receipt_verified_by = case[\s\S]*?then null/i,
  );
});

test("receipt evidence and unmatched orders fail closed without being deleted", () => {
  assert.match(
    migration,
    /status = 'pending',\s*matched_transaction_id = null,\s*matched_at = null/i,
  );
  assert.match(
    migration,
    /v_plaid_receipt_is_inbox_object[\s\S]*receipt_url = null,[\s\S]*receipt_verified = false/i,
  );
  assert.match(
    migration,
    /unlinked_plaid_receipt_evidence[\s\S]*Direct receipt evidence remains on the hidden Plaid audit row and is not linked to individual Amazon items/i,
  );
  assert.match(
    syncSource,
    /unlinked_plaid_receipt_evidence_count[\s\S]*items remain unready until receipt evidence is linked explicitly/i,
  );
  assert.match(
    migration,
    /amazon_business_sync_staging[\s\S]*unreconciled_staged_order_count/i,
  );
  assert.match(
    syncSource,
    /held outside accounting totals until a confident bank match is available/i,
  );
  assert.match(
    syncSource,
    /\.from\("plaid_accounts"\)\s*\.select\("id"\)\s*\.eq\("user_id", userId\)\s*\.not\("access_token", "is", null\)\s*\.neq\("access_token", ""\)/i,
  );
  assert.match(
    migration,
    /else\s+update public\.transactions as transaction_row\s+set\s+superseded_by_source = null,[\s\S]*transaction_row\.superseded_by_source =\s*'amazon_business_sync_staging'/i,
  );
  assert.match(
    migration,
    /if coalesce\(p_hold_unmatched_for_plaid, true\) then[\s\S]*superseded_by_source = 'amazon_business_sync_staging'[\s\S]*transaction_row\.superseded_at is null/i,
  );
  assert.match(
    migration,
    /coalesce\(p_hold_unmatched_for_plaid, true\)\s+and v_visible_unmatched_order_count > 0[\s\S]*Plaid-connected reconciliation left unmatched Amazon orders visible/i,
  );
  assert.match(
    migration,
    /not coalesce\(p_hold_unmatched_for_plaid, true\)\s+and v_unreconciled_staged_order_count > 0[\s\S]*Amazon-only reconciliation left active orders in staging/i,
  );
  assert.doesNotMatch(migration, /delete from public\.transactions/i);
});

test("Amazon order status comes from OrderReport and unknown status is quarantined", () => {
  assert.match(
    amazonSource,
    /\/reports\/2025-06-09\/orderReports/,
  );
  assert.match(
    amazonSource,
    /order_status:\s*orderStatusReport\.statuses\.get\(item\.order_id\)/,
  );
  assert.match(
    amazonSource,
    /normalizeAmazonBusinessOrderStatus[\s\S]*objectValue\(record\.orderMetadata\)/,
  );
  assert.match(
    amazonSource,
    /if \(!status\) return "unknown_status"/,
  );
  assert.match(
    amazonSource,
    /if \(AMAZON_BUSINESS_NONFINAL_ORDER_STATUSES\.has\(status\)\)[\s\S]*return "nonfinal_status"/,
  );
  assert.match(
    amazonSource,
    /if \(status !== AMAZON_BUSINESS_FINAL_ORDER_STATUS\) return "unknown_status"/,
  );
  assert.match(
    syncSource,
    /amazon_business_order_status: item\.order_status,[\s\S]*amazon_business_exclusion_reason: supersedeReason/,
  );
  const statusFetcher = amazonSource.match(
    /async function fetchAmazonBusinessOrderStatuses[\s\S]*?\n}\n\nfunction firstAmazonErrorMessage/,
  )?.[0] || "";
  assert.doesNotMatch(
    statusFetcher,
    /searchParams\.set\("orderIds"/,
    "OrderReport does not accept the OrderLineItemReport orderIds filter",
  );
});
