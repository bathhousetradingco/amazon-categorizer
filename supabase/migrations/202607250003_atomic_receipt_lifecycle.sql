-- Keep transaction receipt changes and their originating inbox rows consistent.
-- Storage deletion remains a post-commit client action. Each RPC returns the
-- only old object path that is safe to delete as `storage_cleanup_path`; a null
-- value means every old receipt object must be preserved.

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
  v_previous_receipt_url text;
  v_new_receipt_url text;
  v_restored_pending_receipt_ids uuid[] := array[]::uuid[];
  v_restored_receipt_urls text[] := array[]::text[];
  v_operation text;
  v_preserve_previous_storage boolean := false;
  v_delete_previous_storage boolean := false;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Changing a transaction receipt requires an authenticated user';
  end if;

  v_new_receipt_url := nullif(btrim(p_new_receipt_url), '');
  if p_new_receipt_url is not null and v_new_receipt_url is null then
    raise exception using
      errcode = '22023',
      message = 'New receipt path cannot be blank; pass null to detach';
  end if;

  select transaction_row.receipt_url
    into v_previous_receipt_url
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if v_previous_receipt_url is not distinct from v_new_receipt_url then
    return jsonb_build_object(
      'transaction_id', p_transaction_id,
      'operation', 'unchanged',
      'changed', false,
      'deleted', false,
      'previous_receipt_url', v_previous_receipt_url,
      'receipt_url', v_previous_receipt_url,
      'restored_pending_receipt_ids', to_jsonb(v_restored_pending_receipt_ids),
      'receipt_restored_to_inbox', false,
      'updated_pending_receipt_ids', '[]'::jsonb,
      'pending_receipt_path_updated', false,
      'preserve_previous_receipt_storage',
        nullif(btrim(v_previous_receipt_url), '') is not null,
      'delete_previous_receipt_storage', false,
      'storage_cleanup_path', null::text
    );
  end if;

  with restored as (
    update public.pending_receipts
    set
      status = 'pending',
      matched_transaction_id = null,
      matched_at = null,
      match_score = null,
      match_note = null
    where user_id = v_authenticated_user_id
      and matched_transaction_id = p_transaction_id
      and status = 'matched'
    returning id, receipt_url
  )
  select
    coalesce(
      array_agg(restored.id order by restored.id),
      array[]::uuid[]
    ),
    coalesce(
      array_agg(restored.receipt_url order by restored.id),
      array[]::text[]
    )
    into
      v_restored_pending_receipt_ids,
      v_restored_receipt_urls
  from restored;

  update public.transactions
  set
    receipt_url = v_new_receipt_url,
    receipt_verified = false,
    receipt_verified_at = null,
    receipt_verified_by = null
  where id = p_transaction_id
    and user_id = v_authenticated_user_id;

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'Transaction changed while its receipt was being updated';
  end if;

  v_preserve_previous_storage :=
    nullif(btrim(v_previous_receipt_url), '') is not null
    and v_previous_receipt_url = any(v_restored_receipt_urls);
  v_delete_previous_storage :=
    nullif(btrim(v_previous_receipt_url), '') is not null
    and not v_preserve_previous_storage;

  if v_new_receipt_url is null then
    v_operation := 'detach';
  elsif nullif(btrim(v_previous_receipt_url), '') is null then
    v_operation := 'attach';
  else
    v_operation := 'replace';
  end if;

  return jsonb_build_object(
    'transaction_id', p_transaction_id,
    'operation', v_operation,
    'changed', true,
    'deleted', false,
    'previous_receipt_url', v_previous_receipt_url,
    'receipt_url', v_new_receipt_url,
    'restored_pending_receipt_ids',
      to_jsonb(v_restored_pending_receipt_ids),
    'receipt_restored_to_inbox',
      cardinality(v_restored_pending_receipt_ids) > 0,
    'updated_pending_receipt_ids', '[]'::jsonb,
    'pending_receipt_path_updated', false,
    'preserve_previous_receipt_storage', v_preserve_previous_storage,
    'delete_previous_receipt_storage', v_delete_previous_storage,
    'storage_cleanup_path',
      case
        when v_delete_previous_storage then v_previous_receipt_url
        else null
      end
  );
end;
$$;

revoke all on function public.set_owned_transaction_receipt(
  uuid,
  text
) from public, anon, authenticated;

