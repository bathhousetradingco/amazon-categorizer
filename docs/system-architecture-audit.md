# In-House Categorizer System Architecture

## Product boundary

This is an authenticated, in-house bookkeeping review application. Its job is
to assemble purchase records, supporting receipts, operational categories, and
an accountant-reviewable workbook. It is not a tax-return engine and it does
not determine deductibility, accounting method, inventory ending balance, or a
filed tax year.

The application keeps four states separate:

1. source transaction state;
2. receipt evidence and manual verification;
3. operational category and workflow readiness;
4. tax treatment, including inventory inputs that feed a later COGS
   rollforward.

## Current component map

```text
Authenticated browser
  ├─ Review queue, category/split workflow, receipt verification
  ├─ Ready-only or full-scope workbook export
  ├─ Supabase Auth + user-scoped public-table reads
  └─ Authenticated Edge Function calls
       ├─ Plaid link, exchange, manual sync
       ├─ Amazon Business auth, status, sync
       ├─ Receipt matching and OCR analysis
       └─ AI category guidance

Supabase
  ├─ public transactions and pending receipt inbox
  ├─ Plaid accounts/cursors and Amazon raw reports/connections
  ├─ service-only source reconciliation RPCs
  ├─ authenticated receipt lifecycle RPCs
  ├─ user-owned product-name overrides
  ├─ per-user AI/OCR usage ledger
  └─ private receipt object storage
```

## Transaction and tax domain

The browser loads the complete owned transaction history in deterministic
pages, filters source-hidden rows, and evaluates readiness through
`assets/app-domain.js`. The deliberate exception is an unreconciled Amazon
Business staging row: it remains visible for item-level categorization, but is
marked accounting-excluded and cannot enter totals or tax export.

Key rules:

- money and split balance use integer cents;
- an invalid, zero, or negative split line holds the entire source purchase in
  Needs Review;
- dates and nonpositive purchases are validated before ready export;
- source-pending authorizations are never export-ready;
- accounting-excluded Amazon staging rows remain reviewable but do not enter
  accounting totals, tax summaries, or ready-only export;
- attached and manually verified are separate receipt states;
- inventory raw materials, product packaging, resale merchandise, and
  freight-in are `inventory_asset_until_sold`, not current expenses and not
  already-recognized COGS;
- equipment, meals, vehicle, sales tax, and production-supply treatment remain
  review items.

The workbook contains detail, category/tax summaries, review items, inventory
inputs, and a provisional Schedule C Part III lines 35–42 COGS rollforward.
Beginning inventory, ending inventory, labor, other allocable costs, entity
return, and accounting method remain preparer inputs.

## Receipt evidence

Private receipt paths are accepted only when they are bound to the owned
transaction or to the exact owned matched inbox row.

Lifecycle invariants:

- attach, replace, repair, detach, verify, and delete use authenticated RPCs;
- those RPCs row-lock the purchase and share the per-user advisory lock used by
  source reconciliation;
- replacing or removing evidence clears verification;
- verification is valid only for the exact receipt-path snapshot the reviewer
  saw;
- moving or hiding a transaction restores matched inbox evidence before the
  reference changes;
- directly attached evidence stays on a source-hidden audit row;
- files are versioned, limited to 8 MB, MIME-sniffed, and read through a
  bounded stream;
- receipt OCR rejects PDFs over 12 detectable pages.

Legacy receipt paths outside the supported formats remain attached evidence but
must be repaired or reattached before automated OCR can sign them.

## Plaid pipeline

```text
Plaid Link
  ├─ create-link-token
  └─ exchange-token
       ├─ anon client authenticates the caller
       └─ clean service client stores the caller-scoped Item

Manual sync or signed webhook
  └─ shared plaid-sync
       ├─ bounded /transactions/sync pagination
       ├─ terminal-cursor compare-and-swap
       └─ service-only atomic source upsert/visibility RPC
```

Plaid controls:

- a partial or mutation-during-pagination response restarts from the original
  cursor; an intermediate cursor is never committed;
- concurrent terminal cursor updates use compare-and-swap;
- webhook requests are body-bounded, then authenticated with Plaid's ES256 JWT
  and exact raw-body hash before service credentials are used;
- removed, excluded, and pending authorizations are source-hidden rather than
  deleted;
- a material source amount/date change preserves the receipt file and
  operational category but clears stale splits, review approval, and receipt
  verification;
- bank fees remain reviewable and are not discarded with transfers/payments.

## Amazon Business and cross-source reconciliation

Amazon raw capture uses both v2025-06-09 reports:

- `OrderLineItemReport` supplies line detail and charges;
- `OrderReport` supplies the top-level order status, joined by
  `orderMetadata.orderId`.

The Amazon line item is the permanent categorization unit. The category answers
what was bought; it is never inferred from the purchase date, report range,
order date, or aggregate bank charge. Sync dates only select the history to
fetch. Manual sync defaults to January 1 through today in the current UTC book
year, accepts an explicit range, and caps a request at 366 days with an
incomplete-history warning when capped.

