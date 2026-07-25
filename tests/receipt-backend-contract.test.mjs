import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL(
    "../supabase/migrations/202607250002_atomic_receipt_matching.sql",
    import.meta.url,
  ),
  "utf8",
);
const lifecycleMigration = readFileSync(
  new URL(
    "../supabase/migrations/202607250003_atomic_receipt_lifecycle.sql",
    import.meta.url,
  ),
  "utf8",
);
const matcher = readFileSync(
  new URL("../supabase/functions/_shared/pending-receipts.ts", import.meta.url),
  "utf8",
);
const matcherEndpoint = readFileSync(
  new URL(
    "../supabase/functions/match-pending-receipts/index.ts",
    import.meta.url,
  ),
  "utf8",
);
const appJs = readFileSync(
  new URL("../assets/app.js", import.meta.url),
  "utf8",
);

test("pending receipt attachment uses one service-only database RPC", () => {
  assert.match(
    migration,
    /create or replace function public\.match_pending_receipt_to_transaction/i,
  );
  assert.match(migration, /security definer/i);
  assert.match(
    migration,
    /revoke all on function public\.match_pending_receipt_to_transaction[\s\S]*from public, anon, authenticated/i,
  );
  assert.match(
    migration,
    /update public\.transactions[\s\S]*update public\.pending_receipts/i,
  );
  assert.match(
    matcher,
    /\.rpc\("match_pending_receipt_to_transaction"/,
  );
  assert.doesNotMatch(
    matcher,
    /\.from\("transactions"\)[\s\S]{0,200}\.update\(/,
  );
});

test("manual receipt attachment derives the authenticated user inside its RPC", () => {
  assert.match(
    migration,
    /create or replace function public\.attach_pending_receipt_to_transaction\(\s*p_pending_receipt_id uuid,\s*p_transaction_id uuid\s*\)/i,
  );
  assert.match(
    migration,
    /v_authenticated_user_id := auth\.uid\(\)/i,
  );
  assert.match(
    migration,
    /return public\.match_pending_receipt_to_transaction\(\s*v_authenticated_user_id,\s*p_pending_receipt_id,\s*p_transaction_id/i,
  );
  assert.match(
    migration,
    /grant execute on function public\.attach_pending_receipt_to_transaction\(\s*uuid,\s*uuid\s*\) to authenticated/i,
  );
  assert.doesNotMatch(
    migration,
    /attach_pending_receipt_to_transaction\(\s*p_user_id/i,
  );
  assert.match(
    appJs,
    /\.rpc\("attach_pending_receipt_to_transaction",\s*\{\s*p_pending_receipt_id:\s*pendingReceiptId,\s*p_transaction_id:\s*item\.id\s*\}\)/,
  );
});

test("matcher endpoint exposes atomic RPC failures as partial failures", () => {
  assert.match(matcherEndpoint, /const partialFailure = result\.errors\.length > 0/);
  assert.match(matcherEndpoint, /success: !partialFailure/);
  assert.match(matcherEndpoint, /status: partialFailure \? 207 : 200/);
});

test("receipt verification invariants are enforced and audit fields are server-owned", () => {
  assert.match(
    migration,
    /create trigger transactions_initialize_receipt_verification[\s\S]*before insert/i,
  );
  assert.match(
    migration,
    /before update of[\s\S]*receipt_verified_at,[\s\S]*receipt_verified_by/i,
  );
  assert.match(
    migration,
    /new\.receipt_verified_at := now\(\);[\s\S]*new\.receipt_verified_by := v_authenticated_user_id/i,
  );
  assert.match(
    migration,
    /new\.receipt_verified_at := old\.receipt_verified_at;[\s\S]*new\.receipt_verified_by := old\.receipt_verified_by/i,
  );
  assert.match(
    migration,
    /constraint transactions_receipt_verification_state_check[\s\S]*receipt_verified[\s\S]*nullif\(btrim\(receipt_url\), ''\) is not null/i,
  );
});

test("authenticated transaction deletion restores matched inbox receipts atomically", () => {
  assert.match(
    lifecycleMigration,
    /create or replace function public\.delete_owned_transaction\(\s*p_transaction_id uuid\s*\)\s*returns jsonb/i,
  );
  assert.match(
    lifecycleMigration,
    /delete_owned_transaction[\s\S]*v_authenticated_user_id := auth\.uid\(\)/i,
  );
  assert.match(
    lifecycleMigration,
    /delete_owned_transaction[\s\S]*update public\.pending_receipts[\s\S]*status = 'pending'[\s\S]*delete from public\.transactions/i,
  );
  assert.match(
    lifecycleMigration,
    /grant execute on function public\.delete_owned_transaction\(\s*uuid\s*\) to authenticated/i,
  );
  assert.doesNotMatch(
    lifecycleMigration,
    /delete_owned_transaction\(\s*p_user_id/i,
  );
});

test("ordinary receipt replacement or detach restores inbox evidence and reports cleanup", () => {
  assert.match(
    lifecycleMigration,
    /create or replace function public\.set_owned_transaction_receipt\(\s*p_transaction_id uuid,\s*p_new_receipt_url text\s*\)\s*returns jsonb/i,
  );
  assert.match(
    lifecycleMigration,
    /set_owned_transaction_receipt[\s\S]*v_authenticated_user_id := auth\.uid\(\)/i,
  );
  assert.match(
    lifecycleMigration,
    /set_owned_transaction_receipt[\s\S]*update public\.pending_receipts[\s\S]*status = 'pending'[\s\S]*matched_transaction_id = null[\s\S]*update public\.transactions[\s\S]*receipt_url = v_new_receipt_url/i,
  );
  assert.match(
    lifecycleMigration,
    /grant execute on function public\.set_owned_transaction_receipt\(\s*uuid,\s*text\s*\) to authenticated/i,
  );
  assert.doesNotMatch(
    lifecycleMigration,
    /set_owned_transaction_receipt\(\s*p_user_id/i,
  );
});

test("format repair keeps matched inbox evidence linked and advances its path", () => {
  assert.match(
    lifecycleMigration,
    /create or replace function public\.repair_owned_transaction_receipt_file\(\s*p_transaction_id uuid,\s*p_new_receipt_url text\s*\)\s*returns jsonb/i,
  );
  assert.match(
    lifecycleMigration,
    /repair_owned_transaction_receipt_file[\s\S]*update public\.pending_receipts\s*set receipt_url = v_new_receipt_url[\s\S]*matched_transaction_id = p_transaction_id[\s\S]*status = 'matched'[\s\S]*receipt_url = v_previous_receipt_url/i,
  );
  assert.match(
    lifecycleMigration,
    /receipt repair must use a new storage path/i,
  );
  assert.match(
    lifecycleMigration,
    /grant execute on function public\.repair_owned_transaction_receipt_file\(\s*uuid,\s*text\s*\) to authenticated/i,
  );
  assert.doesNotMatch(
    lifecycleMigration,
    /repair_owned_transaction_receipt_file\(\s*p_user_id/i,
  );
});

test("receipt lifecycle RPCs return an explicit storage decision contract", () => {
  for (const key of [
    "previous_receipt_url",
    "receipt_restored_to_inbox",
    "preserve_previous_receipt_storage",
    "delete_previous_receipt_storage",
    "storage_cleanup_path",
  ]) {
    assert.match(lifecycleMigration, new RegExp(`'${key}'`, "i"));
  }
});

test("receipt lifecycle RPCs are authenticated security-definer boundaries", () => {
  const rpcSignatures = [
    ["set_owned_transaction_receipt", "uuid,\\s*text"],
    ["repair_owned_transaction_receipt_file", "uuid,\\s*text"],
    ["delete_owned_transaction", "uuid"],
  ];

  for (const [name, argumentTypes] of rpcSignatures) {
    assert.match(
      lifecycleMigration,
      new RegExp(
        `create or replace function public\\.${name}[\\s\\S]*?security definer[\\s\\S]*?set search_path = pg_catalog, public`,
        "i",
      ),
    );
    assert.match(
      lifecycleMigration,
      new RegExp(
        `revoke all on function public\\.${name}\\(\\s*${argumentTypes}\\s*\\) from public, anon, authenticated`,
        "i",
      ),
    );
  }

  assert.equal(
    lifecycleMigration.match(/v_authenticated_user_id := auth\.uid\(\)/gi)
      ?.length,
    3,
  );
  assert.doesNotMatch(lifecycleMigration, /\bp_user_id\b/i);
});

test("frontend receipt attach, repair, detach, and delete use lifecycle RPC contracts", () => {
  assert.match(appJs, /runOwnedTransactionRpc\("set_owned_transaction_receipt"/);
  assert.match(appJs, /runOwnedTransactionRpc\("repair_owned_transaction_receipt_file"/);
  assert.match(appJs, /runOwnedTransactionRpc\("delete_owned_transaction"/);
  assert.match(appJs, /receiptChange\.storage_cleanup_path/);
  assert.match(appJs, /deletionResult\.storage_cleanup_path/);
  assert.doesNotMatch(
    appJs,
    /\.from\("transactions"\)\s*\.delete\(\)\s*\.eq\("id",\s*id\)/,
  );
});
