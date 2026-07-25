import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const quotaMigration = fs.readFileSync(
  "supabase/migrations/202607250009_ai_operation_quotas.sql",
  "utf8",
);
const askAi = fs.readFileSync("supabase/functions/ask-ai/index.ts", "utf8");
const analyzeReceipt = fs.readFileSync(
  "supabase/functions/analyze-receipt/index.ts",
  "utf8",
);
const receiptFile = fs.readFileSync(
  "supabase/functions/analyze-receipt/receipt-file.ts",
  "utf8",
);
const appJs = fs.readFileSync("assets/app.js", "utf8");

test("AI quota state and consumer RPC are service-only", () => {
  assert.match(quotaMigration, /alter table public\.ai_operation_usage enable row level security/i);
  assert.match(quotaMigration, /force row level security/i);
  assert.match(
    quotaMigration,
    /revoke all on table public\.ai_operation_usage\s+from public, anon, authenticated/i,
  );
  assert.match(
    quotaMigration,
    /revoke all on function public\.consume_ai_operation_quota[\s\S]+from public, anon, authenticated, service_role/i,
  );
  assert.match(
    quotaMigration,
    /grant execute on function public\.consume_ai_operation_quota[\s\S]+to service_role/i,
  );
});

test("AI categorization and receipt OCR enforce per-user quotas before model calls", () => {
  assert.match(askAi, /enforceAiUsageLimit\(serviceClient, user\.id/);
  assert.match(askAi, /operation: "ask-ai"/);
  assert.match(askAi, /parseJsonBody\(req, 32 \* 1024\)/);
  assert.match(analyzeReceipt, /enforceAiUsageLimit\(serviceClient, user\.id/);
  assert.match(analyzeReceipt, /operation: "analyze-receipt"/);
});

test("receipt files are bounded in both the browser and the trusted analyzer", () => {
  assert.match(appJs, /MAX_RECEIPT_UPLOAD_BYTES = 8 \* 1024 \* 1024/);
  assert.match(receiptFile, /MAX_RECEIPT_FILE_BYTES = 8 \* 1024 \* 1024/);
  assert.match(receiptFile, /MAX_RECEIPT_PDF_PAGES = 12/);
  assert.match(analyzeReceipt, /readResponseBytesWithLimit/);
  assert.doesNotMatch(analyzeReceipt, /response\.arrayBuffer\(\)/);
  assert.match(analyzeReceipt, /estimatePdfPageCount/);
});
