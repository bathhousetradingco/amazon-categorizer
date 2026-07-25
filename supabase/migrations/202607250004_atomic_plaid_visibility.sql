-- Reconcile Plaid transaction visibility without deleting receipt evidence.
-- This function is service-only because Plaid sync runs with the service role
-- and auth.uid() is not populated for that client.

create or replace function public.reconcile_plaid_transaction_visibility(
  p_user_id uuid,
  p_item_id text,
  p_included_plaid_transaction_ids text[],
  p_excluded_plaid_transaction_ids text[],
  p_transaction_rows jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_included_plaid_transaction_ids text[] :=
    coalesce(p_included_plaid_transaction_ids, array[]::text[]);
  v_excluded_plaid_transaction_ids text[] :=
    coalesce(p_excluded_plaid_transaction_ids, array[]::text[]);
  v_excluded_transaction_ids uuid[] := array[]::uuid[];
  v_plaid_sync_excluded_transaction_ids uuid[] := array[]::uuid[];
  v_pending_transaction_ids uuid[] := array[]::uuid[];
  v_reactivated_transaction_ids uuid[] := array[]::uuid[];
  v_restored_pending_receipt_ids uuid[] := array[]::uuid[];
  v_inbox_receipt_transaction_ids uuid[] := array[]::uuid[];
  v_transaction record;
  v_transaction_row jsonb;
  v_incoming_plaid_transaction_id text;
  v_incoming_item_id text;
  v_incoming_pending boolean;
  v_upserted_transaction_id uuid;
  v_pending_receipt record;
  v_changed_count integer;
  v_transaction_row_count integer := 0;
  v_mapped_order_ids text[] := array[]::text[];
  v_mapped_matches jsonb := '[]'::jsonb;
  v_amazon_reconciliation_result jsonb := '{}'::jsonb;
  v_now timestamptz := now();
begin
  if p_user_id is null then
    raise exception using
      errcode = '22023',
      message = 'Plaid visibility reconciliation requires a user id';
  end if;

  if nullif(btrim(p_item_id), '') is null then
    raise exception using
      errcode = '22023',
      message = 'Plaid visibility reconciliation requires an item id';
  end if;
  if jsonb_typeof(coalesce(p_transaction_rows, '[]'::jsonb)) <> 'array' then
    raise exception using
      errcode = '22023',
      message = 'Plaid transaction rows must be a JSON array';
  end if;

  -- Use the same user-scoped lock order as receipt and Amazon reconciliation:
  -- advisory lock, pending receipt rows, then transaction rows.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  perform pending.id
  from public.pending_receipts as pending
  where pending.user_id = p_user_id
    and pending.status in ('pending', 'matched')
  order by pending.id
  for update;

  perform transaction_row.id
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and transaction_row.item_id = p_item_id
    and (
      transaction_row.plaid_transaction_id =
        any(v_included_plaid_transaction_ids)
      or transaction_row.plaid_transaction_id =
        any(v_excluded_plaid_transaction_ids)
    )
  order by transaction_row.id
  for update;

  -- Source facts and visibility commit together. A materially changed amount,
  -- date, or pending state retains the user's category and receipt file, but
  -- invalidates splits, review readiness, and receipt verification.
  for v_transaction_row in
    select row_value.value
    from jsonb_array_elements(coalesce(p_transaction_rows, '[]'::jsonb))
      as row_value(value)
  loop
    if
      nullif(btrim(v_transaction_row ->> 'user_id'), '')::uuid
        is distinct from p_user_id
    then
      raise exception using
        errcode = '42501',
        message = 'Plaid transaction row is not owned by the sync user';
    end if;

    v_incoming_item_id := nullif(btrim(v_transaction_row ->> 'item_id'), '');
    v_incoming_plaid_transaction_id := nullif(
      btrim(v_transaction_row ->> 'plaid_transaction_id'),
      ''
    );
    v_incoming_pending :=
      coalesce((v_transaction_row ->> 'pending')::boolean, false);
    if
      v_incoming_item_id is distinct from p_item_id
      or v_incoming_plaid_transaction_id is null
      or not (
        v_incoming_plaid_transaction_id =
          any(v_included_plaid_transaction_ids)
      )
    then
      raise exception using
        errcode = '22023',
        message = 'Plaid transaction row is outside the sync page scope';
    end if;

    insert into public.transactions as existing (
      user_id,
      item_id,
      plaid_transaction_id,
      date,
      amount,
      name,
      merchant_name,
      pending,
      superseded_by_source,
      superseded_at
    )
    values (
      p_user_id,
      p_item_id,
      v_incoming_plaid_transaction_id,
      (v_transaction_row ->> 'date')::date,
      (v_transaction_row ->> 'amount')::numeric,
      nullif(v_transaction_row ->> 'name', ''),
      nullif(v_transaction_row ->> 'merchant_name', ''),
      v_incoming_pending,
      case when v_incoming_pending then 'plaid_pending' else null end,
      case when v_incoming_pending then v_now else null end
    )
    on conflict (plaid_transaction_id)
      where plaid_transaction_id is not null
    do update set
      item_id = excluded.item_id,
      date = excluded.date,
      amount = excluded.amount,
      name = excluded.name,
      merchant_name = excluded.merchant_name,
      pending = excluded.pending,
      splits = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then '[]'::jsonb
        else existing.splits
      end,
      review_status = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then 'Review Required'
        else existing.review_status
      end,
      deduction_status = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then 'Review Required'
        else existing.deduction_status
      end,
      review_note = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then 'Plaid changed the source amount, date, or pending state; review the transaction and receipt against the updated bank facts.'
        else existing.review_note
      end,
      receipt_verified = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then false
        else existing.receipt_verified
      end,
      receipt_verified_at = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then null
        else existing.receipt_verified_at
      end,
      receipt_verified_by = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          or existing.pending is distinct from excluded.pending
          then null
        else existing.receipt_verified_by
      end,
      superseded_by_source = case
        when excluded.pending then 'plaid_pending'
        when existing.superseded_by_source = 'plaid_pending' then null
        else existing.superseded_by_source
      end,
      superseded_at = case
        when excluded.pending then v_now
        when existing.superseded_by_source = 'plaid_pending' then null
        else existing.superseded_at
      end
    where existing.user_id = p_user_id
    returning id into v_upserted_transaction_id;

    if not found then
      raise exception using
        errcode = '42501',
        message = 'Plaid transaction id is already owned by another user';
    end if;

    v_transaction_row_count := v_transaction_row_count + 1;
  end loop;

  -- Classify locked/upserted rows after source facts are current. Explicit
  -- removal/exclusion wins, followed by pending source-hiding, then reactivation.
  for v_transaction in
    select
      transaction_row.id,
      transaction_row.plaid_transaction_id,
      transaction_row.pending,
      transaction_row.receipt_url,
      transaction_row.superseded_at,
      transaction_row.superseded_by_source
    from public.transactions as transaction_row
    where transaction_row.user_id = p_user_id
      and transaction_row.item_id = p_item_id
      and (
        transaction_row.plaid_transaction_id =
          any(v_included_plaid_transaction_ids)
        or transaction_row.plaid_transaction_id =
          any(v_excluded_plaid_transaction_ids)
      )
    order by transaction_row.id
    for update
  loop
    if
      v_transaction.plaid_transaction_id =
        any(v_excluded_plaid_transaction_ids)
    then
      v_excluded_transaction_ids := array_append(
        v_excluded_transaction_ids,
        v_transaction.id
      );
      if
        v_transaction.superseded_at is null
        or v_transaction.superseded_by_source is distinct from 'plaid_sync'
      then
        v_plaid_sync_excluded_transaction_ids := array_append(
          v_plaid_sync_excluded_transaction_ids,
          v_transaction.id
        );
      end if;
    elsif coalesce(v_transaction.pending, false) then
      v_pending_transaction_ids := array_append(
        v_pending_transaction_ids,
        v_transaction.id
      );
      v_excluded_transaction_ids := array_append(
        v_excluded_transaction_ids,
        v_transaction.id
      );
    elsif
      v_transaction.plaid_transaction_id =
        any(v_included_plaid_transaction_ids)
      and v_transaction.superseded_by_source = 'plaid_sync'
    then
      v_reactivated_transaction_ids := array_append(
        v_reactivated_transaction_ids,
        v_transaction.id
      );
    end if;
  end loop;

  -- Lock and restore inbox receipts before hiding their former transactions.
  -- If the transaction still points to that exact inbox object, clear only that
  -- reference; direct-upload evidence remains attached to the hidden audit row.
  for v_pending_receipt in
    select
      pending.id,
      pending.matched_transaction_id,
      pending.receipt_url,
      transaction_row.receipt_url as transaction_receipt_url
    from public.pending_receipts as pending
    join public.transactions as transaction_row
      on transaction_row.id = pending.matched_transaction_id
    where pending.user_id = p_user_id
      and pending.status = 'matched'
      and pending.matched_transaction_id =
        any(v_excluded_transaction_ids)
    order by pending.id
    for update of pending
  loop
    v_restored_pending_receipt_ids := array_append(
      v_restored_pending_receipt_ids,
      v_pending_receipt.id
    );

    if
      v_pending_receipt.receipt_url is not distinct from
        v_pending_receipt.transaction_receipt_url
      and not (
        v_pending_receipt.matched_transaction_id =
          any(v_inbox_receipt_transaction_ids)
      )
    then
      v_inbox_receipt_transaction_ids := array_append(
        v_inbox_receipt_transaction_ids,
        v_pending_receipt.matched_transaction_id
      );
    end if;
  end loop;

  if cardinality(v_restored_pending_receipt_ids) > 0 then
    update public.pending_receipts
    set
      status = 'pending',
      matched_transaction_id = null,
      matched_at = null,
      match_score = null,
      match_note = null
    where user_id = p_user_id
      and id = any(v_restored_pending_receipt_ids)
      and status = 'matched';

    get diagnostics v_changed_count = row_count;
    if v_changed_count <> cardinality(v_restored_pending_receipt_ids) then
      raise exception using
        errcode = 'P0001',
        message = 'Matched receipt changed during Plaid reconciliation';
    end if;
  end if;

  if cardinality(v_excluded_transaction_ids) > 0 then
    update public.transactions
    set
      superseded_by_source = case
        when id = any(v_pending_transaction_ids) then 'plaid_pending'
        else 'plaid_sync'
      end,
      superseded_at = v_now,
      receipt_url = case
        when id = any(v_inbox_receipt_transaction_ids) then null
        else receipt_url
      end,
      receipt_verified = case
        when id = any(v_inbox_receipt_transaction_ids) then false
        else receipt_verified
      end,
      receipt_verified_at = case
        when id = any(v_inbox_receipt_transaction_ids) then null
        else receipt_verified_at
      end,
      receipt_verified_by = case
        when id = any(v_inbox_receipt_transaction_ids) then null
        else receipt_verified_by
      end
    where user_id = p_user_id
      and item_id = p_item_id
      and id = any(v_excluded_transaction_ids);

    get diagnostics v_changed_count = row_count;
    if v_changed_count <> cardinality(v_excluded_transaction_ids) then
      raise exception using
        errcode = 'P0001',
        message = 'Transaction changed during Plaid exclusion reconciliation';
    end if;
  end if;

  if cardinality(v_reactivated_transaction_ids) > 0 then
    update public.transactions
    set
      superseded_by_source = null,
      superseded_at = null
    where user_id = p_user_id
      and item_id = p_item_id
      and id = any(v_reactivated_transaction_ids)
      and superseded_by_source = 'plaid_sync';

    get diagnostics v_changed_count = row_count;
    if v_changed_count <> cardinality(v_reactivated_transaction_ids) then
      raise exception using
        errcode = 'P0001',
        message = 'Transaction changed during Plaid reactivation';
    end if;
  end if;

  -- A mapped bank row can change after Amazon reconciliation. Re-run the
  -- persisted exact pair inside this transaction so the signed difference,
  -- evidence winner, and source-change review reset cannot become stale. A
  -- pending, removed, or externally hidden bank row is intentionally omitted
  -- from matches; the Amazon RPC retires that mapping and stages the order.
  select
    coalesce(
      array_agg(distinct mapping.order_id order by mapping.order_id),
      array[]::text[]
    ),
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'order_id', mapping.order_id,
          'transaction_id', mapping.plaid_transaction_id
        )
        order by mapping.order_id
      ) filter (
        where
          not coalesce(transaction_row.pending, false)
          and (
            transaction_row.superseded_at is null
            or coalesce(transaction_row.superseded_by_source, '')
              like 'amazon_business%'
          )
      ),
      '[]'::jsonb
    )
    into v_mapped_order_ids, v_mapped_matches
  from public.amazon_plaid_reconciliations as mapping
  join public.transactions as transaction_row
    on transaction_row.id = mapping.plaid_transaction_id
    and transaction_row.user_id = mapping.user_id
  where mapping.user_id = p_user_id
    and mapping.active
    and (
      transaction_row.plaid_transaction_id =
        any(v_included_plaid_transaction_ids)
      or transaction_row.plaid_transaction_id =
        any(v_excluded_plaid_transaction_ids)
    );

  if cardinality(v_mapped_order_ids) > 0 then
    select public.reconcile_amazon_plaid_visibility(
      p_user_id,
      v_mapped_order_ids,
      v_mapped_matches,
      '[]'::jsonb,
      true,
      array[]::uuid[]
    )
      into v_amazon_reconciliation_result;
  end if;

  return jsonb_build_object(
    'superseded_count',
      cardinality(v_plaid_sync_excluded_transaction_ids),
    'pending_hidden_count', cardinality(v_pending_transaction_ids),
    'transaction_row_count', v_transaction_row_count,
    'reactivated_count', cardinality(v_reactivated_transaction_ids),
    'restored_pending_receipt_count',
      cardinality(v_restored_pending_receipt_ids),
    'superseded_transaction_ids', to_jsonb(v_excluded_transaction_ids),
    'reactivated_transaction_ids', to_jsonb(v_reactivated_transaction_ids),
    'restored_pending_receipt_ids',
      to_jsonb(v_restored_pending_receipt_ids),
    'amazon_reconciliation', v_amazon_reconciliation_result
  );
end;
$$;

revoke all on function public.reconcile_plaid_transaction_visibility(
  uuid,
  text,
  text[],
  text[],
  jsonb
) from public, anon, authenticated;

grant execute on function public.reconcile_plaid_transaction_visibility(
  uuid,
  text,
  text[],
  text[],
  jsonb
) to service_role;