Only lines from an order whose joined top-level status is `CLOSED` can become
active accounting purchases. Canceled, voided, other nonfinal, zero-dollar,
status-unknown, and source-date-missing lines remain outside accounting totals.
A missing Amazon order date stays null and cannot silently manufacture a book
year from the sync date.

The financial projection and Amazon/Plaid visibility change occur in one
service-only locked RPC. The reconciliation rules are:

- a persisted order-to-Plaid pair is preferred on retry;
- one active Plaid charge cannot back more than one Amazon order;
- a confidently matched order always exposes its individual Amazon lines for
  categorization; the matching aggregate Plaid charge is a hidden audit row
  and never replaces or collapses the line items;
- user review fields are preserved only while source amount/date are stable;
- a changed source amount/date preserves the category and receipt file but
  requires fresh review and verification;
- when Amazon line totals differ from the bank charge, a signed Needs Review
  difference row keeps visible totals tied to bank truth;
- inbox-originated evidence on a newly hidden bank row is restored to Pending
  so it can be linked correctly;
- a receipt uploaded directly to the hidden bank row stays there as preserved,
  read-only source evidence. It remains available in Receipts and the
  full-scope `Unlinked Receipts` worksheet, but is never inherited by or treated
  as verification for an individual Amazon item;
- with an active Plaid source, unmatched Amazon orders remain staged outside
  accounting totals until a confident match exists. Their line items remain
  visible in the `Unreconciled Amazon Items` review queue so staff can
  categorize what was bought without double-counting it;
- without a competing Plaid source, eligible Amazon-only orders can be active;
- legacy `all` or broad suppression flags are treated as matched-only
  compatibility, never as permission to hide all Amazon-looking bank charges.
  A previously broad-hidden row without an exact order match stays hidden and
  is counted for manual review rather than being auto-restored into possible
  duplicate totals.

The sync response exposes unreconciled order, difference-row, nonfinal-status,
unknown-status, history-cap, unlinked-receipt, and legacy-broad-review counts.
Manual and automatic browser syncs surface the warning instead of presenting
staged purchases as accounting totals.

## Product-name resolution

Canonical product-name seeds are shared, read-only reference data.
Staff-confirmed names are stored in `product_lookup_user_overrides`, keyed by
authenticated user, merchant, and normalized item number.

One authenticated RPC atomically saves an override and its audit event.
Receipt analysis receives the caller's user ID and queries only that user's
overrides before falling back to canonical seeds or service-only enrichment.
Ambiguous historical shared rows are retained in service-only quarantine.

During the phased first release, a trigger keeps the previous browser's direct
write shape compatible but redirects the value into the caller's private
override. Migration 010 removes the legacy direct write after the compatible
browser is live.

## AI/OCR capacity controls

The AI category and receipt-analysis functions authenticate the user and call a
service-only atomic quota RPC before any model request.

- Ask AI: 12 requests per minute and 200 per UTC day per user.
- Receipt OCR: 6 requests per minute and 100 per UTC day per user.
- Ask-AI request JSON is capped at 32 KB and its prompt-bearing fields have
  tighter semantic limits.
- Quota storage failure is fail-closed; no shared-key model request is sent.

These are internal operational budgets, not billing or subscription limits.

## Production release order

The production workflow is deliberately phased:

1. validate the exact current `main` candidate;
2. temporarily defer migration 010 and apply backward-compatible migrations;
3. deploy every Edge Function;
4. recheck that the candidate is still current `main`;
5. publish only `index.html`, `.nojekyll`, and `assets/` to Pages;
6. apply migration 010's final receipt/product privilege lockdown.

If a function or Pages step fails, the old browser retains its required legacy
grants. If the final lockdown fails, the compatible browser is already live
and the extra grants remain until a retry; core receipt/category workflows do
not become incompatible mid-release.

## Production acceptance checklist

1. Apply the migrations in a real PostgreSQL environment and confirm the final
   migration history includes `202607250010`.
2. Run one Plaid link/exchange, incremental sync, signed webhook, pending-to-
   posted transition, removal, and material amount/date-change case.
3. Run Amazon-only and Amazon-plus-Plaid syncs, including unmatched, persisted
   retry, cancellation, unknown status, receipt-on-each-side, and amount
   difference cases.
4. Confirm no active Plaid ID maps to two Amazon orders, every reconciled order
   still exposes its individual Amazon lines, and the Amazon lines plus any
   signed difference row tie to the bank charge without exposing the aggregate
   charge as another purchase.
5. Verify attach, replace, manual verify, unverify, inbox match, repair, detach,
   and delete from a signed-in browser.
6. Export ready-only and full-scope workbooks and obtain accountant acceptance
   of the category crosswalk and COGS rollforward.

## Current verification boundary

The settled candidate passed source checks, 184 Deno tests, 106 Node
domain/database/browser contracts, YAML parsing, and whitespace checks. An
ephemeral PostgreSQL 15 harness compiled the relevant migration chain and
exercised the mapped Plaid-to-Amazon path, exact-one representation,
difference recomputation, pending/receipt transitions, conservative legacy
handling, null-date quarantine, and privilege contracts.

This pass did not apply migrations to the production Supabase project,
exercise a signed-in live browser/inbox, run real Plaid/Amazon source syncs,
publish Pages, or obtain accountant acceptance.
