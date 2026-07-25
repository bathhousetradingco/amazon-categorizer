-- Keep Amazon Business line items and their matching Plaid charge as one
-- atomic accounting representation. Matching is computed by the service, but
-- receipt evidence is re-read from locked rows inside this transaction.

alter table if exists public.transactions
  add column if not exists amazon_business_reconciliation_key text;

-- Missing source dates must remain missing. Allow a quarantined review row to
-- retain null rather than assigning a fabricated purchase date and tax year.
alter table if exists public.transactions
  alter column date drop not null;

create unique index if not exists
  transactions_amazon_business_reconciliation_key_unique_idx
  on public.transactions(user_id, amazon_business_reconciliation_key)
  where amazon_business_reconciliation_key is not null;

create table if not exists public.amazon_plaid_reconciliations (
  user_id uuid not null,
  order_id text not null,
  plaid_transaction_id uuid not null,
  difference_transaction_id uuid,
  visible_representation text not null,
  plaid_receipt_evidence boolean not null default false,
  amazon_receipt_evidence boolean not null default false,
  unlinked_plaid_receipt_evidence boolean not null default false,
  receipt_evidence_note text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, order_id),
  constraint amazon_plaid_reconciliations_representation_check
    check (visible_representation = 'amazon_lines')
);

create index if not exists amazon_plaid_reconciliations_plaid_idx
  on public.amazon_plaid_reconciliations(user_id, plaid_transaction_id);

create unique index if not exists
  amazon_plaid_reconciliations_active_plaid_unique_idx
  on public.amazon_plaid_reconciliations(user_id, plaid_transaction_id)
  where active;

alter table public.amazon_plaid_reconciliations enable row level security;
alter table public.amazon_plaid_reconciliations force row level security;
revoke all on table public.amazon_plaid_reconciliations
  from public, anon, authenticated;
grant select, insert, update, delete on table public.amazon_plaid_reconciliations
  to service_role;

