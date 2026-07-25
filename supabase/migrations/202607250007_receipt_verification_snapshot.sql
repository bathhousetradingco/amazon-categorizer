-- Verification is valid only for the exact receipt object the user reviewed.
-- Locking and comparing the path in the database prevents a concurrent
-- replacement from inheriting verification for a different file.

-- Receipt lifecycle changes share the same per-user advisory lock as Amazon
-- reconciliation. A request that was started while a row was visible must not
-- resume after reconciliation and mutate the now-hidden accounting side.
create or replace function public.set_owned_transaction_receipt(
  p_transaction_id uuid,
  p_new_receipt_url text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
  v_superseded_at timestamptz;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Changing a transaction receipt requires an authenticated user';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_authenticated_user_id::text, 0)
  );

  select transaction_row.superseded_at
    into v_superseded_at
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if v_superseded_at is not null then
    raise exception using
      errcode = '55000',
      message =
        'A source-hidden transaction cannot accept receipt changes';
  end if;

  if
    p_new_receipt_url is not null
    and not public.is_direct_transaction_receipt_path(
      p_new_receipt_url,
      p_transaction_id
    )
  then
    raise exception using
      errcode = '22023',
      message =
        'New receipt path must be bound to the destination transaction';
  end if;

  return public.set_owned_transaction_receipt_internal_202607250003(
    p_transaction_id,
    p_new_receipt_url
  );
end;
$$;

revoke all on function public.set_owned_transaction_receipt(uuid, text)
from public, anon, authenticated, service_role;

grant execute on function public.set_owned_transaction_receipt(uuid, text)
to authenticated;

create or replace function public.repair_owned_transaction_receipt_file(
  p_transaction_id uuid,
  p_new_receipt_url text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
  v_superseded_at timestamptz;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Repairing a transaction receipt requires an authenticated user';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_authenticated_user_id::text, 0)
  );

  select transaction_row.superseded_at
    into v_superseded_at
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if v_superseded_at is not null then
    raise exception using
      errcode = '55000',
      message =
        'A source-hidden transaction cannot accept receipt repairs';
  end if;

  if not public.is_direct_transaction_receipt_path(
    p_new_receipt_url,
    p_transaction_id
  ) then
    raise exception using
      errcode = '22023',
      message =
        'Replacement receipt path must be bound to the destination transaction';
  end if;

  return
    public.repair_owned_transaction_receipt_file_internal_202607250003(
      p_transaction_id,
      p_new_receipt_url
    );
end;
$$;

revoke all on function
  public.repair_owned_transaction_receipt_file(uuid, text)
from public, anon, authenticated, service_role;

grant execute on function
  public.repair_owned_transaction_receipt_file(uuid, text)
to authenticated;

alter function public.delete_owned_transaction(uuid)
  rename to delete_owned_transaction_internal_202607250003;

revoke all on function
  public.delete_owned_transaction_internal_202607250003(uuid)
from public, anon, authenticated, service_role;

create or replace function public.delete_owned_transaction(
  p_transaction_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
  v_superseded_at timestamptz;
  v_source text;
  v_plaid_transaction_id text;
  v_account_id text;
  v_item_id text;
  v_amazon_business_order_id text;
  v_amazon_business_line_item_key text;
  v_amazon_business_reconciliation_key text;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Deleting a transaction requires an authenticated user';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_authenticated_user_id::text, 0)
  );

  select
    transaction_row.superseded_at,
    transaction_row.source,
    transaction_row.plaid_transaction_id,
    transaction_row.account_id,
    transaction_row.item_id,
    transaction_row.amazon_business_order_id,
    transaction_row.amazon_business_line_item_key,
    transaction_row.amazon_business_reconciliation_key
    into
      v_superseded_at,
      v_source,
      v_plaid_transaction_id,
      v_account_id,
      v_item_id,
      v_amazon_business_order_id,
      v_amazon_business_line_item_key,
      v_amazon_business_reconciliation_key
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if v_superseded_at is not null then
    raise exception using
      errcode = '55000',
      message =
        'A source-hidden transaction cannot be deleted from the review workflow';
  end if;

  if
    coalesce(nullif(btrim(v_source), ''), 'manual') <> 'manual'
    or nullif(btrim(v_plaid_transaction_id), '') is not null
    or nullif(btrim(v_account_id), '') is not null
    or nullif(btrim(v_item_id), '') is not null
    or nullif(btrim(v_amazon_business_order_id), '') is not null
    or nullif(btrim(v_amazon_business_line_item_key), '') is not null
    or nullif(btrim(v_amazon_business_reconciliation_key), '') is not null
    or exists (
      select 1
      from public.amazon_plaid_reconciliations as mapping
      where mapping.user_id = v_authenticated_user_id
        and (
          mapping.plaid_transaction_id = p_transaction_id
          or mapping.difference_transaction_id = p_transaction_id
        )
    )
  then
    raise exception using
      errcode = '55000',
      message =
        'Source-managed transactions cannot be deleted individually; disconnect or resync the source instead';
  end if;

  return public.delete_owned_transaction_internal_202607250003(
    p_transaction_id
  );
