import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = fs.readFileSync(
  ".github/workflows/deploy-supabase.yml",
  "utf8",
);
const receiptPathMigration = fs.readFileSync(
  "supabase/migrations/202607250005_receipt_path_authorization.sql",
  "utf8",
);
const receiptSnapshotMigration = fs.readFileSync(
  "supabase/migrations/202607250007_receipt_verification_snapshot.sql",
  "utf8",
);
const productMigration = fs.readFileSync(
  "supabase/migrations/202607250008_owned_product_lookups.sql",
  "utf8",
);
const lockdownMigration = fs.readFileSync(
  "supabase/migrations/202607250010_post_frontend_lockdown.sql",
  "utf8",
);

test("first production release defers incompatible revocations until Pages succeeds", () => {
  const compatibility = workflow.indexOf(
    "Apply backward-compatible database phase",
  );
  const functions = workflow.indexOf("Deploy Edge Functions");
  const pages = workflow.indexOf("Deploy compatible browser");
  const lockdown = workflow.indexOf("Apply post-frontend privilege lockdown");

  assert.ok(compatibility >= 0);
  assert.ok(compatibility < functions);
  assert.ok(functions < pages);
  assert.ok(pages < lockdown);
  assert.match(workflow, /migration list --db-url/);
  assert.match(
    workflow,
    /node scripts\/remote-migration-recorded\.mjs "\$lockdown_version"/,
  );
  assert.match(workflow, /deferred=true/);
  assert.match(
    workflow,
    /if: steps\.database_phase\.outputs\.deferred == 'true'/,
  );
});

test("production release pins a CLI that supports noninteractive database pushes", () => {
  assert.match(
    workflow,
    /uses: supabase\/setup-cli@v1\s+with:\s+version: 2\.109\.1/,
  );

  const noninteractivePushes = workflow.match(
    /supabase db push --db-url "\$database_url" --yes/g,
  ) || [];
  assert.equal(noninteractivePushes.length, 2);
});

test("production release safely normalizes each database connection secret", () => {
  const compatibility = workflow.indexOf(
    "Apply backward-compatible database phase",
  );
  const normalizations = workflow.match(
    /database_url="\$\{database_url#"\$\{database_url%%\[!\[:space:\]\]\*\}"\}"/g,
  ) || [];
  const trailingTrims = workflow.match(
    /database_url="\$\{database_url%"\$\{database_url##\*\[!\[:space:\]\]\}"\}"/g,
  ) || [];
  const masks = workflow.match(/::add-mask::%s/g) || [];
  const secretReferences = workflow.match(
    /\$\{\{ secrets\.SUPABASE_DB_URL \}\}/g,
  ) || [];
  const normalizedCliArguments = workflow.match(
    /--db-url "\$database_url"/g,
  ) || [];

  assert.ok(compatibility >= 0);
  assert.equal(normalizations.length, 2);
  assert.equal(trailingTrims.length, 2);
  assert.match(workflow, /contains an embedded line break/);
  assert.equal(masks.length, 2);
  assert.equal(secretReferences.length, 2);
  assert.equal(normalizedCliArguments.length, 3);
  assert.doesNotMatch(workflow, /--db-url "\$SUPABASE_DB_URL"/);
});

test("compatibility migrations do not remove operations used by the old browser", () => {
  assert.doesNotMatch(
    receiptPathMigration,
    /revoke insert, update, delete on table public\.transactions from authenticated/i,
  );
  assert.doesNotMatch(
    receiptSnapshotMigration,
    /revoke update \(receipt_verified\)/i,
  );
  assert.doesNotMatch(
    productMigration,
    /revoke all on table public\.product_lookup from authenticated/i,
  );
});

test("all final client privilege removals live in the post-frontend migration", () => {
  assert.match(
    lockdownMigration,
    /revoke insert, update, delete on table public\.transactions from authenticated/i,
  );
  assert.match(
    lockdownMigration,
    /grant update \(\s*category,\s*splits,\s*review_status,\s*deduction_status,\s*review_note\s*\) on table public\.transactions to authenticated/i,
  );
  assert.match(
    lockdownMigration,
    /revoke all on table public\.product_lookup from authenticated/i,
  );
  assert.match(
    lockdownMigration,
    /revoke all on table public\.product_lookup_audit from authenticated/i,
  );
});