create or replace function public.reconcile_amazon_plaid_visibility(
  p_user_id uuid,
  p_order_ids text[],
  p_matches jsonb,
  p_transaction_rows jsonb,
  p_hold_unmatched_for_plaid boolean,
  p_legacy_broad_transaction_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order_ids text[] := array[]::text[];
  v_match_order_ids text[] := array[]::text[];
  v_match_transaction_ids uuid[] := array[]::uuid[];
  v_all_plaid_transaction_ids uuid[] := array[]::uuid[];
  v_legacy_broad_transaction_ids uuid[] :=
    coalesce(p_legacy_broad_transaction_ids, array[]::uuid[]);
  v_match jsonb;
  v_transaction_row jsonb;
  v_order_id text;
  v_line_item_key text;
  v_incoming_source text;
  v_incoming_superseded_at timestamptz;
  v_plaid_transaction_id uuid;
  v_match_count integer := 0;
  v_mapping record;
  v_plaid record;
  v_old_plaid_transaction_id uuid;
  v_old_difference_transaction_id uuid;
  v_difference_transaction_id uuid;
  v_plaid_has_receipt boolean;
  v_plaid_has_direct_receipt boolean;
  v_plaid_receipt_is_inbox_object boolean;
  v_amazon_has_receipt boolean;
  v_is_persisted_match boolean;
  v_visible_representation text;
  v_plaid_amount numeric;
  v_amazon_amount numeric;
  v_difference_amount numeric;
  v_expected_amazon_rows integer;
  v_changed_count integer;
  v_superseded_plaid_count integer := 0;
  v_restored_plaid_count integer := 0;
  v_hidden_amazon_line_count integer := 0;
  v_restored_amazon_line_count integer := 0;
  v_difference_transaction_count integer := 0;
  v_deferred_mapping_count integer := 0;
  v_retired_mapping_count integer := 0;
  v_restored_pending_receipt_count integer := 0;
  v_unlinked_plaid_receipt_evidence_count integer := 0;
  v_legacy_broad_review_count integer := 0;
  v_transaction_row_count integer := 0;
  v_unreconciled_staged_order_count integer := 0;
  v_staged_amazon_line_count integer := 0;
  v_visible_unmatched_order_count integer := 0;
  v_restored_receipt_urls text[] := array[]::text[];
  v_now timestamptz := now();
  v_results jsonb := '[]'::jsonb;
  v_reconciliation_key text;
begin
  if p_user_id is null then
    raise exception using
      errcode = '22023',
      message = 'Amazon/Plaid reconciliation requires a user id';
  end if;

  if jsonb_typeof(coalesce(p_matches, '[]'::jsonb)) <> 'array' then
    raise exception using
      errcode = '22023',
      message = 'Amazon/Plaid matches must be a JSON array';
  end if;
  if jsonb_typeof(coalesce(p_transaction_rows, '[]'::jsonb)) <> 'array' then
    raise exception using
      errcode = '22023',
      message = 'Amazon Business transaction rows must be a JSON array';
  end if;

  select coalesce(array_agg(distinct normalized_order_id), array[]::text[])
    into v_order_ids
  from (
    select nullif(btrim(raw_order_id), '') as normalized_order_id
    from unnest(coalesce(p_order_ids, array[]::text[])) as raw(raw_order_id)
  ) as normalized
  where normalized_order_id is not null;

  for v_match in
    select match_row.value
    from jsonb_array_elements(coalesce(p_matches, '[]'::jsonb)) as match_row(value)
  loop
    v_order_id := nullif(btrim(v_match ->> 'order_id'), '');
    begin
      v_plaid_transaction_id :=
        nullif(btrim(v_match ->> 'transaction_id'), '')::uuid;
    exception
      when invalid_text_representation then
        raise exception using
          errcode = '22023',
          message = 'Amazon/Plaid match contains an invalid transaction id';
    end;

    if v_order_id is null or v_plaid_transaction_id is null then
      raise exception using
        errcode = '22023',
        message = 'Each Amazon/Plaid match requires an order and transaction id';
    end if;
    if not (v_order_id = any(v_order_ids)) then
      raise exception using
        errcode = '22023',
        message = 'Amazon/Plaid match is outside the requested order scope';
    end if;
    if v_order_id = any(v_match_order_ids) then
      raise exception using
        errcode = '22023',
        message = 'Amazon/Plaid reconciliation received a duplicate order';
    end if;
    if v_plaid_transaction_id = any(v_match_transaction_ids) then
      raise exception using
        errcode = '22023',
        message = 'Amazon/Plaid reconciliation received a reused Plaid charge';
    end if;

    v_match_order_ids := array_append(v_match_order_ids, v_order_id);
    v_match_transaction_ids :=
      array_append(v_match_transaction_ids, v_plaid_transaction_id);
    v_match_count := v_match_count + 1;
  end loop;

  -- Serialize Amazon reconciliation with the receipt lifecycle wrappers. The
  -- shared advisory lock is acquired before pending and transaction row locks.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  perform pending.id
  from public.pending_receipts as pending
  where pending.user_id = p_user_id
    and pending.status in ('pending', 'matched')
  order by pending.id
  for update;

  perform mapping.order_id
  from public.amazon_plaid_reconciliations as mapping
  where mapping.user_id = p_user_id
    and (
      mapping.order_id = any(v_order_ids)
      or mapping.plaid_transaction_id = any(v_match_transaction_ids)
    )
  order by mapping.order_id
  for update;

  select coalesce(
    array_agg(distinct candidate_id),
    array[]::uuid[]
  )
    into v_all_plaid_transaction_ids
  from (
    select unnest(v_match_transaction_ids) as candidate_id
    union all
    select unnest(v_legacy_broad_transaction_ids) as candidate_id
    union all
    select mapping.plaid_transaction_id
    from public.amazon_plaid_reconciliations as mapping
    where mapping.user_id = p_user_id
      and mapping.order_id = any(v_order_ids)
      and mapping.active
  ) as candidates
  where candidate_id is not null;

  perform transaction_row.id
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and (
      transaction_row.id = any(v_all_plaid_transaction_ids)
      or (
        transaction_row.source = 'amazon_business'
        and transaction_row.amazon_business_order_id = any(v_order_ids)
      )
      or (
        transaction_row.source = 'amazon_business_reconciliation'
        and transaction_row.amazon_business_order_id = any(v_order_ids)
      )
      or (
        transaction_row.plaid_transaction_id is not null
        and exists (
          select 1
          from unnest(v_order_ids) as scoped(order_id)
          where transaction_row.superseded_by_source in (
            'amazon_business:' || scoped.order_id,
            'amazon_business_receipt_evidence:' || scoped.order_id
          )
        )
      )
    )
  order by transaction_row.id
  for update;

  -- The former broad mode hid Amazon-looking bank rows without an order pair.
  -- Keep unmatched legacy aggregates hidden because exposing them can duplicate
  -- the item-level Amazon rows. Only exact-signature rows supplied by a
  -- comprehensive sync are eligible, and only a confidently matched row has
  -- the obsolete broad-review labels cleared before receiving an order-specific
  -- persisted mapping below.
  select coalesce(array_agg(transaction_row.id), array[]::uuid[])
    into v_legacy_broad_transaction_ids
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and transaction_row.id = any(v_legacy_broad_transaction_ids)
    and transaction_row.plaid_transaction_id is not null
    and transaction_row.superseded_by_source = 'amazon_business'
    and transaction_row.review_status = 'Superseded by Amazon Business'
    and transaction_row.review_note =
      'Hidden from normal review because Amazon Business line-item rows are now the source of record.';

  update public.transactions
  set
    review_status = null,
    review_note = null
  where user_id = p_user_id
    and id = any(v_legacy_broad_transaction_ids)
    and id = any(v_match_transaction_ids)
    and plaid_transaction_id is not null
    and superseded_by_source = 'amazon_business'
    and review_status = 'Superseded by Amazon Business'
    and review_note =
      'Hidden from normal review because Amazon Business line-item rows are now the source of record.';

  -- Upsert the accounting rows inside this same visibility transaction.
  -- Brand-new active lines enter a hidden staging state. Existing visibility is
  -- preserved until the pair loop chooses the final representation.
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
        message = 'Amazon Business transaction row is not owned by the sync user';
    end if;

    v_order_id :=
      nullif(btrim(v_transaction_row ->> 'amazon_business_order_id'), '');
    v_line_item_key := nullif(
      btrim(v_transaction_row ->> 'amazon_business_line_item_key'),
      ''
    );
    v_incoming_source :=
      nullif(btrim(v_transaction_row ->> 'superseded_by_source'), '');
    v_incoming_superseded_at :=
      nullif(btrim(v_transaction_row ->> 'superseded_at'), '')::timestamptz;
    if
      v_order_id is null
      or v_line_item_key is null
      or not (v_order_id = any(v_order_ids))
    then
      raise exception using
        errcode = '22023',
        message = 'Amazon Business transaction row is outside the order scope';
    end if;
    if v_incoming_source not in (
      'amazon_business_sync_staging',
      'amazon_business_line_item'
    ) then
      raise exception using
        errcode = '22023',
        message = 'Amazon Business transaction row has an invalid staging source';
    end if;

    insert into public.transactions as existing (
      user_id,
      date,
      amount,
      name,
      merchant_name,
      pending,
      source,
      source_payload,
      amazon_business_order_id,
      amazon_business_line_item_key,
      superseded_by_source,
      superseded_at
    )
    values (
      p_user_id,
      (v_transaction_row ->> 'date')::date,
      (v_transaction_row ->> 'amount')::numeric,
      nullif(v_transaction_row ->> 'name', ''),
      nullif(v_transaction_row ->> 'merchant_name', ''),
      coalesce((v_transaction_row ->> 'pending')::boolean, false),
      'amazon_business',
      coalesce(v_transaction_row -> 'source_payload', '{}'::jsonb),
      v_order_id,
      v_line_item_key,
      v_incoming_source,
      v_incoming_superseded_at
    )
    on conflict (
      user_id,
      amazon_business_order_id,
      amazon_business_line_item_key
    )
    do update set
      date = excluded.date,
      amount = excluded.amount,
      name = excluded.name,
      merchant_name = excluded.merchant_name,
      pending = excluded.pending,
      source = excluded.source,
      source_payload = excluded.source_payload,
      splits = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then '[]'::jsonb
        else existing.splits
      end,
      review_status = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then 'Review Required'
        else existing.review_status
      end,
      deduction_status = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then 'Review Required'
        else existing.deduction_status
      end,
      review_note = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then 'Amazon Business changed the source amount or date; review the transaction and receipt against the updated source facts.'
        else existing.review_note
      end,
      receipt_verified = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then false
        else existing.receipt_verified
      end,
      receipt_verified_at = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then null
        else existing.receipt_verified_at
      end,
      receipt_verified_by = case
        when
          existing.amount is distinct from excluded.amount
          or existing.date is distinct from excluded.date
          then null
        else existing.receipt_verified_by
      end,
      superseded_by_source = case
        when excluded.superseded_by_source = 'amazon_business_line_item'
          then excluded.superseded_by_source
        when existing.superseded_by_source = 'amazon_business_line_item'
          then 'amazon_business_sync_staging'
        else existing.superseded_by_source
      end,
      superseded_at = case
        when excluded.superseded_by_source = 'amazon_business_line_item'
          then excluded.superseded_at
        when existing.superseded_by_source = 'amazon_business_line_item'
          then excluded.superseded_at
        else existing.superseded_at
      end;

    v_transaction_row_count := v_transaction_row_count + 1;
  end loop;

  -- A Plaid row removed or hidden by another authoritative source can no
  -- longer represent the order. Retire that mapping and expose the current
  -- Amazon lines without reviving the removed bank row.
  for v_mapping in
    select
      mapping.order_id,
      mapping.plaid_transaction_id,
      mapping.difference_transaction_id
    from public.amazon_plaid_reconciliations as mapping
    left join public.transactions as plaid_row
      on plaid_row.id = mapping.plaid_transaction_id
      and plaid_row.user_id = mapping.user_id
    where mapping.user_id = p_user_id
      and mapping.order_id = any(v_order_ids)
      and mapping.active
      and not (mapping.order_id = any(v_match_order_ids))
      and (
        plaid_row.id is null
        or (
          plaid_row.superseded_at is not null
          and coalesce(plaid_row.superseded_by_source, '')
            not like 'amazon_business%'
        )
      )
    order by mapping.order_id
  loop
    update public.transactions
    set
      superseded_by_source = null,
      superseded_at = null
    where user_id = p_user_id
      and source = 'amazon_business'
      and amazon_business_order_id = v_mapping.order_id
      and (
        superseded_by_source = 'amazon_business_sync_staging'
        or superseded_by_source = 'amazon_plaid_receipt_evidence'
        or superseded_by_source like 'amazon_plaid_receipt_evidence:%'
      );
    get diagnostics v_changed_count = row_count;
    v_restored_amazon_line_count :=
      v_restored_amazon_line_count + v_changed_count;

    if v_mapping.difference_transaction_id is not null then
      update public.transactions
      set
        superseded_by_source = 'amazon_business_reconciliation_inactive',
        superseded_at = v_now
      where id = v_mapping.difference_transaction_id
        and user_id = p_user_id
        and source = 'amazon_business_reconciliation';
    end if;

    update public.amazon_plaid_reconciliations
    set
      active = false,
      updated_at = v_now
    where user_id = p_user_id
      and order_id = v_mapping.order_id;
    v_retired_mapping_count := v_retired_mapping_count + 1;
  end loop;

  -- If every current line for a previously paired order is now canceled or
  -- zero-dollar, retire the mapping explicitly. The Amazon rows stay hidden,
  -- the bank record becomes the sole visible audit row when it still exists,
  -- and any old difference is retired.
  for v_mapping in
    select
      mapping.order_id,
      mapping.plaid_transaction_id,
      mapping.difference_transaction_id
    from public.amazon_plaid_reconciliations as mapping
    where mapping.user_id = p_user_id
      and mapping.order_id = any(v_order_ids)
      and mapping.active
      and not (mapping.order_id = any(v_match_order_ids))
      and not exists (
        select 1
        from public.transactions as transaction_row
        where transaction_row.user_id = p_user_id
          and transaction_row.source = 'amazon_business'
          and transaction_row.amazon_business_order_id = mapping.order_id
          and (
            transaction_row.superseded_at is null
            or transaction_row.superseded_by_source =
              'amazon_business_sync_staging'
            or transaction_row.superseded_by_source =
              'amazon_plaid_receipt_evidence'
            or transaction_row.superseded_by_source like
              'amazon_plaid_receipt_evidence:%'
          )
      )
    order by mapping.order_id
  loop
    update public.transactions
    set
      superseded_by_source = null,
      superseded_at = null
    where id = v_mapping.plaid_transaction_id
      and user_id = p_user_id
      and plaid_transaction_id is not null
      and (
        superseded_at is null
        or coalesce(superseded_by_source, '') like 'amazon_business%'
      );
    get diagnostics v_changed_count = row_count;
    if v_changed_count > 0 then
      v_restored_plaid_count := v_restored_plaid_count + 1;
    end if;

    if v_mapping.difference_transaction_id is not null then
      update public.transactions
      set
        superseded_by_source = 'amazon_business_reconciliation_inactive',
        superseded_at = v_now
      where id = v_mapping.difference_transaction_id
        and user_id = p_user_id
        and source = 'amazon_business_reconciliation';
    end if;

    update public.amazon_plaid_reconciliations
    set
      active = false,
      updated_at = v_now
    where user_id = p_user_id
      and order_id = v_mapping.order_id;
    v_retired_mapping_count := v_retired_mapping_count + 1;
  end loop;

  select count(*)
    into v_deferred_mapping_count
  from public.amazon_plaid_reconciliations as mapping
  where mapping.user_id = p_user_id
    and mapping.order_id = any(v_order_ids)
    and mapping.active
    and not (mapping.order_id = any(v_match_order_ids));
  if v_deferred_mapping_count > 0 then
    raise exception using
      errcode = 'P0001',
      message = 'A persisted Amazon/Plaid pair could not be safely recomputed';
  end if;

  for v_match in
    select match_row.value
    from jsonb_array_elements(coalesce(p_matches, '[]'::jsonb)) as match_row(value)
  loop
    v_order_id := btrim(v_match ->> 'order_id');
    v_plaid_transaction_id := (v_match ->> 'transaction_id')::uuid;
    v_difference_transaction_id := null;
    v_old_plaid_transaction_id := null;
    v_old_difference_transaction_id := null;
    v_restored_receipt_urls := array[]::text[];

    if exists (
      select 1
      from public.amazon_plaid_reconciliations as mapping
      where mapping.user_id = p_user_id
        and mapping.plaid_transaction_id = v_plaid_transaction_id
        and mapping.order_id <> v_order_id
        and mapping.active
    ) then
      raise exception using
        errcode = '23505',
        message = 'Plaid charge is already paired to another Amazon order';
    end if;

    select
      mapping.plaid_transaction_id,
      mapping.difference_transaction_id
      into
        v_old_plaid_transaction_id,
        v_old_difference_transaction_id
    from public.amazon_plaid_reconciliations as mapping
    where mapping.user_id = p_user_id
      and mapping.order_id = v_order_id
      and mapping.active;
    v_is_persisted_match :=
      v_old_plaid_transaction_id = v_plaid_transaction_id;

    select
      transaction_row.id,
      transaction_row.date,
      transaction_row.amount,
      transaction_row.receipt_url,
      transaction_row.receipt_verified,
      transaction_row.receipt_verified_at,
      transaction_row.receipt_verified_by,
      transaction_row.superseded_at,
      transaction_row.superseded_by_source
      into v_plaid
    from public.transactions as transaction_row
    where transaction_row.id = v_plaid_transaction_id
      and transaction_row.user_id = p_user_id
      and transaction_row.plaid_transaction_id is not null;

    if not found then
      raise exception using
        errcode = 'P0001',
        message = 'Matched Plaid transaction is missing or not owned by the user';
    end if;
    if
      v_plaid.superseded_at is not null
      and coalesce(v_plaid.superseded_by_source, '') not like 'amazon_business%'
    then
      raise exception using
        errcode = 'P0001',
        message = 'Matched Plaid transaction is hidden by another source';
    end if;

    select count(*), coalesce(sum(abs(transaction_row.amount)), 0)
      into v_expected_amazon_rows, v_amazon_amount
    from public.transactions as transaction_row
    where transaction_row.user_id = p_user_id
      and transaction_row.source = 'amazon_business'
      and transaction_row.amazon_business_order_id = v_order_id
      and (
        transaction_row.superseded_at is null
        or transaction_row.superseded_by_source =
          'amazon_business_sync_staging'
        or transaction_row.superseded_by_source =
          'amazon_plaid_receipt_evidence'
        or transaction_row.superseded_by_source like
          'amazon_plaid_receipt_evidence:%'
      );

    if v_expected_amazon_rows = 0 then
      raise exception using
        errcode = 'P0001',
        message = 'Matched Amazon order has no reconcilable transaction rows';
    end if;

    v_plaid_has_receipt :=
      nullif(btrim(coalesce(v_plaid.receipt_url, '')), '') is not null
      or coalesce(v_plaid.receipt_verified, false)
      or v_plaid.receipt_verified_at is not null
      or v_plaid.receipt_verified_by is not null
      or exists (
        select 1
        from public.pending_receipts as pending
        where pending.user_id = p_user_id
          and pending.status = 'matched'
          and pending.matched_transaction_id = v_plaid_transaction_id
      );

    select exists (
      select 1
      from public.transactions as transaction_row
      where transaction_row.user_id = p_user_id
        and transaction_row.source = 'amazon_business'
        and transaction_row.amazon_business_order_id = v_order_id
        and (
          transaction_row.superseded_at is null
          or transaction_row.superseded_by_source =
            'amazon_business_sync_staging'
          or transaction_row.superseded_by_source =
            'amazon_plaid_receipt_evidence'
          or transaction_row.superseded_by_source like
            'amazon_plaid_receipt_evidence:%'
        )
        and (
          nullif(btrim(coalesce(transaction_row.receipt_url, '')), '')
            is not null
          or transaction_row.receipt_verified
          or transaction_row.receipt_verified_at is not null
          or transaction_row.receipt_verified_by is not null
          or exists (
            select 1
            from public.pending_receipts as pending
            where pending.user_id = p_user_id
              and pending.status = 'matched'
              and pending.matched_transaction_id = transaction_row.id
          )
        )
    )
      into v_amazon_has_receipt;

    v_plaid_amount := round(abs(v_plaid.amount)::numeric, 2);
    v_amazon_amount := round(v_amazon_amount::numeric, 2);
    v_difference_amount := round(v_plaid_amount - v_amazon_amount, 2);
    if
      abs(v_difference_amount) >
        greatest(1.00::numeric, round(v_plaid_amount * 0.03, 2))
      and not v_is_persisted_match
    then
      raise exception using
        errcode = 'P0001',
        message = 'Amazon/Plaid match changed beyond the allowed tolerance';
    end if;

    -- Amazon is connected to expose categorizable item-level facts. A matched
    -- aggregate bank charge is therefore always the hidden audit row; receipt
    -- evidence on that row never replaces the Amazon lines as the accounting
    -- representation.
    v_visible_representation := 'amazon_lines';

    -- A replaced prior bank candidate must remain hidden; otherwise switching
    -- the pair could expose it alongside the newly selected representation.
    if
      v_old_plaid_transaction_id is not null
      and v_old_plaid_transaction_id <> v_plaid_transaction_id
    then
      update public.transactions
      set
        superseded_by_source = 'amazon_business:' || v_order_id,
        superseded_at = v_now
      where id = v_old_plaid_transaction_id
        and user_id = p_user_id
        and plaid_transaction_id is not null
        and (
          superseded_at is null
          or coalesce(superseded_by_source, '') like 'amazon_business%'
        );
    end if;

    -- Inbox-originated evidence cannot remain matched to the hidden bank row.
    -- Restore it to Pending atomically. Only clear the bank pointer when it
    -- references that exact inbox object; independent direct-upload evidence
    -- and its verification metadata remain on the hidden audit row.
    with restored as (
      update public.pending_receipts
      set
        status = 'pending',
        matched_transaction_id = null,
        matched_at = null,
        match_score = null,
        match_note = null
      where user_id = p_user_id
        and status = 'matched'
        and matched_transaction_id = v_plaid_transaction_id
      returning receipt_url
    )
    select coalesce(
      array_agg(restored.receipt_url),
      array[]::text[]
    )
      into v_restored_receipt_urls
    from restored;

    v_restored_pending_receipt_count :=
      v_restored_pending_receipt_count +
        cardinality(v_restored_receipt_urls);
    v_plaid_receipt_is_inbox_object :=
      cardinality(v_restored_receipt_urls) > 0
      and coalesce(
        v_plaid.receipt_url = any(v_restored_receipt_urls),
        false
      );
    v_plaid_has_direct_receipt :=
      (
        nullif(btrim(coalesce(v_plaid.receipt_url, '')), '') is not null
        and not v_plaid_receipt_is_inbox_object
      )
      or (
        (
          coalesce(v_plaid.receipt_verified, false)
          or v_plaid.receipt_verified_at is not null
          or v_plaid.receipt_verified_by is not null
        )
        and not v_plaid_receipt_is_inbox_object
      );

    if v_plaid_receipt_is_inbox_object then
      update public.transactions
      set
        receipt_url = null,
        receipt_verified = false,
        receipt_verified_at = null,
        receipt_verified_by = null
      where id = v_plaid_transaction_id
        and user_id = p_user_id;
    end if;

    if v_plaid_has_direct_receipt then
      v_unlinked_plaid_receipt_evidence_count :=
        v_unlinked_plaid_receipt_evidence_count + 1;
    end if;

    update public.transactions
      set
        superseded_by_source = null,
        superseded_at = null
      where user_id = p_user_id
        and source = 'amazon_business'
        and amazon_business_order_id = v_order_id
        and (
          superseded_by_source = 'amazon_business_sync_staging'
          or
          superseded_by_source = 'amazon_plaid_receipt_evidence'
          or superseded_by_source like 'amazon_plaid_receipt_evidence:%'
        );
      get diagnostics v_changed_count = row_count;
      v_restored_amazon_line_count :=
        v_restored_amazon_line_count + v_changed_count;

    update public.transactions
      set
        superseded_by_source = case
          when v_plaid_has_direct_receipt
            then 'amazon_business_receipt_evidence:' || v_order_id
          else 'amazon_business:' || v_order_id
        end,
        superseded_at = v_now
      where id = v_plaid_transaction_id
        and user_id = p_user_id
        and plaid_transaction_id is not null
        and (
          superseded_at is null
          or coalesce(superseded_by_source, '') like 'amazon_business%'
        );
      get diagnostics v_changed_count = row_count;
      if v_changed_count <> 1 then
        raise exception using
          errcode = 'P0001',
          message = 'Plaid charge changed during Amazon reconciliation';
      end if;
      v_superseded_plaid_count := v_superseded_plaid_count + 1;

    if v_difference_amount <> 0 then
        v_reconciliation_key :=
          'amazon-plaid-difference:' || v_order_id || ':' ||
            v_plaid_transaction_id::text;

        insert into public.transactions as existing (
          user_id,
          date,
          amount,
          name,
          merchant_name,
          category,
          review_status,
          deduction_status,
          review_note,
          pending,
          source,
          source_payload,
          amazon_business_order_id,
          amazon_business_reconciliation_key,
          superseded_by_source,
          superseded_at
        )
        values (
          p_user_id,
          v_plaid.date,
          v_difference_amount,
          'Amazon reconciliation difference for order ' || v_order_id,
          'Amazon Business',
          'Needs Review',
          'Review Required',
          'Review Required',
          'Review the difference between the bank charge and imported Amazon order lines.',
          false,
          'amazon_business_reconciliation',
          jsonb_build_object(
            'order_id', v_order_id,
            'plaid_transaction_id', v_plaid_transaction_id,
            'plaid_amount', v_plaid_amount,
            'amazon_line_amount', v_amazon_amount,
            'difference_amount', v_difference_amount
          ),
          v_order_id,
          v_reconciliation_key,
          null,
          null
        )
        on conflict (
          user_id,
          amazon_business_reconciliation_key
        ) where amazon_business_reconciliation_key is not null
        do update set
          date = excluded.date,
          amount = excluded.amount,
          name = excluded.name,
          merchant_name = excluded.merchant_name,
          category = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then 'Needs Review'
            else existing.category
          end,
          splits = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then '[]'::jsonb
            else existing.splits
          end,
          review_status = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then 'Review Required'
            else existing.review_status
          end,
          deduction_status = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then 'Review Required'
            else existing.deduction_status
          end,
          review_note = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then 'Review the changed source facts behind the bank and Amazon reconciliation difference.'
            else existing.review_note
          end,
          receipt_verified = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then false
            else existing.receipt_verified
          end,
          receipt_verified_at = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then null
            else existing.receipt_verified_at
          end,
          receipt_verified_by = case
            when
              existing.amount is distinct from excluded.amount
              or existing.date is distinct from excluded.date
              then null
            else existing.receipt_verified_by
          end,
          pending = excluded.pending,
          source = excluded.source,
          source_payload = excluded.source_payload,
          amazon_business_order_id = excluded.amazon_business_order_id,
          superseded_by_source = null,
          superseded_at = null
        returning id into v_difference_transaction_id;

        v_difference_transaction_count :=
          v_difference_transaction_count + 1;
      elsif v_old_difference_transaction_id is not null then
        update public.transactions
        set
          superseded_by_source = 'amazon_business_reconciliation_inactive',
          superseded_at = v_now
        where id = v_old_difference_transaction_id
          and user_id = p_user_id
          and source = 'amazon_business_reconciliation';
      end if;

    if
      v_old_difference_transaction_id is not null
      and v_old_difference_transaction_id is distinct from
        v_difference_transaction_id
    then
      update public.transactions
      set
        superseded_by_source = 'amazon_business_reconciliation_inactive',
        superseded_at = v_now
      where id = v_old_difference_transaction_id
        and user_id = p_user_id
        and source = 'amazon_business_reconciliation';
    end if;

    insert into public.amazon_plaid_reconciliations (
      user_id,
      order_id,
      plaid_transaction_id,
      difference_transaction_id,
      visible_representation,
      plaid_receipt_evidence,
      amazon_receipt_evidence,
      unlinked_plaid_receipt_evidence,
      receipt_evidence_note,
      active,
      created_at,
      updated_at
    )
    values (
      p_user_id,
      v_order_id,
      v_plaid_transaction_id,
      v_difference_transaction_id,
      v_visible_representation,
      v_plaid_has_receipt,
      v_amazon_has_receipt,
      v_plaid_has_direct_receipt,
      case
        when v_plaid_has_direct_receipt
          then 'Direct receipt evidence remains on the hidden Plaid audit row and is not linked to individual Amazon items.'
        else null
      end,
      true,
      v_now,
      v_now
    )
    on conflict (user_id, order_id)
    do update set
      plaid_transaction_id = excluded.plaid_transaction_id,
      difference_transaction_id = excluded.difference_transaction_id,
      visible_representation = excluded.visible_representation,
      plaid_receipt_evidence = excluded.plaid_receipt_evidence,
      amazon_receipt_evidence = excluded.amazon_receipt_evidence,
      unlinked_plaid_receipt_evidence =
        excluded.unlinked_plaid_receipt_evidence,
      receipt_evidence_note = excluded.receipt_evidence_note,
      active = true,
      updated_at = excluded.updated_at;

    v_results := v_results || jsonb_build_array(jsonb_build_object(
      'transaction_id', v_plaid_transaction_id,
      'order_id', v_order_id,
      'visible_representation', v_visible_representation,
      'plaid_receipt_evidence', v_plaid_has_receipt,
      'amazon_receipt_evidence', v_amazon_has_receipt,
      'unlinked_plaid_receipt_evidence', v_plaid_has_direct_receipt,
      'plaid_amount', v_plaid_amount,
      'amazon_line_amount', v_amazon_amount,
      'difference_amount', v_difference_amount,
      'difference_transaction_id', v_difference_transaction_id
    ));
  end loop;

  -- Unmatched active Amazon lines are accounting rows only when no connected
  -- Plaid source can later introduce a competing bank charge. This also
  -- handles the transition from Amazon-only to Plaid-connected by staging rows
  -- that were visible on an earlier sync.
  if coalesce(p_hold_unmatched_for_plaid, true) then
    update public.transactions as transaction_row
    set
      superseded_by_source = 'amazon_business_sync_staging',
      superseded_at = v_now
    where transaction_row.user_id = p_user_id
      and transaction_row.source = 'amazon_business'
      and transaction_row.amazon_business_order_id = any(v_order_ids)
      and not (
        transaction_row.amazon_business_order_id = any(v_match_order_ids)
      )
      and transaction_row.superseded_at is null;
    get diagnostics v_staged_amazon_line_count = row_count;
  else
    update public.transactions as transaction_row
    set
      superseded_by_source = null,
      superseded_at = null
    where transaction_row.user_id = p_user_id
      and transaction_row.source = 'amazon_business'
      and transaction_row.amazon_business_order_id = any(v_order_ids)
      and not (
        transaction_row.amazon_business_order_id = any(v_match_order_ids)
      )
      and transaction_row.superseded_by_source =
        'amazon_business_sync_staging';
    get diagnostics v_changed_count = row_count;
    v_restored_amazon_line_count :=
      v_restored_amazon_line_count + v_changed_count;
  end if;

  select count(distinct transaction_row.amazon_business_order_id)
    into v_visible_unmatched_order_count
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and transaction_row.source = 'amazon_business'
    and transaction_row.amazon_business_order_id = any(v_order_ids)
    and not (
      transaction_row.amazon_business_order_id = any(v_match_order_ids)
    )
    and transaction_row.superseded_at is null;
  if
    coalesce(p_hold_unmatched_for_plaid, true)
    and v_visible_unmatched_order_count > 0
  then
    raise exception using
      errcode = 'P0001',
      message = 'Plaid-connected reconciliation left unmatched Amazon orders visible';
  end if;

  select count(distinct transaction_row.amazon_business_order_id)
    into v_unreconciled_staged_order_count
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and transaction_row.source = 'amazon_business'
    and transaction_row.amazon_business_order_id = any(v_order_ids)
    and transaction_row.superseded_by_source =
      'amazon_business_sync_staging';
  if
    not coalesce(p_hold_unmatched_for_plaid, true)
    and v_unreconciled_staged_order_count > 0
  then
    raise exception using
      errcode = 'P0001',
      message = 'Amazon-only reconciliation left active orders in staging';
  end if;

  select count(*)
    into v_legacy_broad_review_count
  from public.transactions as transaction_row
  where transaction_row.user_id = p_user_id
    and transaction_row.id = any(v_legacy_broad_transaction_ids)
    and not (transaction_row.id = any(v_match_transaction_ids))
    and transaction_row.plaid_transaction_id is not null
    and transaction_row.superseded_by_source = 'amazon_business'
    and transaction_row.review_status = 'Superseded by Amazon Business'
    and transaction_row.review_note =
      'Hidden from normal review because Amazon Business line-item rows are now the source of record.';

  return jsonb_build_object(
    'match_count', v_match_count,
    'superseded_plaid_count', v_superseded_plaid_count,
    'restored_plaid_count', v_restored_plaid_count,
    'hidden_amazon_line_count', v_hidden_amazon_line_count,
    'restored_amazon_line_count', v_restored_amazon_line_count,
    'difference_transaction_count', v_difference_transaction_count,
    'deferred_mapping_count', v_deferred_mapping_count,
    'retired_mapping_count', v_retired_mapping_count,
    'restored_pending_receipt_count', v_restored_pending_receipt_count,
    'unlinked_plaid_receipt_evidence_count',
      v_unlinked_plaid_receipt_evidence_count,
    'legacy_broad_review_count', v_legacy_broad_review_count,
    'transaction_row_count', v_transaction_row_count,
    'staged_amazon_line_count', v_staged_amazon_line_count,
    'unreconciled_staged_order_count',
      v_unreconciled_staged_order_count,
    'matches', v_results
  );
end;
$$;

revoke all on function public.reconcile_amazon_plaid_visibility(
  uuid,
  text[],
  jsonb,
  jsonb,
  boolean,
  uuid[]
) from public, anon, authenticated;

grant execute on function public.reconcile_amazon_plaid_visibility(
  uuid,
  text[],
  jsonb,
  jsonb,
  boolean,
  uuid[]
) to service_role;