grant execute on function public.set_owned_transaction_receipt(
  uuid,
  text
) to authenticated;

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
  v_previous_receipt_url text;
  v_new_receipt_url text;
  v_linked_pending_receipt_ids uuid[] := array[]::uuid[];
  v_linked_pending_receipt_urls text[] := array[]::text[];
  v_linked_pending_receipt record;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Repairing a transaction receipt requires an authenticated user';
  end if;

  v_new_receipt_url := nullif(btrim(p_new_receipt_url), '');
  if v_new_receipt_url is null then
    raise exception using
      errcode = '22023',
      message = 'Receipt repair requires a nonblank replacement path';
  end if;

  select transaction_row.receipt_url
    into v_previous_receipt_url
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  if nullif(btrim(v_previous_receipt_url), '') is null then
    raise exception using
      errcode = '22023',
      message = 'Receipt repair requires an existing attached receipt';
  end if;

  if v_previous_receipt_url is not distinct from v_new_receipt_url then
    raise exception using
      errcode = '22023',
      message = 'Receipt repair must use a new storage path';
  end if;

  for v_linked_pending_receipt in
    select pending.id, pending.receipt_url
    from public.pending_receipts as pending
    where pending.user_id = v_authenticated_user_id
      and pending.matched_transaction_id = p_transaction_id
      and pending.status = 'matched'
    order by pending.id
    for update
  loop
    v_linked_pending_receipt_ids := array_append(
      v_linked_pending_receipt_ids,
      v_linked_pending_receipt.id
    );
    v_linked_pending_receipt_urls := array_append(
      v_linked_pending_receipt_urls,
      v_linked_pending_receipt.receipt_url
    );
  end loop;

  if cardinality(v_linked_pending_receipt_ids) > 1 then
    raise exception using
      errcode = '23514',
      message = 'Transaction has more than one matched inbox receipt';
  end if;

  if
    cardinality(v_linked_pending_receipt_ids) = 1
    and v_linked_pending_receipt_urls[1] is distinct from
      v_previous_receipt_url
  then
    raise exception using
      errcode = '23514',
      message = 'Matched inbox receipt path does not match the transaction receipt';
  end if;

  update public.transactions
  set
    receipt_url = v_new_receipt_url,
    receipt_verified = false,
    receipt_verified_at = null,
    receipt_verified_by = null
  where id = p_transaction_id
    and user_id = v_authenticated_user_id;

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'Transaction changed while its receipt was being repaired';
  end if;

  if cardinality(v_linked_pending_receipt_ids) = 1 then
    update public.pending_receipts
    set receipt_url = v_new_receipt_url
    where id = v_linked_pending_receipt_ids[1]
      and user_id = v_authenticated_user_id
      and matched_transaction_id = p_transaction_id
      and status = 'matched'
      and receipt_url = v_previous_receipt_url;

    if not found then
      raise exception using
        errcode = 'P0001',
        message = 'Matched inbox receipt changed while its file was being repaired';
    end if;
  end if;

  return jsonb_build_object(
    'transaction_id', p_transaction_id,
    'operation', 'format_repair',
    'changed', true,
    'deleted', false,
    'previous_receipt_url', v_previous_receipt_url,
    'receipt_url', v_new_receipt_url,
    'restored_pending_receipt_ids', '[]'::jsonb,
    'receipt_restored_to_inbox', false,
    'updated_pending_receipt_ids',
      to_jsonb(v_linked_pending_receipt_ids),
    'pending_receipt_path_updated',
      cardinality(v_linked_pending_receipt_ids) = 1,
    'preserve_previous_receipt_storage', false,
    'delete_previous_receipt_storage', true,
    'storage_cleanup_path', v_previous_receipt_url
  );
end;
$$;

revoke all on function public.repair_owned_transaction_receipt_file(
  uuid,
  text
) from public, anon, authenticated;

grant execute on function public.repair_owned_transaction_receipt_file(
  uuid,
  text
) to authenticated;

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
  v_previous_receipt_url text;
  v_deleted_transaction_id uuid;
  v_restored_pending_receipt_ids uuid[] := array[]::uuid[];
  v_restored_receipt_urls text[] := array[]::text[];
  v_preserve_previous_storage boolean := false;
  v_delete_previous_storage boolean := false;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Deleting a transaction requires an authenticated user';
  end if;

  select transaction_row.receipt_url
    into v_previous_receipt_url
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = v_authenticated_user_id
  for update;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Transaction not found';
  end if;

  with restored as (
    update public.pending_receipts
    set
      status = 'pending',
      matched_transaction_id = null,
      matched_at = null,
      match_score = null,
      match_note = null
    where user_id = v_authenticated_user_id
      and matched_transaction_id = p_transaction_id
      and status = 'matched'
    returning id, receipt_url
  )
  select
    coalesce(
      array_agg(restored.id order by restored.id),
      array[]::uuid[]
    ),
    coalesce(
      array_agg(restored.receipt_url order by restored.id),
      array[]::text[]
    )
    into
      v_restored_pending_receipt_ids,
      v_restored_receipt_urls
  from restored;

  delete from public.transactions
  where id = p_transaction_id
    and user_id = v_authenticated_user_id
  returning id into v_deleted_transaction_id;

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'Transaction changed while it was being deleted';
  end if;

  v_preserve_previous_storage :=
    nullif(btrim(v_previous_receipt_url), '') is not null
    and v_previous_receipt_url = any(v_restored_receipt_urls);
  v_delete_previous_storage :=
    nullif(btrim(v_previous_receipt_url), '') is not null
    and not v_preserve_previous_storage;

  return jsonb_build_object(
    'transaction_id', v_deleted_transaction_id,
    'operation', 'delete',
    'changed', true,
    'deleted', true,
    'previous_receipt_url', v_previous_receipt_url,
    'receipt_url', null::text,
    'restored_pending_receipt_ids',
      to_jsonb(v_restored_pending_receipt_ids),
    'receipt_restored_to_inbox',
      cardinality(v_restored_pending_receipt_ids) > 0,
    'updated_pending_receipt_ids', '[]'::jsonb,
    'pending_receipt_path_updated', false,
    'preserve_previous_receipt_storage', v_preserve_previous_storage,
    'delete_previous_receipt_storage', v_delete_previous_storage,
    'storage_cleanup_path',
      case
        when v_delete_previous_storage then v_previous_receipt_url
        else null
      end
  );
end;
$$;

revoke all on function public.delete_owned_transaction(
  uuid
) from public, anon, authenticated;

grant execute on function public.delete_owned_transaction(
  uuid
) to authenticated;
