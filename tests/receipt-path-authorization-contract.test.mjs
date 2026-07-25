import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL(
    "../supabase/migrations/202607250005_receipt_path_authorization.sql",
    import.meta.url,
  ),
  "utf8",
);
const lockdownMigration = readFileSync(
  new URL(
    "../supabase/migrations/202607250010_post_frontend_lockdown.sql",
    import.meta.url,
  ),
  "utf8",
);
const analyzer = readFileSync(
  new URL("../supabase/functions/analyze-receipt/index.ts", import.meta.url),
  "utf8",
);
const authorization = readFileSync(
  new URL(
    "../supabase/functions/analyze-receipt/receipt-authorization.ts",
    import.meta.url,
  ),
  "utf8",
);

test("receipt lifecycle wrappers accept only transaction-bound direct object keys", () => {
  assert.match(
    migration,
    /create or replace function public\.is_direct_transaction_receipt_path/i,
  );
  assert.match(
    migration,
    /\^receipts\/[\s\S]*p_transaction_id::text[\s\S]*\[0-9a-f\]\{8\}[\s\S]*\[.\]\[a-z0-9\]\{1,10\}\$/i,
  );
  assert.match(
    migration,
    /create function public\.set_owned_transaction_receipt[\s\S]*not public\.is_direct_transaction_receipt_path\([\s\S]*p_new_receipt_url,[\s\S]*p_transaction_id[\s\S]*set_owned_transaction_receipt_internal_202607250003/i,
  );
  assert.match(
    migration,
    /create function public\.repair_owned_transaction_receipt_file[\s\S]*not public\.is_direct_transaction_receipt_path\([\s\S]*p_new_receipt_url,[\s\S]*p_transaction_id[\s\S]*repair_owned_transaction_receipt_file_internal_202607250003/i,
  );
  assert.match(
    migration,
    /revoke all on function[\s\S]*internal_202607250003[\s\S]*from public, anon, authenticated, service_role/i,
  );
});

test("authenticated clients cannot bypass transaction receipt or delete lifecycle RPCs", () => {
  assert.match(
    lockdownMigration,
    /revoke insert, update, delete on table public\.transactions from authenticated/i,
  );
  assert.match(
    lockdownMigration,
    /grant insert \(\s*user_id,\s*date,\s*name,\s*merchant_name,\s*amount,\s*category,\s*splits,\s*review_status,\s*deduction_status,\s*review_note\s*\) on table public\.transactions to authenticated/i,
  );
  assert.match(
    lockdownMigration,
    /grant update \(\s*category,\s*splits,\s*review_status,\s*deduction_status,\s*review_note\s*\) on table public\.transactions to authenticated/i,
  );
  assert.doesNotMatch(
    lockdownMigration,
    /grant (?:insert|update) \([^)]*(?:receipt_url|receipt_verified|plaid_transaction_id|amazon_business_order_id|superseded_at|pending)/is,
  );
  assert.match(
    migration,
    /create trigger transactions_validate_receipt_insert_path[\s\S]*before insert on public\.transactions/i,
  );
});

test("pending receipt paths and match state are immutable to authenticated callers", () => {
  assert.match(
    migration,
    /create or replace function public\.is_canonical_pending_receipt_path/i,
  );
  assert.match(
    migration,
    /\^receipts\/pending\/[\s\S]*p_user_id::text[\s\S]*p_pending_receipt_id::text/i,
  );
  assert.match(
    migration,
    /create trigger pending_receipts_validate_insert_path[\s\S]*before insert on public\.pending_receipts/i,
  );
  assert.match(
    migration,
    /new\.status is distinct from 'pending'[\s\S]*new\.matched_transaction_id is not null/i,
  );
  assert.match(
    lockdownMigration,
    /revoke update on table public\.pending_receipts from authenticated[\s\S]*grant update \(\s*receipt_file_name,\s*merchant_name,\s*purchase_date,\s*amount\s*\)/i,
  );
  assert.match(
    lockdownMigration,
    /using \(auth\.uid\(\) = user_id and status = 'pending'\)/i,
  );
});

test("analyzer authorizes the stored receipt binding before service-role signing", () => {
  const authorizationCall = analyzer.indexOf(
    "await authorizeOwnedReceiptPath(serviceClient",
  );
  const signingCall = analyzer.indexOf(
    "await createReceiptSignedUrl(serviceClient, receiptPath)",
  );

  assert.ok(authorizationCall >= 0);
  assert.ok(signingCall > authorizationCall);
  assert.match(
    authorization,
    /\.from\("pending_receipts"\)[\s\S]*\.eq\("id", binding\.pendingReceiptId\)[\s\S]*\.eq\("user_id", userId\)[\s\S]*\.eq\("matched_transaction_id", transactionId\)[\s\S]*\.eq\("status", "matched"\)[\s\S]*\.eq\("receipt_url", storedReceiptUrl\)/,
  );
  assert.match(
    authorization,
    /receipts\/\$\{[\s\S]*escapeRegExp\(normalizedTransactionId\)[\s\S]*\}\(\?:-\$\{UUID_PATTERN\}\)/,
  );
  assert.match(
    authorization,
    /receipts\/pending\/\$\{[\s\S]*escapeRegExp\(normalizedUserId\)[\s\S]*\}\/\(\$\{UUID_PATTERN\}\)/,
  );
});
