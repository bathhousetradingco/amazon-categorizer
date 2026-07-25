import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const migration = fs.readFileSync(
  new URL(
    "../supabase/migrations/202607250008_owned_product_lookups.sql",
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
const analyzeReceipt = fs.readFileSync(
  new URL("../supabase/functions/analyze-receipt/index.ts", import.meta.url),
  "utf8"
);
const resolver = fs.readFileSync(
  new URL(
    "../supabase/functions/analyze-receipt/product-name-resolver.ts",
    import.meta.url
  ),
  "utf8"
);

test("staff-authored product lookups have an owner and own-row read policy", () => {
  assert.match(
    migration,
    /create table if not exists public\.product_lookup_user_overrides/
  );
  assert.match(
    migration,
    /primary key \(user_id, merchant, item_number\)/
  );
  assert.match(
    migration,
    /create unique index if not exists product_lookup_user_overrides_normalized_key[\s\S]*user_id,\s*merchant,\s*normalized_item_number/
  );
  assert.match(
    migration,
    /product_lookup_user_overrides_select_own[\s\S]*using \(auth\.uid\(\) = user_id\)/
  );
  assert.match(
    migration,
    /revoke all on table public\.product_lookup_user_overrides from authenticated[\s\S]*grant select on table public\.product_lookup_user_overrides to authenticated/
  );
});

test("canonical mappings are service-controlled and ambiguous legacy rows are quarantined", () => {
  assert.match(
    migration,
    /insert into public\.product_lookup_legacy_quarantine[\s\S]*from public\.product_lookup/
  );
  assert.match(
    migration,
    /insert into public\.product_lookup_user_overrides[\s\S]*from public\.product_lookup_audit as audit/
  );
  assert.match(
    migration,
    /exists \(\s*select 1\s*from auth\.users as audit_user\s*where audit_user\.id = audit\.user_id\s*\)/
  );
  assert.match(migration, /delete from public\.product_lookup/);
  assert.doesNotMatch(
    migration,
    /revoke all on table public\.product_lookup from authenticated/
  );
  assert.doesNotMatch(
    migration,
    /drop policy if exists product_lookup_insert_verified/
  );
  assert.match(
    lockdownMigration,
    /revoke all on table public\.product_lookup from authenticated[\s\S]*grant select on table public\.product_lookup to authenticated/
  );
  assert.doesNotMatch(
    lockdownMigration,
    /grant\s+(?:insert|update|delete|select,\s*insert)[^;]*public\.product_lookup to authenticated/i
  );
});

test("the old browser write shape is routed privately during phased deployment", () => {
  const triggerStart = migration.indexOf(
    "create or replace function public.route_legacy_product_lookup_write()"
  );
  assert.notEqual(triggerStart, -1);
  const triggerBody = migration.slice(
    triggerStart,
    migration.indexOf(
      "-- Preserve the pre-migration shared table",
      triggerStart
    )
  );

  assert.match(triggerBody, /v_user_id := auth\.uid\(\)/);
  assert.match(
    triggerBody,
    /insert into public\.product_lookup_user_overrides/
  );
  assert.match(triggerBody, /return null/);
  assert.match(
    triggerBody,
    /create trigger route_legacy_product_lookup_write\s*before insert or update on public\.product_lookup/
  );
});

test("post-frontend lockdown replays transition writes before revoking legacy access", () => {
  const replay = lockdownMigration.indexOf(
    "insert into public.product_lookup_user_overrides"
  );
  const canonicalReset = lockdownMigration.indexOf(
    "delete from public.product_lookup"
  );
  const revoke = lockdownMigration.indexOf(
    "revoke all on table public.product_lookup from authenticated"
  );

  assert.ok(replay >= 0 && replay < canonicalReset);
  assert.ok(canonicalReset < revoke);
  assert.match(
    lockdownMigration,
    /insert into public\.product_lookup_lockdown_quarantine[\s\S]*from public\.product_lookup/
  );
  assert.match(
    lockdownMigration,
    /drop policy if exists product_lookup_audit_insert_own[\s\S]*revoke all on table public\.product_lookup_audit from authenticated/
  );
});

test("one authenticated RPC atomically saves the owned mapping and audit", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.set_owned_product_lookup("
  );
  assert.notEqual(rpcStart, -1);
  const rpcBody = migration.slice(rpcStart);

  assert.match(rpcBody, /security definer/);
  assert.match(rpcBody, /set search_path = pg_catalog, public/);
  assert.match(rpcBody, /v_user_id := auth\.uid\(\)/);
  assert.match(rpcBody, /pg_advisory_xact_lock/);
  assert.match(
    rpcBody,
    /insert into public\.product_lookup_user_overrides/
  );
  assert.match(rpcBody, /insert into public\.product_lookup_audit/);
  assert.match(
    rpcBody,
    /grant execute on function public\.set_owned_product_lookup[\s\S]*to authenticated/
  );
});

test("the browser cannot directly overwrite canonical mappings or forge the audit", () => {
  const saveStart = appJs.indexOf("async function saveVerifiedProductName");
  assert.notEqual(saveStart, -1);
  const nextFunction = appJs.indexOf("\nfunction ", saveStart + 20);
  const saveBody = appJs.slice(
    saveStart,
    nextFunction === -1 ? undefined : nextFunction
  );

  assert.match(saveBody, /\.rpc\("set_owned_product_lookup"/);
  assert.doesNotMatch(saveBody, /\.from\("product_lookup"\)/);
  assert.doesNotMatch(saveBody, /\.from\("product_lookup_audit"\)/);
  assert.match(saveBody, /savedLookup\?\.product_name/);
});

test("receipt analysis scopes service-role override reads to the authenticated user", () => {
  assert.match(
    analyzeReceipt,
    /resolveProductNames\([\s\S]*parsedReceipt\.parsed_items,\s*user\.id,\s*\)/
  );
  assert.match(
    resolver,
    /\.from\("product_lookup_user_overrides"\)[\s\S]*\.eq\("user_id", normalizedUserId\)/
  );
  assert.match(
    resolver,
    /chooseVerifiedLookupRows\(\s*canonicalRows,\s*ownedRows,\s*merchant/
  );
});
