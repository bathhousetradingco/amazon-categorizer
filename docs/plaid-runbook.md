# Plaid Runbook

This repo uses Plaid `transactions/sync` with Supabase Edge Functions for:

- initial bank linking
- automatic webhook-driven transaction imports
- manual fallback syncs

## Functions

- `create-link-token`
  - creates the Plaid Link token
  - sets the webhook URL used for new items

- `exchange-token`
  - exchanges the Plaid public token
  - stores/updates the linked `plaid_accounts` row
  - repairs the Plaid webhook URL
  - runs an immediate transaction sync

- `plaid-webhook`
  - verifies Plaid's ES256 webhook JWT and raw-body hash before using service credentials
  - handles Plaid webhook notifications
  - runs transaction sync for the matching `item_id`

- `sync-plaid-transactions`
  - authenticated manual fallback sync
  - defaults to incremental sync from the stored cursor
  - accepts an explicit `reset_cursor: true` recovery/backfill request
  - repairs webhook URLs before syncing

## Tables

Expected tables used by the Plaid pipeline:

- `public.plaid_accounts`
  - `id`
  - `user_id`
  - `item_id`
  - `access_token`
  - `cursor`

- `public.transactions`
  - `id`
  - `user_id`
  - `item_id`
  - `account_id`
  - `plaid_transaction_id`
  - `date`
  - `amount`
  - `name`
  - `merchant_name`
  - `pending`
  - `category`

## Cursor and visibility integrity

- A multi-page sync does not commit an intermediate cursor.
- If Plaid reports that the mutation set changed during pagination, the sync restarts from the original cursor, up to a bounded retry limit.
- Only a successfully completed terminal cursor is persisted, using a compare-and-swap update so concurrent syncs cannot overwrite a newer cursor.
- Removed and newly excluded Plaid IDs are source-hidden, not deleted.
- Pending authorizations are stored for traceability but source-hidden with
  `superseded_by_source = 'plaid_pending'`; they stay outside review, totals,
  receipt verification, and export until Plaid reports the posted transaction.
- The service-only `reconcile_plaid_transaction_visibility` database function restores matched inbox evidence and changes transaction visibility in one database transaction.
- Directly attached receipt evidence remains on the source-hidden audit row.
- For an exact Amazon match, the individual Amazon lines always remain the
  visible categorization records. The aggregate Plaid charge is hidden only as
  an audit/reconciliation row; purchase date never determines the item
  category.
- Inbox-originated receipt evidence on that bank row is restored to Pending.
  A direct-upload receipt stays on the hidden bank row, appears as unlinked
  source evidence, and does not verify or transfer to any Amazon line.
- Unmatched Amazon lines are review-visible but accounting-excluded while a
  Plaid source could later supply the aggregate charge. This prevents duplicate
  totals without preventing item-by-item categorization.
- If Plaid changes a posted purchase's amount or date, the source facts win:
  splits are cleared, review returns to Needs Review, and receipt verification
  is reset. The receipt file remains attached for staff to compare again.
- If the source facts are unchanged, user-authored category, split, review
  status, and review note fields survive an ordinary sync.
- Source-managed rows cannot be deleted individually through the generic
  transaction lifecycle. Correct the source and resync so reconciliation and
  receipt evidence remain internally consistent.

## Production considerations

- Existing Plaid items can have stale webhook configuration. Webhook repair runs inside `exchange-token` and `sync-plaid-transactions`.
- A failed or incomplete sync is reported as incomplete and should be retried; it is not presented as a successful refresh.
- The production workflow requires `SUPABASE_DB_URL` and deploys one serialized,
  exact release candidate only after the full validation suite passes. It first
  applies backward-compatible migrations, then Edge Functions and Pages, and
  applies migration 010's final client-privilege lockdown only after the
  compatible browser is live.
- `plaid-webhook` intentionally has platform JWT verification disabled because Plaid is not a Supabase user. Authenticity is established with Plaid's signed webhook JWT before the service client is created.

## Transfer Filtering Policy

The Plaid sync pipeline keeps positive debit/outflow purchases and filters transfer, loan-payment, credit-card-payment, and refund/inflow noise before insert.

Current rules:

- exclude non-debit rows (`amount <= 0`)
- exclude categories related to transfer / loan / credit-card-payment noise
- exclude name patterns such as:
  - `transfer`
  - `payment thank you`
  - `credit card payment`
  - `autopay`
  - `ach payment`
  - `online payment`
  - `mobile banking transfer`
  - `internet banking transfer`
  - `electronic withdrawal`

Bank-account fees are not discarded merely because Plaid labels them as a fee. They remain reviewable and can be assigned to the app's distinct `Bank Fees` category. That category is separate from merchant-processing commissions, interest, transfers, principal payments, and owner withdrawals.

## Debug Checklist

When transactions are missing:

1. Confirm the rows are actually missing from `public.transactions`.
2. Check `public.plaid_accounts` for the linked item, stored cursor, and last sync error.
3. Inspect the Edge Function response/log for `complete`, retry, cursor-conflict, and webhook-repair results.
4. Confirm the row was not intentionally source-hidden:
   - `superseded_by_source = 'plaid_sync'` means Plaid removed it or it now matches an exclusion rule.
   - `superseded_by_source = 'plaid_pending'` means the authorization has not
     posted and is deliberately held outside the tax workflow.
   - an order-specific Amazon reconciliation source means the Amazon line-item
     representation is active instead;
   - `amazon_business_receipt_evidence:<order id>` means a hidden matched bank
     row retains direct receipt evidence for reference only;
   - a legacy broad `amazon_business` reason without an order-specific match
     remains hidden for manual duplicate review.
5. If an amount or date changed, expect review and receipt verification to be
   reset even though the receipt file remains attached.
6. Confirm receipt evidence was not restored to `pending_receipts` during a legitimate Plaid removal.
7. Use an explicit reset-cursor sync only when an incremental retry and source-state inspection justify a backfill.

## Verification queries

```sql
-- Plaid rows should be owned and keyed.
select count(*) as invalid_plaid_rows
from public.transactions
where plaid_transaction_id is not null
  and (user_id is null or item_id is null);

-- Plaid transaction ids should remain unique.
select plaid_transaction_id, count(*)
from public.transactions
where plaid_transaction_id is not null
group by plaid_transaction_id
having count(*) > 1;

-- Review source-hidden Plaid audit rows without deleting them.
select id, date, amount, name, superseded_by_source, superseded_at, receipt_url
from public.transactions
where plaid_transaction_id is not null
  and superseded_at is not null
order by superseded_at desc;
```
