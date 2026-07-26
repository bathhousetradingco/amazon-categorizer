import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const appJs = readFileSync(new URL("../assets/app.js", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../assets/app.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const receiptMigration = readFileSync(
  new URL("../supabase/migrations/202607250001_receipt_verification.sql", import.meta.url),
  "utf8"
);
const atomicReceiptMigration = readFileSync(
  new URL("../supabase/migrations/202607250002_atomic_receipt_matching.sql", import.meta.url),
  "utf8"
);
const receiptMatcher = readFileSync(
  new URL("../supabase/functions/_shared/pending-receipts.ts", import.meta.url),
  "utf8"
);
const legacyPagesWorkflowPath = new URL(
  "../.github/workflows/deploy-pages.yml",
  import.meta.url
);
const supabaseWorkflow = readFileSync(
  new URL("../.github/workflows/deploy-supabase.yml", import.meta.url),
  "utf8"
);

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `Missing source marker: ${startMarker}`);
  assert.notEqual(end, -1, `Missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

test("inventory categories are explicit COGS inputs rather than current expenses", () => {
  assert.match(appJs, /name:"Inventory - Raw Materials",\s*class:"inventory"/);
  assert.match(appJs, /name:"Inventory - Packaging",\s*class:"inventory"/);
  assert.match(appJs, /name:"Inventory - Resale",\s*class:"inventory"/);
  assert.match(appJs, /name:"Inventory - Freight In",\s*class:"inventory"/);
  assert.match(appJs, /deduction_treatment: "inventory_asset_until_sold"/);
  assert.match(appJs, /tax_group: "inventory_cogs_input"/);
});

test("production supplies stay in review and equipment has no automatic 2500 cutoff", () => {
  assert.match(appJs, /name:"Production Supplies",\s*class:"special"/);
  assert.match(appJs, /deduction_treatment: "cogs_vs_expense_review"/);
  assert.doesNotMatch(appJs, /Equipment over \$2,500 \(capital asset\)/);
});

test("bank fees have a dedicated category instead of disappearing from review totals", () => {
  assert.match(appJs, /name:"Bank Fees",\s*class:"expense"/);
  assert.match(appJs, /"Bank Fees": \{[\s\S]*Schedule C Line 27a/);
});

test("book year is derived and AI accepts the inventory input status", () => {
  assert.doesNotMatch(appJs, /DEFAULT_TAX_YEAR/);
  assert.match(appJs, /getTransactionBookYear/);
  assert.match(appJs, /"Inventory \/ COGS Input"/);
  assert.match(appJs, /filing year not determined/i);
});

test("export contains inventory inputs and an honest COGS rollforward", () => {
  assert.match(appJs, /"Inventory Inputs"/);
  assert.match(appJs, /"COGS Rollforward"/);
  assert.match(appJs, /Beginning inventory/);
  assert.match(appJs, /Ending inventory/);
  assert.match(appJs, /line 36[\s\S]*raw-material and resale inputs/i);
  assert.match(appJs, /app raw-material purchases are on line 36/i);
  assert.match(appJs, /not filing-ready/i);
  assert.ok(
    appJs.includes(
      'ws[`D${line42Row}`] = { t: "n", f: `IF(OR(D${line40Row}="",D${line41Row}=""),"",D${line40Row}-D${line41Row})`',
    ),
    "COGS must remain blank until total costs and ending inventory are present",
  );
});

test("Excel exports preserve date-only calendar days across timezones", () => {
  assert.match(appJs, /Domain\?\.parseDateOnlyAsUtc\?\.\(source\)/);
  const worksheetCalls = appJs.match(/XLSX\.utils\.json_to_sheet\(/g) || [];
  const utcOptions = appJs.match(/\{\s*UTC:\s*true\s*\}/g) || [];
  assert.ok(worksheetCalls.length >= 6);
  assert.equal(utcOptions.length, worksheetCalls.length);
});

test("invalid split allocations stay out of tax buckets and ready-only export", () => {
  assert.match(appJs, /Invalid split allocations - review required/);
  assert.match(appJs, /full source purchase is held in Needs Review/i);
  assert.match(appJs, /Domain\?\.isValidSplitAllocation/);
});

test("category drill-down is explicitly an audited review-detail export", () => {
  assert.match(appJs, /Export Review Detail/);
  assert.match(appJs, /review-detail view, not a ready-only tax export/i);
  assert.match(
    appJs,
    /currentCategoryBreakdownRows\.map\(\(\{ index: _index, \.\.\.row \}\) => row\)/
  );
  assert.match(appJs, /"Workflow Readiness"/);
  assert.match(appJs, /"Receipt File Reference"/);
});

test("receipt verification is persisted and required for export readiness", () => {
  assert.match(appJs, /RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT = true/);
  assert.match(appJs, /setReceiptVerification/);
  assert.match(receiptMigration, /receipt_verified boolean not null default false/);
  assert.match(receiptMigration, /receipt_verified_at timestamptz/);
  assert.match(receiptMigration, /receipt_verified_by uuid/);
  assert.match(receiptMigration, /before update of receipt_url/i);
  assert.match(receiptMatcher, /match_pending_receipt_to_transaction/);
  assert.match(atomicReceiptMigration, /receipt_verified = false/);
  assert.match(atomicReceiptMigration, /receipt_verified_at = null/);
  assert.match(atomicReceiptMigration, /receipt_verified_by = null/);
  assert.match(appJs, /ReceiptVerificationPending = true/);
  assert.match(appJs, /ReceiptVerificationPending = false/);
  assert.doesNotMatch(appJs, /verifiedAt = isVerified \? new Date\(\)\.toISOString\(\)/);
});

test("the domain module loads before the browser application", () => {
  const domainPosition = indexHtml.indexOf("assets/app-domain.js");
  const appPosition = indexHtml.indexOf("assets/app.js");
  assert.notEqual(domainPosition, -1);
  assert.notEqual(appPosition, -1);
  assert.ok(domainPosition < appPosition);
});

test("browser dependencies are pinned, integrity checked, and constrained by CSP", () => {
  assert.match(indexHtml, /@supabase\/supabase-js@2\.110\.8/);
  assert.doesNotMatch(indexHtml, /@supabase\/supabase-js@2["'<]/);
  assert.match(indexHtml, /papaparse@5\.4\.1[^>]+integrity="sha384-/);
  assert.match(indexHtml, /xlsx-0\.20\.0[^>]+integrity="sha384-/);
  assert.match(indexHtml, /supabase-js@2\.110\.8[^>]+integrity="sha384-/);
  assert.match(indexHtml, /Content-Security-Policy/);
  assert.match(indexHtml, /object-src 'none'/);
});

test("split category picking does not overwrite the primary category handler", () => {
  assert.doesNotMatch(appJs, /window\.selectCategory\s*=/);
  assert.match(appJs, /data-pick-category/);
});

test("receipt discounts are allocated into item costs rather than disappearing from split totals", () => {
  assert.match(appJs, /detectedDiscountShares/);
  assert.match(appJs, /getAssignedReceiptDiscount\(parsedItems\)/);
  assert.doesNotMatch(appJs, /totalAmount\s*-\s*allocated\s*-\s*receiptDiscount/);
});

test("Plaid partial failures are reported as incomplete syncs", () => {
  assert.match(appJs, /result\.sync_errors/);
  assert.match(appJs, /Sync incomplete\./);
  assert.match(appJs, /exchangeData\.sync_errors/);
  assert.match(
    appJs,
    /Bank connected, but the initial transaction sync is incomplete\./,
  );
  assert.match(appJs, /Use Sync Plaid to retry before exporting/);
  assert.doesNotMatch(appJs, /result\.errors\?\.length/);
});

test("legacy visible Plaid pending rows remain outside export readiness", () => {
  assert.match(appJs, /Pending: r\.pending === true/);
  assert.match(appJs, /"Source Pending": item\.Pending \? "Yes" : "No"/);
  assert.match(appJs, /Source status: Pending settlement/);
});

test("receipt replacements use immutable upload paths before changing the database row", () => {
  assert.match(appJs, /receipts\/\$\{item\.id\}-\$\{createClientId\(\)\}/);
  assert.match(appJs, /bytes\[6\] = \(bytes\[6\] & 0x0f\) \| 0x40/);
  assert.match(appJs, /upsert:\s*false/);
  assert.doesNotMatch(appJs, /receipts\/\$\{item\.id\}\.\$\{safeExt\}/);
  assert.doesNotMatch(appJs, /receipts\/\$\{item\.id\}\.jpg/);
});

test("production release publishes a compatible browser before final privilege lockdown", () => {
  const databasePhase = supabaseWorkflow.indexOf(
    "Apply backward-compatible database phase"
  );
  const functionsPhase = supabaseWorkflow.indexOf(
    "Deploy Edge Functions"
  );
  const browserPhase = supabaseWorkflow.indexOf(
    "Deploy compatible browser"
  );
  const lockdownPhase = supabaseWorkflow.indexOf(
    "Apply post-frontend privilege lockdown"
  );

  assert.ok(databasePhase >= 0);
  assert.ok(databasePhase < functionsPhase);
  assert.ok(functionsPhase < browserPhase);
  assert.ok(browserPhase < lockdownPhase);
  assert.match(supabaseWorkflow, /migration list --db-url/);
  assert.match(supabaseWorkflow, /deferred-migrations/);
  assert.match(supabaseWorkflow, /202607250010_post_frontend_lockdown\.sql/);
  assert.match(supabaseWorkflow, /actions\/deploy-pages@v4/);
  assert.match(supabaseWorkflow, /Verify candidate is current main/);
  assert.match(supabaseWorkflow, /Recheck current main before browser publication/);
  assert.match(supabaseWorkflow, /git rev-parse FETCH_HEAD/);
  assert.match(supabaseWorkflow, /group: production-release/);
  assert.match(supabaseWorkflow, /cancel-in-progress: false/);
  assert.equal(existsSync(legacyPagesWorkflowPath), false);
});

test("CSV import validates common and exported columns without corrupting split rows", () => {
  assert.match(appJs, /normalizeCsvImportDate/);
  assert.match(appJs, /\[\s*"Description",\s*"Title",\s*"Name"/);
  assert.match(appJs, /\["Amount",\s*"Transaction Amount"\]/);
  assert.match(appJs, /split-detail export rows cannot be safely re-imported/);
  assert.match(appJs, /app-exported rows with a Transaction ID cannot be safely re-imported/);
  assert.match(indexHtml, /App-exported rows with a Transaction ID/);
  assert.match(appJs, /commitCsvImport/);
});

test("incomplete split balances remain visible in totals and full-scope exports", () => {
  assert.match(appJs, /"Category Status": "Incomplete split allocation"/);
  assert.match(appJs, /"Split Transaction": "Remainder"/);
  assert.match(appJs, /addAmount\("Needs Review", Domain\.centsToAmount\(splitBalance\.balanceCents\)\)/);
});

test("nested dialogs and the split keypad isolate keyboard focus", () => {
  assert.match(indexHtml, /id="keypadOverlay"[^>]*aria-hidden="true"/);
  assert.match(appJs, /trapKeyboardFocus\(e, keypadOverlay\)/);
  assert.match(appJs, /cancelNumericKeypad\(\)/);
  assert.match(appJs, /obscureDialog/);
  assert.match(appJs, /restoreObscuredDialog/);
  assert.doesNotMatch(appJs, /<div class="modalItem" onclick=/);
});

test("AI responses cannot overwrite a newer modal and IRS links require the real HTTPS domain", () => {
  assert.match(appJs, /signal: requestController\.signal/);
  assert.match(appJs, /isCurrentAiRequest\(requestId\)/);
  assert.match(appJs, /cancelActiveAiRequest\(\)/);
  assert.match(appJs, /parsed\.protocol !== "https:"/);
  assert.match(appJs, /hostname !== "irs\.gov" && !hostname\.endsWith\("\.irs\.gov"\)/);
});

test("accepting an AI category is single-flight and remains unready until saved", () => {
  assert.match(indexHtml + appJs, /aiAcceptSuggestionBtn/);
  const start = appJs.indexOf("async function applyAISuggestion");
  const end = appJs.indexOf("\nfunction stripHtml", start);
  const body = appJs.slice(start, end);
  assert.match(body, /if\(categorySaveInFlight\)/);
  assert.match(body, /categorySaveInFlight = true/);
  assert.match(body, /categorySaveTransactionId = categoryMutationId/);
  assert.match(body, /categorySaveTransactionId === categoryMutationId/);
  assert.match(body, /item\.CategorySavePending = true/);
  assert.match(body, /item\.CategorySavePending = false/);
  assert.match(body, /acceptButton\.setAttribute\("aria-busy", "true"\)/);
});

test("manual source sync actions reject duplicate in-flight requests", () => {
  assert.match(appJs, /if\(plaidSyncInFlight\)/);
  assert.match(appJs, /if\(amazonBusinessSyncInFlight\)/);
  assert.match(appJs, /setSourceActionBusy\("\.syncBtn"/);
  assert.match(appJs, /setSourceActionBusy\("\.amazonSyncBtn"/);
});

test("Amazon reconciliation makes staged purchases explicit to manual and automatic sync users", () => {
  assert.match(appJs, /result\.unreconciled_amazon_order_count/);
  assert.match(appJs, /waiting for a bank match/);
  assert.match(appJs, /No transaction was deleted/);
  assert.match(appJs, /Eligible Amazon items remain the records you categorize/);
  assert.match(appJs, /not counted a second time/);
  assert.match(
    appJs,
    /if\(silent && \(result\.supersede_warning \|\| historyIncomplete/,
  );
  assert.match(appJs, /Amazon sync finished/);
  assert.match(appJs, /Some bank payments could not be safely matched/);
  assert.match(indexHtml, /amazonSyncStartDate/);
  assert.match(indexHtml, /amazonSyncEndDate/);
  assert.match(indexHtml, /Amazon purchases stay item by item/);
  assert.match(indexHtml, /dates below only choose which order history to import/);
  assert.match(appJs, /syncRange\.start_date = requestedStartDate/);
  assert.match(appJs, /syncRange\.end_date = requestedEndDate/);
  assert.match(appJs, /result\.nonfinal_status_amazon_line_items/);
  assert.match(appJs, /result\.missing_date_amazon_line_items/);
  assert.match(appJs, /No date or book year was invented/);
  assert.match(appJs, /Orders not yet CLOSED/i);
  assert.match(appJs, /result\.history_incomplete/);
  assert.match(appJs, /Earlier purchases are not included in this run/i);
  assert.match(
    appJs,
    /r\.source === "amazon_business"[\s\S]*r\.superseded_by_source === "amazon_business_sync_staging"/,
  );
  assert.match(appJs, /AccountingExcluded:[\s\S]*amazon_business_sync_staging/);
  assert.match(appJs, /if\(d\.AccountingExcluded === true\) return/);
  assert.match(appJs, /buildAccountingExcludedReviewRows/);
  assert.match(appJs, /Waiting for bank match; not in accounting totals/);
  assert.match(appJs, /buildExportRows[\s\S]*item\.AccountingExcluded === true\) return/);
  assert.match(indexHtml, /unreconciled_source/);
  assert.match(appJs, /<summary>Sync details<\/summary>/);
  assert.match(appJs, /<summary>Imported item preview<\/summary>/);

  const categorizeSection = sourceSection(
    appJs,
    "async function categorize(name)",
    "const SplitState =",
  );
  assert.match(categorizeSection, /Api\.updateTransaction\(item\.id/);
  assert.doesNotMatch(categorizeSection, /AccountingExcluded/);
});

test("bank-side Amazon receipt evidence remains visible but never verifies item lines", () => {
  assert.match(indexHtml, /unlinkedSourceReceiptPanel/);
  assert.match(
    appJs,
    /hiddenReason\.startsWith\("amazon_business_receipt_evidence:"\)/,
  );
  assert.match(appJs, /Bank receipts needing item assignment/);
  assert.match(appJs, /They do not verify an individual Amazon item/i);
  assert.match(appJs, /buildUnlinkedSourceReceiptRows/);
  assert.match(appJs, /"Unlinked Receipts"/);
});

test("retained Amazon bank records are visible as audit history without claiming a current match", () => {
  assert.match(indexHtml, /id="amazonBankAuditBtn"[^>]+openAmazonBankAuditModal\(\)/);
  assert.match(indexHtml, /Amazon Bank Audit/);
  assert.ok(
    indexHtml.indexOf("Sync Amazon Business") < indexHtml.indexOf('id="amazonBankAuditBtn"'),
    "Amazon Bank Audit should follow the Amazon sync action",
  );
  assert.match(appJs, /let amazonBankAuditRows=\[\]/);
  assert.match(appJs, /auditReason === "amazon_business"/);
  assert.match(appJs, /auditReason\.startsWith\("amazon_business:"\)/);
  assert.match(appJs, /Legacy audit record • not counted/);

  const auditSection = sourceSection(
    appJs,
    "function openAmazonBankAuditModal()",
    "async function viewAmazonBankAuditReceipt",
  );
  assert.match(auditSection, /retained bank audit history/i);
  assert.match(auditSection, /older reconciliation candidate/i);
  assert.match(auditSection, /nothing listed here is counted separately/i);
  assert.match(auditSection, /bank-payment date/i);
  assert.doesNotMatch(auditSection, /current match/i);
  assert.match(appJs, /function getAmazonBankAuditRowsInPeriod\(\)[\s\S]*\.sort\(/);
  assert.match(appJs, /viewAmazonBankAuditReceipt[\s\S]*auditScrollTop[\s\S]*openAmazonBankAuditModal/);
  assert.match(appJs, /onclick="dismissModalToContext\(\)">Back/);

  const scopeSummarySection = sourceSection(
    appJs,
    "function setScopeSummaryText(container, text)",
    "function updateDateFilterSummary()",
  );
  assert.match(scopeSummarySection, /updateAmazonBankAuditButton\(\)/);
  assert.match(appCss, /\.amazonBankAuditBtn/);
  assert.match(appCss, /\.amazonAuditRow/);
  assert.match(appCss, /@media \(max-width: 480px\)[\s\S]*\.amazonSyncOutcomeGrid/);
});

test("manual transaction creation reloads by immutable id and rejects double submit", () => {
  assert.match(appJs, /if\(createTransactionInFlight\) return/);
  assert.match(appJs, /await loadTransactions\(\{ skipAmazonAutoSync: true \}\)/);
  assert.match(appJs, /data\.findIndex\(\(row\) => String\(row\?\.id/);
  assert.doesNotMatch(appJs, /data\.unshift\(\{/);
});

test("transaction history loads in deterministic complete pages", () => {
  assert.match(appJs, /fetchCompleteTransactionHistory/);
  assert.match(appJs, /\.order\("date", \{ ascending: true \}\)\s*\.order\("id", \{ ascending: true \}\)\s*\.range\(/);
  assert.match(appJs, /count: "exact"/);
  assert.match(appJs, /rows\.length !== expectedCount/);
});

test("refreshed edge-function auth replaces the old authorization header", () => {
  assert.match(appJs, /\.\.\.headers,\s*Authorization: `Bearer \$\{refreshed\.session\.access_token\}`/);
  assert.doesNotMatch(appJs, /\.\.\.headers,\s*authorization: `Bearer \$\{refreshed\.session\.access_token\}`/);
});

test("stale receipt signing cannot reopen or overwrite another modal", () => {
  assert.match(appJs, /beginModalAsyncTask/);
  assert.match(appJs, /isCurrentModalAsyncTask\(modalTaskId\)/);
  assert.match(appJs, /invalidateModalAsyncTasks\(\)/);
  assert.match(appJs, /const \{ data: \{ session \} \} = await supabaseClient\.auth\.getSession\(\)/);
});

test("receipt analysis stays bound to its originating transaction", () => {
  assert.match(appJs, /const analysisTransactionId = String\(item\.id\)/);
  assert.match(appJs, /data\[currentIndex\] === item/);
  assert.match(appJs, /isDetectedReceiptContextCurrent/);
  assert.match(appJs, /getAssignedReceiptDiscount\(parsedItems\)/);
});

test("search is find-and-jump navigation and never becomes report scope", () => {
  assert.doesNotMatch(appJs, /activeSearchFilter/);

  const searchSection = sourceSection(
    appJs,
    "function updateSearchResults()",
    "/* ================= CREATE TRANSACTION ================= */",
  );
  assert.match(searchSection, /const matches = getReportIndexes\(\)\.filter/);
  assert.match(searchSection, /applySearchFilter\(\$\{htmlJsString\(item\.id\)\}\)/);
  assert.match(
    searchSection,
    /function applySearchFilter\(transactionId\)[\s\S]*jumpToTransactionById\(transactionId\)/,
  );
  assert.doesNotMatch(searchSection, /applySearchFilter\(\$\{index\}\)/);
  assert.doesNotMatch(searchSection, /updateTotals\(/);
  assert.doesNotMatch(searchSection, /updateProgress\(/);

  const jumpSection = sourceSection(
    appJs,
    "function scrollTransactionCardIntoView()",
    "/* Modal Controls */",
  );
  assert.match(jumpSection, /function getTransactionIndexById\(transactionId\)/);
  assert.match(jumpSection, /data\.findIndex/);
  assert.match(jumpSection, /function jumpToTransactionById\(transactionId\)/);
  assert.match(jumpSection, /getReportIndexes\(\)\.includes\(targetIndex\)/);
  assert.match(jumpSection, /showAppView\("review"\)/);
  assert.match(jumpSection, /scrollTransactionCardIntoView\(\)/);
  assert.match(jumpSection, /transactionReviewPanel/);
  assert.doesNotMatch(jumpSection, /window\.scrollTo\(\{\s*top:\s*0/);
});

test("reports use period-only indexes while queue status remains Review-only", () => {
  const reportIndexesSection = sourceSection(
    appJs,
    "function getReportIndexes()",
    "function getVisibleIndexes(options = {})",
  );
  assert.match(reportIndexesSection, /isTransactionInActivePeriod/);
  assert.doesNotMatch(reportIndexesSection, /activeTransactionTypeFilter/);
  assert.doesNotMatch(reportIndexesSection, /showOnlyUncategorized/);

  const visibleIndexesSection = sourceSection(
    appJs,
    "function getVisibleIndexes(options = {})",
    "/* Navigation */",
  );
  assert.match(visibleIndexesSection, /let filtered = getReportIndexes\(\)/);
  assert.match(visibleIndexesSection, /activeTransactionTypeFilter/);

  const totalsSection = sourceSection(appJs, "function updateTotals()", "/* Progress */");
  const breakdownSection = sourceSection(
    appJs,
    "function showCategoryBreakdown(categoryName)",
    "function toExcelDateValue(value)",
  );
  const exportSection = sourceSection(appJs, "function exportExcel()", "function buildQaReviewRows()");
  const qaSection = sourceSection(appJs, "function buildQaReviewRows()", "function openQaReviewModal()");
  const queueFilterSection = sourceSection(
    appJs,
    "function setReviewQueueFilter(filter)",
    "/* Export */",
  );

  assert.match(totalsSection, /const visible = getReportIndexes\(\)/);
  assert.match(totalsSection, /if\(d\.AccountingExcluded === true\) return/);
  assert.match(totalsSection, /title: "Operating expenses"/);
  assert.match(totalsSection, /title: "Inventory \/ COGS inputs"/);
  assert.match(totalsSection, /title: "Needs tax review"/);
  assert.match(totalsSection, /\["expense", "inventory"\]\.includes\(metadata\.tax_treatment\)/);
  assert.match(totalsSection, /: "review"/);
  assert.match(totalsSection, /showCategoryBreakdown/);
  assert.match(appCss, /\.totalsGroup\.expense/);
  assert.match(appCss, /\.totalsGroup\.inventory/);
  assert.match(appCss, /\.totalsGroup\.review/);
  assert.match(breakdownSection, /const visible = getReportIndexes\(\)/);
  assert.match(exportSection, /const indexes = getReportIndexes\(\)/);
  assert.match(exportSection, /function confirmExportExcel[\s\S]*getReportIndexes\(\)\.filter/);
  assert.match(appJs, /function buildCategorySummaryRows\(rows\)/);
  assert.match(appJs, /"Operating Expense Treatment": taxTreatment === "expense"/);
  assert.match(appJs, /"Current-expense candidate"/);
  assert.match(appJs, /"Undetermined"/);
  assert.match(appJs, /final recognition determined in completed rollforward/);
  assert.match(qaSection, /getReportIndexes\(\)\.forEach/);
  assert.doesNotMatch(queueFilterSection, /updateTotals\(/);
  assert.match(appJs, /Reports use the selected period only/);
});

test("receipt capture is inline and manual attachment names and binds its target", () => {
  const openInboxSection = sourceSection(
    appJs,
    "function openPendingReceiptsModal(options = {})",
    "function resetPendingReceiptCaptureForm()",
  );
  assert.match(openInboxSection, /showAppView\("receipts"\)/);
  assert.match(openInboxSection, /pendingReceiptInlineContent/);
  assert.doesNotMatch(openInboxSection, /modalContent\.innerHTML/);
  assert.doesNotMatch(openInboxSection, /openModal\(/);

  const receiptListSection = sourceSection(
    appJs,
    "async function renderPendingReceiptList()",
    "function openPendingReceiptEdit",
  );
  assert.match(receiptListSection, /Attach to \$\{escapeHtml\(attachTargetLabel\)\}/);
  assert.match(receiptListSection, /currentItem\.id/);
  assert.match(receiptListSection, /currentItem\.AccountingExcluded !== true/);
  assert.match(receiptListSection, /This Amazon item is waiting for its bank match/);

  const attachSection = sourceSection(
    appJs,
    "async function attachPendingReceiptToCurrentTransaction",
    "async function deletePendingReceipt",
  );
  assert.match(attachSection, /targetTransactionId/);
  assert.match(attachSection, /data\.findIndex/);
  assert.match(attachSection, /p_transaction_id: item\.id/);
});

test("the restored single-page shell keeps current receipt and report hooks without visible tabs", () => {
  assert.match(indexHtml, /viewport-fit=cover/);
  assert.match(indexHtml, /class="appTabs compatibilityTabs visuallyHidden"/);
  assert.doesNotMatch(indexHtml, /class="appTabs mobileBottomNav"/);
  assert.match(indexHtml, /class="appGrid"/);
  assert.match(indexHtml, /class="mainColumn"/);
  assert.match(indexHtml, /controlsCard integratedCard/);
  assert.match(indexHtml, /totalsPanel stickyColumn/);
  assert.match(indexHtml, /☰ Quick Actions/);
  assert.match(indexHtml, /id="pendingReceiptInlineContent"/);
  assert.match(indexHtml, /id="pendingReceiptCapturePanel"/);
  assert.match(indexHtml, /id="pendingReceiptFile"[^>]+capture="environment"/);
  assert.match(indexHtml, /id="pendingReceiptList"/);
  assert.match(indexHtml, /id="pendingReceiptInboxHeading"/);
  assert.match(indexHtml, /id="reportScopeSummary"/);
  assert.match(indexHtml, /id="lineItemsSection"[^>]+hidden/);
  assert.match(indexHtml, /id="reviewQueueDisclosure"/);
  assert.match(indexHtml, /id="reviewQueueSummaryCompact"/);
  assert.match(indexHtml, /id="progressDetail"/);
  assert.match(indexHtml, /id="reviewFiltersBtn"[^>]+openReviewFiltersModal\(\)/);
  assert.match(indexHtml, /class="visuallyHidden"[^>]+aria-hidden="true"[^>]+inert/);
  assert.match(
    appJs,
    /if\(requested === "receipts"\)\{[\s\S]*pendingReceiptDate[\s\S]*getTodayInputDate\(\)/,
  );
  assert.match(indexHtml, /id="reportScopeEditBtn"[^>]+onclick="openDateFilterModal\(\)"/);
  assert.doesNotMatch(indexHtml, /reportScopeEditBtn"[^>]+showAppView\('review'\)/);
  assert.match(appJs, /modalTitle\.innerText = "Book Period"/);
  assert.doesNotMatch(appJs, /current filter scope/i);
});

test("scope summaries preserve nested controls and secondary queue states stay discoverable", () => {
  const scopeSummarySection = sourceSection(
    appJs,
    "function setScopeSummaryText(container, text)",
    "function updateDateFilterSummary()",
  );
  assert.match(scopeSummarySection, /if\(!container\.children\.length\)/);
  assert.match(scopeSummarySection, /document\.createElement\("span"\)/);
  assert.match(scopeSummarySection, /container\.prepend\(textTarget\)/);
  assert.doesNotMatch(scopeSummarySection, /reviewSummary\.(?:innerText|textContent)\s*=/);
  assert.match(scopeSummarySection, /AccountingExcluded !== true/);
  assert.match(scopeSummarySection, /waiting for bank match/);
  assert.match(scopeSummarySection, /not in totals/);

  const dashboardSection = sourceSection(
    appJs,
    "function updateReviewDashboard()",
    "function setReviewQueueFilter(filter)",
  );
  assert.match(
    dashboardSection,
    /const primaryButtons = \[\s*\["needs_review"[\s\S]*\["without_receipt"[\s\S]*\["export_ready"/,
  );
  assert.match(
    dashboardSection,
    /const secondaryButtons = \[\s*\["uncategorized"[\s\S]*\["draft_split"[\s\S]*\["unreconciled_source"[\s\S]*\["receipt_unverified"/,
  );
  assert.match(dashboardSection, /<details class="queueStatusDetails"/);
  assert.match(dashboardSection, /<summary class="queueStatusSummary">More queue statuses<\/summary>/);
  assert.match(dashboardSection, /secondaryFilterIsActive \? " open" : ""/);
  assert.match(dashboardSection, /reviewQueueSummaryCompact/);
  assert.match(dashboardSection, /disclosureWasOpen/);
  assert.match(dashboardSection, /activeTransactionTypeFilter !== "all"/);
  assert.doesNotMatch(dashboardSection, /inventoryCogsCallout/);
  assert.doesNotMatch(dashboardSection, /sourceAccountingHoldCallout/);
});

test("reloads refresh scope, drill-downs stay ID-bound, and progress stays concise", () => {
  const loadSection = sourceSection(
    appJs,
    "async function loadTransactions(options = {})",
    "/* ================= SUPABASE ================= */",
  );
  assert.match(
    loadSection,
    /updateProgress\(\);\s*showCard\(\);\s*updateDateFilterSummary\(\);/,
  );

  const breakdownSection = sourceSection(
    appJs,
    "function showCategoryBreakdown(categoryName)",
    "function toExcelDateValue(value)",
  );
  assert.match(
    breakdownSection,
    /jumpToTransactionById\(\$\{htmlJsString\(d\.id\)\}\)/,
  );
  assert.doesNotMatch(breakdownSection, /onclick="jumpToItem\(\$\{i\}\)"/);

  const qaSection = sourceSection(
    appJs,
    "function buildQaReviewRows()",
    "async function connectBank()",
  );
  assert.match(qaSection, /transactionId: item\.id/);
  assert.match(
    qaSection,
    /jumpToTransactionById\(\$\{htmlJsString\(row\.transactionId\)\}\)/,
  );

  const progressSection = sourceSection(
    appJs,
    "function isTransactionFullyCategorized(item)",
    "function updateReviewDashboard()",
  );
  assert.match(progressSection, /item\.Splits\.every/);
  assert.match(progressSection, /category !== "Needs Review"/);
  assert.match(progressSection, /const attention = Math\.max\(0, total - ready\)/);
  assert.match(progressSection, /Math\.round\(\(ready \/ total\) \* 100\)/);
  assert.match(progressSection, /ready to export • \$\{attention\} need attention/);
  assert.doesNotMatch(progressSection, /fully categorized/);
  assert.doesNotMatch(
    progressSection,
    /total - \(summary\.counts\.unprocessed \|\| 0\)/,
  );
});

test("Review filters apply period and queue status together while reports remain period-only", () => {
  const reviewFilterSection = sourceSection(
    appJs,
    "function openReviewFiltersModal()",
    "function applyDateFilterFromModal()",
  );
  assert.match(reviewFilterSection, /modalTitle\.innerText = "Review Filters"/);
  assert.match(reviewFilterSection, /id="modalReviewYearFilter"/);
  assert.match(reviewFilterSection, /id="modalReviewStartDateFilter"/);
  assert.match(reviewFilterSection, /id="modalReviewEndDateFilter"/);
  assert.match(reviewFilterSection, /id="modalReviewTransactionFilter"/);
  assert.match(reviewFilterSection, /clearReviewFiltersFromModal\(\)/);
  assert.match(reviewFilterSection, /activeYearFilter = yearValue \|\| null/);
  assert.match(reviewFilterSection, /activeStartDateFilter = startValue \|\| null/);
  assert.match(reviewFilterSection, /activeEndDateFilter = endValue \|\| null/);
  assert.match(reviewFilterSection, /activeTransactionTypeFilter = statusValue/);
  assert.match(
    reviewFilterSection,
    /updateTotals\(\);\s*updateProgress\(\);\s*showCard\(\);\s*updateDateFilterSummary\(\);/,
  );
  assert.match(reviewFilterSection, /function clearReviewFiltersFromModal\(\)\{[\s\S]*clearDateFilter\(\)/);

  const reportPeriodSection = sourceSection(
    appJs,
    "function applyDateFilterFromModal()",
    "function getTransactionTypeFilterLabel",
  );
  assert.match(reportPeriodSection, /startVal && endVal && startVal > endVal/);
  assert.match(reportPeriodSection, /Start date must be on or before end date/);

  const reportIndexesSection = sourceSection(
    appJs,
    "function getReportIndexes()",
    "function getVisibleIndexes(options = {})",
  );
  assert.match(reportIndexesSection, /isTransactionInActivePeriod/);
  assert.doesNotMatch(reportIndexesSection, /activeTransactionTypeFilter/);
});

test("each purchase restores the original action hierarchy while retaining guarded next-task logic", () => {
  const actionSection = sourceSection(
    appJs,
    "function getPrimaryReviewTask(item, readiness, receiptBusy)",
    "function generateCategoryButtons()",
  );
  const draftPosition = actionSection.indexOf('readiness.state === "draft_split"');
  const categoryPosition = actionSection.indexOf("!isTransactionFullyCategorized(item)");
  const missingReceiptPosition = actionSection.indexOf("&& !item.receipt_url");
  const unverifiedPosition = actionSection.indexOf("&& !item.receipt_verified");
  const readyPosition = actionSection.indexOf('readiness.state === "export_ready"');
  const stagedPosition = actionSection.indexOf("item.AccountingExcluded === true", readyPosition);
  assert.ok(draftPosition >= 0 && draftPosition < categoryPosition);
  assert.ok(categoryPosition < missingReceiptPosition);
  assert.ok(missingReceiptPosition < unverifiedPosition);
  assert.ok(unverifiedPosition < readyPosition);
  assert.ok(readyPosition < stagedPosition);

  assert.match(
    actionSection,
    /function renderCategories\(item = data\[currentIndex\] \|\| \{\}, readiness = getReadinessAssessment\(item\)\)/,
  );
  assert.match(actionSection, /class="workflowSection legacyReviewWorkflow"/);
  assert.match(actionSection, />Navigation<\/div>/);
  assert.match(actionSection, />Categorization Actions<\/div>/);
  assert.match(actionSection, />Tools<\/div>/);
  assert.match(actionSection, />Receipt Actions<\/div>/);
  assert.match(actionSection, /Receipt linking will open after this Amazon item matches its bank payment/);
  assert.match(actionSection, /isManuallyDeletableTransaction\(item\)/);
  assert.match(actionSection, /categorySavePending/);
  assert.match(actionSection, /openCategoryModal\(\)/);
  assert.match(actionSection, /openSplitModal\(\)/);
  assert.match(actionSection, /askAI\(\)/);
  assert.match(actionSection, /viewReceipt\(\)/);
  assert.match(actionSection, /setReceiptVerification\(/);
  assert.match(actionSection, /removeReceipt\(\)/);
  assert.match(actionSection, /deleteTransaction\(\)/);
  assert.match(actionSection, /goBack\(\)/);
  assert.match(actionSection, /goNext\(\)/);
  assert.equal((actionSection.match(/id="receiptUploadInput"/g) || []).length, 1);
});

test("the current purchase keeps facts compact and only reveals real split lines", () => {
  const showCardSection = sourceSection(
    appJs,
    "function showCard()",
    "/* Totals */",
  );
  assert.match(showCardSection, /const lineItemsSection = document\.getElementById\("lineItemsSection"\)/);
  assert.match(showCardSection, /lineItemsSection\.hidden = true/);
  assert.match(showCardSection, /lineItemsSection\.hidden = !hasSplitLines/);
  assert.match(showCardSection, /<summary>Why this needs attention<\/summary>/);
  assert.match(showCardSection, /Waiting for bank match/);
  assert.match(showCardSection, /Inventory \/ later COGS — not current expense/);
  assert.match(showCardSection, /Current expense/);
  assert.match(showCardSection, /Mixed treatment/);
  assert.match(showCardSection, /Needs tax review/);
  assert.doesNotMatch(showCardSection, /Book year \$\{taxYear\}/);
  assert.match(showCardSection, /renderCategories\(item, readiness\)/);
});

test("native disclosures do not trigger card swipes and export keeps provisional COGS honest", () => {
  const swipeSection = sourceSection(
    appJs,
    "function shouldIgnoreSwipeStart(event)",
    'transactionReviewPanel.addEventListener("touchstart"',
  );
  assert.match(swipeSection, /textarea, summary, a/);

  const preflightSection = sourceSection(
    appJs,
    "function exportExcel()",
    "function confirmExportExcel(mode = \"scope\")",
  );
  assert.match(preflightSection, /Inventory is not a current expense/);
  assert.match(preflightSection, /provisional COGS/);
  assert.match(preflightSection, /beginning inventory/);
  assert.match(preflightSection, /ending inventory/);
});

test("receipt capture and evidence stay compact until the user opens them", () => {
  const pendingListSection = sourceSection(
    appJs,
    "async function renderPendingReceiptList()",
    "function openPendingReceiptEdit",
  );
  assert.match(pendingListSection, /pendingReceiptInboxHeading/);
  assert.match(pendingListSection, /<details\s+class="pendingReceiptItem namedDisclosure receiptRowDisclosure"/);
  assert.match(pendingListSection, /<span class="disclosureMeta">Actions<\/span>/);

  const captureSection = sourceSection(
    appJs,
    "function updatePendingReceiptFileStatus()",
    "function setPendingReceiptSaving",
  );
  assert.match(captureSection, /pendingReceiptCapturePanel/);
  assert.match(captureSection, /capturePanel\.hidden = !file/);

  const cancelEditSection = sourceSection(
    appJs,
    "function cancelPendingReceiptEdit(pendingReceiptId)",
    "function setPendingReceiptEditSaving",
  );
  assert.match(cancelEditSection, /item\.dataset\.originalMerchant/);
  assert.match(cancelEditSection, /item\.dataset\.originalDate/);
  assert.match(cancelEditSection, /item\.dataset\.originalAmount/);

  const evidenceSection = sourceSection(
    appJs,
    "function renderUnlinkedSourceReceiptEvidence()",
    "async function viewUnlinkedSourceReceipt",
  );
  assert.match(evidenceSection, /<details class="namedDisclosure unlinkedSourceReceiptDisclosure">/);
  assert.match(evidenceSection, /Bank receipts needing item assignment/);
});
