import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const migration = await readFile(
  new URL(
    "supabase/migrations/202607250004_atomic_plaid_visibility.sql",
    root,
  ),
  "utf8",
);
const syncSource = await readFile(
  new URL("supabase/functions/_shared/plaid-sync.ts", root),
  "utf8",
);
const webhookSource = await readFile(
  new URL("supabase/functions/plaid-webhook/index.ts", root),
  "utf8",
);

test("Plaid source rows and visibility commit in one service-only RPC", () => {
  assert.match(
    migration,
    /create or replace function public\.reconcile_plaid_transaction_visibility\(\s*p_user_id uuid,\s*p_item_id text,\s*p_included_plaid_transaction_ids text\[\],\s*p_excluded_plaid_transaction_ids text\[\],\s*p_transaction_rows jsonb\s*\)/i,
  );
  assert.match(
    migration,
    /jsonb_array_elements\(coalesce\(p_transaction_rows, '\[\]'::jsonb\)\)[\s\S]*insert into public\.transactions as existing[\s\S]*on conflict \(plaid_transaction_id\)/i,
  );
  assert.match(
    syncSource,
    /\.rpc\("reconcile_plaid_transaction_visibility"[\s\S]*p_transaction_rows: rows/i,
  );
  assert.doesNotMatch(
    syncSource,
    /\.from\("transactions"\)\s*\.upsert\(/i,
  );
  assert.match(
    migration,
    /revoke all on function public\.reconcile_plaid_transaction_visibility\(\s*uuid,\s*text,\s*text\[\],\s*text\[\],\s*jsonb\s*\) from public, anon, authenticated/i,
  );
  assert.match(
    migration,
    /grant execute on function public\.reconcile_plaid_transaction_visibility\(\s*uuid,\s*text,\s*text\[\],\s*text\[\],\s*jsonb\s*\) to service_role/i,
  );
});

test("Plaid lock order and ownership are fail closed", () => {
  assert.match(
    migration,
    /pg_advisory_xact_lock\(hashtextextended\(p_user_id::text, 0\)\)[\s\S]*from public\.pending_receipts[\s\S]*for update;[\s\S]*from public\.transactions[\s\S]*for update;/i,
  );
  assert.match(
    migration,
    /where existing\.user_id = p_user_id\s+returning id into v_upserted_transaction_id;[\s\S]*Plaid transaction id is already owned by another user/i,
  );
});

test("material Plaid source changes invalidate stale tax readiness", () => {
  const sourceUpsert = migration.match(
    /insert into public\.transactions as existing \([\s\S]*?v_transaction_row_count := v_transaction_row_count \+ 1;/i,
  )?.[0] || "";
  assert.doesNotMatch(sourceUpsert, /category\s*=/i);
  assert.match(
    sourceUpsert,
    /existing\.amount is distinct from excluded\.amount\s+or existing\.date is distinct from excluded\.date\s+or existing\.pending is distinct from excluded\.pending[\s\S]*then '\[\]'::jsonb/i,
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

test("pending bank authorizations are retained as hidden audit rows", () => {
  assert.match(
    migration,
    /case when v_incoming_pending then 'plaid_pending' else null end/i,
  );
  assert.match(
    migration,
    /elsif coalesce\(v_transaction\.pending, false\) then[\s\S]*v_pending_transaction_ids := array_append/i,
  );
  assert.match(
    migration,
    /when id = any\(v_pending_transaction_ids\) then 'plaid_pending'/i,
  );
});

test("mapped Plaid changes atomically recompute Amazon differences", () => {
  assert.match(
    migration,
    /from public\.amazon_plaid_reconciliations as mapping[\s\S]*mapping\.active[\s\S]*transaction_row\.plaid_transaction_id =\s*any\(v_included_plaid_transaction_ids\)/i,
  );
  assert.match(
    migration,
    /public\.reconcile_amazon_plaid_visibility\(\s*p_user_id,\s*v_mapped_order_ids,\s*v_mapped_matches,\s*'\[\]'::jsonb,\s*true,\s*array\[\]::uuid\[\]\s*\)/i,
  );
});

test("public Plaid webhook bounds the exact body before verification", () => {
  assert.match(
    webhookSource,
    /const MAX_PLAID_WEBHOOK_BODY_BYTES = 256 \* 1024/,
  );
  assert.match(
    webhookSource,
    /rawBody = await readRequestTextWithLimit\(\s*req,\s*MAX_PLAID_WEBHOOK_BODY_BYTES,\s*\)/,
  );
  assert.match(
    webhookSource,
    /error instanceof HttpError \? error\.status : 400/,
  );
  assert.match(
    webhookSource,
    /verifyPlaidWebhook\(\{[\s\S]*rawBody,/,
  );
  assert.doesNotMatch(webhookSource, /await req\.text\(\)/);
  assert(
    webhookSource.indexOf("readRequestTextWithLimit") <
      webhookSource.indexOf("verifyPlaidWebhook({"),
    "body limit must run before signature verification or key lookup",
  );
});
