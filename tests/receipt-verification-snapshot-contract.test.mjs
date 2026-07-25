import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const migration = fs.readFileSync(
  new URL(
    "../supabase/migrations/202607250007_receipt_verification_snapshot.sql",
    import.meta.url
  ),
  "utf8"
);
const lockdownMigration = fs.readFileSync(
  new URL(
    "../supabase/migrations/202607250010_post_frontend_lockdown.sql",
    import.meta.url
  ),
  "utf8"
);
const appJs = fs.readFileSync(
  new URL("../assets/app.js", import.meta.url),
  "utf8"
);
const domainJs = fs.readFileSync(
  new URL("../assets/app-domain.js", import.meta.url),
  "utf8"
);

test("receipt verification is authenticated, row-locked, and bound to the reviewed path", () => {
  assert.match(
    migration,
    /set_owned_transaction_receipt_verification\s*\(\s*p_transaction_id uuid,\s*p_expected_receipt_url text,\s*p_verified boolean/s
  );
  assert.match(migration, /v_authenticated_user_id := auth\.uid\(\)/);
  assert.match(migration, /for update/);
  assert.match(
    migration,
    /v_current_receipt_url is not distinct from v_expected_receipt_url/
  );
  assert.match(
    migration,
    /receipt_url is not distinct from v_expected_receipt_url/
  );
  assert.match(migration, /'matched_expected_receipt'/);
});

test("authenticated clients cannot bypass the path-bound verification RPC", () => {
  assert.match(
    lockdownMigration,
    /revoke insert, update, delete on table public\.transactions from authenticated/s
  );
  assert.match(
    lockdownMigration,
    /grant update \(\s*category,\s*splits,\s*review_status,\s*deduction_status,\s*review_note\s*\) on table public\.transactions to authenticated/s
  );
  assert.doesNotMatch(
    lockdownMigration,
    /grant (?:insert|update) \([^)]*receipt_(?:url|verified|verified_at|verified_by)/is
  );
  assert.match(
    migration,
    /grant execute on function\s*public\.set_owned_transaction_receipt_verification\(uuid, text, boolean\)\s*to authenticated/s
  );
});

test("receipt lifecycle RPCs serialize with source reconciliation and reject hidden rows", () => {
  const advisoryLocks = migration.match(
    /pg_advisory_xact_lock\(\s*hashtextextended\(v_authenticated_user_id::text, 0\)\s*\)/g
  ) || [];
  assert.equal(advisoryLocks.length, 4);

  for(const functionName of [
    "set_owned_transaction_receipt",
    "repair_owned_transaction_receipt_file",
    "delete_owned_transaction",
    "set_owned_transaction_receipt_verification",
  ]){
    const start = migration.indexOf(
      `create or replace function public.${functionName}(`
    );
    assert.notEqual(start, -1, `${functionName} should be defined`);
    const nextFunction = migration.indexOf("\ncreate or replace function public.", start + 20);
    const body = migration.slice(start, nextFunction === -1 ? undefined : nextFunction);
    assert.match(body, /pg_advisory_xact_lock/);
    assert.match(body, /v_superseded_at is not null/);
  }

  assert.match(
    migration,
    /rename to delete_owned_transaction_internal_202607250003/
  );
  assert.match(
    migration,
    /delete_owned_transaction[\s\S]*coalesce\(nullif\(btrim\(v_source\), ''\), 'manual'\) <> 'manual'[\s\S]*Source-managed transactions cannot be deleted individually/i
  );
  assert.match(
    migration,
    /delete_owned_transaction[\s\S]*amazon_plaid_reconciliations[\s\S]*difference_transaction_id = p_transaction_id/i
  );
});

test("the browser sends an id and exact receipt snapshot and applies authoritative state", () => {
  assert.match(
    appJs,
    /Api\.setReceiptVerification\(\s*item\.id,\s*expectedReceiptUrl,\s*isVerified\s*\)/
  );
  assert.match(appJs, /p_expected_receipt_url: expectedReceiptUrl/);
  assert.match(appJs, /applyAuthoritativeReceiptState\(item, savedVerification\)/);
  assert.match(appJs, /savedVerification\.matched_expected_receipt !== true/);
  assert.match(
    appJs,
    /data\.find\(\(row\) => String\(row\?\.id \|\| ""\) === requestedTransactionId\)/,
  );
  assert.match(
    appJs,
    /expectedReceiptPath[\s\S]*String\(item\.receipt_url\) !== String\(expectedReceiptPath\)/,
  );
  assert.match(
    appJs,
    /setReceiptVerification\(true, \$\{htmlJsString\(item\.id\)\}, \$\{htmlJsString\(receiptPath\)\}\)/,
  );
});

test("one transaction-level lock covers every receipt lifecycle action", () => {
  assert.match(appJs, /const receiptMutationTransactionIds = new Set\(\)/);
  for(const functionName of [
    "attachPendingReceiptToCurrentTransaction",
    "deleteTransaction",
    "attachReceipt",
    "setReceiptVerification",
    "removeReceipt",
    "analyzeSplitReceipt",
  ]){
    const start = appJs.indexOf(`async function ${functionName}`);
    assert.notEqual(start, -1, `${functionName} should exist`);
    const nextFunction = appJs.indexOf("\nasync function ", start + 20);
    const body = appJs.slice(start, nextFunction === -1 ? undefined : nextFunction);
    assert.match(
      body,
      /beginReceiptMutation\(/,
      `${functionName} should acquire the shared receipt lock`
    );
    assert.match(
      body,
      /finishReceiptMutation\(/,
      `${functionName} should release the shared receipt lock`
    );
  }
  assert.match(domainJs, /transaction\.ReceiptMutationPending === true/);
});

test("the browser only offers generic deletion for manual transactions", () => {
  assert.match(appJs, /function isManuallyDeletableTransaction\(item\)/);
  assert.match(
    appJs,
    /if\(!isManuallyDeletableTransaction\(item\)\)[\s\S]*managed by a connected source/i
  );
  assert.match(
    appJs,
    /manuallyDeletable \?[\s\S]*Delete Manual Transaction[\s\S]*Source Managed/i
  );
});
