-- Keep receipt attachment and inbox state in one database transaction, and
-- make receipt-verification audit fields database-controlled.

create or replace function public.match_pending_receipt_to_transaction(
  p_user_id uuid,
  p_pending_receipt_id uuid,
  p_transaction_id uuid,
  p_match_score integer,
  p_match_note text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_receipt_url text;
  v_transaction_id uuid;
begin
  select pending.receipt_url
    into v_receipt_url
  from public.pending_receipts as pending
  where pending.id = p_pending_receipt_id
    and pending.user_id = p_user_id
    and pending.status = 'pending'
  for update;

  if not found or nullif(btrim(v_receipt_url), '') is null then
    return false;
  end if;

  select transaction_row.id
    into v_transaction_id
  from public.transactions as transaction_row
  where transaction_row.id = p_transaction_id
    and transaction_row.user_id = p_user_id
    and transaction_row.receipt_url is null
    and transaction_row.superseded_at is null
  for update;

  if not found then
    return false;
  end if;

  update public.transactions
  set
    receipt_url = v_receipt_url,
    receipt_verified = false,
    receipt_verified_at = null,
    receipt_verified_by = null
  where id = v_transaction_id
    and user_id = p_user_id;

  update public.pending_receipts
  set
    status = 'matched',
    matched_transaction_id = v_transaction_id,
    matched_at = now(),
    match_score = p_match_score,
    match_note = p_match_note
  where id = p_pending_receipt_id
    and user_id = p_user_id
    and status = 'pending';

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'Pending receipt changed while it was being matched';
  end if;

  return true;
end;
$$;

revoke all on function public.match_pending_receipt_to_transaction(
  uuid,
  uuid,
  uuid,
  integer,
  text
) from public, anon, authenticated;

grant execute on function public.match_pending_receipt_to_transaction(
  uuid,
  uuid,
  uuid,
  integer,
  text
) to service_role;

create or replace function public.attach_pending_receipt_to_transaction(
  p_pending_receipt_id uuid,
  p_transaction_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
begin
  v_authenticated_user_id := auth.uid();
  if v_authenticated_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'Receipt attachment requires an authenticated user';
  end if;

  return public.match_pending_receipt_to_transaction(
    v_authenticated_user_id,
    p_pending_receipt_id,
    p_transaction_id,
    null,
    'Manual receipt inbox attachment'
  );
end;
$$;

revoke all on function public.attach_pending_receipt_to_transaction(
  uuid,
  uuid
) from public, anon, authenticated;

grant execute on function public.attach_pending_receipt_to_transaction(
  uuid,
  uuid
) to authenticated;

-- Reset any inconsistent legacy audit state instead of fabricating a verifier
-- or timestamp during migration.
update public.transactions
set
  receipt_verified = false,
  receipt_verified_at = null,
  receipt_verified_by = null
where
  (
    receipt_verified
    and (
      nullif(btrim(receipt_url), '') is null
      or receipt_verified_at is null
      or receipt_verified_by is null
    )
  )
  or (
    not receipt_verified
    and (receipt_verified_at is not null or receipt_verified_by is not null)
  );

create or replace function public.reset_transaction_receipt_verification_on_change()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_authenticated_user_id uuid;
begin
  if tg_op = 'INSERT' then
    if new.receipt_verified then
      if nullif(btrim(new.receipt_url), '') is null then
        raise exception using
          errcode = '23514',
          message = 'A receipt must be attached before it can be verified';
      end if;

      v_authenticated_user_id := auth.uid();
      if v_authenticated_user_id is null then
        raise exception using
          errcode = '42501',
          message = 'Receipt verification requires an authenticated user';
      end if;

      new.receipt_verified_at := now();
      new.receipt_verified_by := v_authenticated_user_id;
    else
      new.receipt_verified_at := null;
      new.receipt_verified_by := null;
    end if;

    return new;
  end if;

  if new.receipt_url is distinct from old.receipt_url then
    new.receipt_verified := false;
    new.receipt_verified_at := null;
    new.receipt_verified_by := null;
  elsif new.receipt_verified is distinct from old.receipt_verified then
    if new.receipt_verified then
      if nullif(btrim(new.receipt_url), '') is null then
        raise exception using
          errcode = '23514',
          message = 'A receipt must be attached before it can be verified';
      end if;

      v_authenticated_user_id := auth.uid();
      if v_authenticated_user_id is null then
        raise exception using
          errcode = '42501',
          message = 'Receipt verification requires an authenticated user';
      end if;

      new.receipt_verified_at := now();
      new.receipt_verified_by := v_authenticated_user_id;
    else
      new.receipt_verified_at := null;
      new.receipt_verified_by := null;
    end if;
  elsif new.receipt_verified then
    -- Ignore direct attempts to rewrite an existing audit stamp.
    new.receipt_verified_at := old.receipt_verified_at;
    new.receipt_verified_by := old.receipt_verified_by;
  else
    new.receipt_verified_at := null;
    new.receipt_verified_by := null;
  end if;

  return new;
end;
$$;

drop trigger if exists transactions_reset_receipt_verification
  on public.transactions;

drop trigger if exists transactions_initialize_receipt_verification
  on public.transactions;

create trigger transactions_initialize_receipt_verification
before insert on public.transactions
for each row
execute function public.reset_transaction_receipt_verification_on_change();

create trigger transactions_reset_receipt_verification
before update of
  receipt_url,
  receipt_verified,
  receipt_verified_at,
  receipt_verified_by
on public.transactions
for each row
execute function public.reset_transaction_receipt_verification_on_change();

do $$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conname = 'transactions_receipt_verification_state_check'
      and conrelid = 'public.transactions'::regclass
  ) then
    alter table public.transactions
      add constraint transactions_receipt_verification_state_check
      check (
        (
          receipt_verified
          and nullif(btrim(receipt_url), '') is not null
          and receipt_verified_at is not null
          and receipt_verified_by is not null
        )
        or (
          not receipt_verified
          and receipt_verified_at is null
          and receipt_verified_by is null
        )
      )
      not valid;
  end if;
end;
$$;

alter table public.transactions
  validate constraint transactions_receipt_verification_state_check;