end;
$$;

revoke all on function public.delete_owned_transaction(uuid)
from public, anon, authenticated, service_role;

grant execute on function public.delete_owned_transaction(uuid)
to authenticated;

create or replace function public.set_owned_transaction_receipt_verification(
  p_transaction_id uuid,
  p_expected_receipt_url text,
  p_verified boolean
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
  v_expected_receipt_url text;
  v_current_receipt_url text;
  v_receipt_verified boolean;
  v_receipt_verified_at timestamptz;
  v_receipt_verified_by uuid;
  v_matches_expected_receipt boolean;
  v_changed boolean := false;
  v_superseded_at timestamptz;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Changing receipt verification requires an authenticated user';
  end if;

  v_expected_receipt_url := nullif(btrim(p_expected_receipt_url), '');
  if v_expected_receipt_url is null then
    raise exception using
      errcode = '22023',
      message = 'Receipt verification requires the reviewed receipt path';
  end if;

  if p_verified is null then
    raise exception using
      errcode = '22023',
      message = 'Receipt verification state is required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_authenticated_user_id::text, 0)
  );

  select
    transaction_row.receipt_url,
    transaction_row.receipt_verified,
    transaction_row.receipt_verified_at,
    transaction_row.receipt_verified_by,
    transaction_row.superseded_at
  into
    v_current_receipt_url,
    v_receipt_verified,
    v_receipt_verified_at,
    v_receipt_verified_by,
    v_superseded_at
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if v_superseded_at is not null then
    raise exception using
      errcode = '55000',
      message =
        'A source-hidden transaction cannot accept receipt verification';
  end if;

  v_matches_expected_receipt :=
    nullif(btrim(v_current_receipt_url), '') is not null
    and v_current_receipt_url is not distinct from v_expected_receipt_url;

  if v_matches_expected_receipt then
    v_changed := v_receipt_verified is distinct from p_verified;

    update public.transactions
    set receipt_verified = p_verified
    where id = p_transaction_id
      and user_id = v_authenticated_user_id
      and receipt_url is not distinct from v_expected_receipt_url
    returning
      receipt_url,
      receipt_verified,
      receipt_verified_at,
      receipt_verified_by
    into
      v_current_receipt_url,
      v_receipt_verified,
      v_receipt_verified_at,
      v_receipt_verified_by;

    if not found then
      raise exception using
        errcode = 'P0001',
        message = 'Receipt changed while verification was being saved';
    end if;
  end if;

  return jsonb_build_object(
    'transaction_id', p_transaction_id,
    'expected_receipt_url', v_expected_receipt_url,
    'receipt_url', v_current_receipt_url,
    'matched_expected_receipt', v_matches_expected_receipt,
    'changed', v_changed,
    'receipt_verified', coalesce(v_receipt_verified, false),
    'receipt_verified_at', v_receipt_verified_at,
    'receipt_verified_by', v_receipt_verified_by
  );
end;
$$;

revoke all on function
  public.set_owned_transaction_receipt_verification(uuid, text, boolean)
from public, anon, authenticated, service_role;

grant execute on function
  public.set_owned_transaction_receipt_verification(uuid, text, boolean)
to authenticated;

-- Direct authenticated verification is revoked by migration 202607250010,
-- after the path-bound browser client has been published.
