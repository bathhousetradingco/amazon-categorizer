import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const source = await readFile(
  new URL("supabase/functions/exchange-token/index.ts", root),
  "utf8",
);

test("Plaid onboarding separates user authentication from privileged storage", () => {
  assert.match(
    source,
    /const authClient = createClient\(SUPABASE_URL, SUPABASE_ANON_KEY,\s*\{\s*global: \{ headers: \{ Authorization: authHeader \} \},\s*\}\);/,
  );
  assert.match(
    source,
    /const \{ data: \{ user \}, error: authError \} = await authClient\.auth\s*\.getUser\(\)/,
  );
  assert.match(
    source,
    /const supabase = createClient\(SUPABASE_URL, SERVICE_ROLE\);/,
  );
  assert.doesNotMatch(
    source,
    /createClient\(SUPABASE_URL, SERVICE_ROLE,\s*\{[\s\S]*?Authorization: authHeader/,
  );
});

test("Plaid account lookup and update cannot cross user ownership", () => {
  assert.match(
    source,
    /\.from\("plaid_accounts"\)\s*\.select\("id, cursor"\)\s*\.eq\("item_id", item_id\)\s*\.eq\("user_id", user\.id\)\s*\.maybeSingle\(\)/,
  );
  assert.match(
    source,
    /\.from\("plaid_accounts"\)\s*\.update\([\s\S]*?\)\s*\.eq\("id", existingAccount\.id\)\s*\.eq\("user_id", user\.id\)/,
  );
  assert.match(
    source,
    /\.from\("plaid_accounts"\)\s*\.insert\(\{\s*user_id: user\.id,/,
  );
});

test("Plaid onboarding reports an incomplete initial sync honestly", () => {
  assert.match(
    source,
    /const partialFailure = syncResult\.errors\.length > 0/,
  );
  assert.match(
    source,
    /success: !partialFailure,\s*connection_established: true,\s*partial_failure: partialFailure/,
  );
  assert.match(source, /sync_errors: syncResult\.errors/);
  assert.match(source, /status: partialFailure \? 207 : 200/);
});
