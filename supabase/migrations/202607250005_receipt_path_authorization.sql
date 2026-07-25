-- Bind every client-controlled receipt reference to an owned record before a
-- service-role function may sign the corresponding private storage object.
--
-- Current direct uploads:
--   receipts/{transaction_id}-{object_version_uuid}.{extension}
-- Legacy direct uploads:
--   receipts/{transaction_id}.{extension}
-- Receipt inbox uploads:
--   receipts/pending/{user_id}/{pending_receipt_id}.{extension}

create or replace function public.is_direct_transaction_receipt_path(
  p_receipt_path text,
  p_transaction_id uuid
)
returns boolean
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select btrim(p_receipt_path) ~* (
    '^receipts/' ||
    p_transaction_id::text ||
    '(-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?' ||
    '[.][a-z0-9]{1,10}$'
  );
$$;

create or replace function public.is_canonical_pending_receipt_path(
  p_receipt_path text,
  p_user_id uuid,
  p_pending_receipt_id uuid
)
returns boolean
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select btrim(p_receipt_path) ~* (
    '^receipts/pending/' ||
    p_user_id::text ||
    '/' ||
    p_pending_receipt_id::text ||
    '[.][a-z0-9]{1,10}$'
  );
$$;

-- Keep the previously audited lifecycle bodies as private implementation
-- functions. Public wrappers below reject caller-selected object keys before
-- those implementations can mutate receipt state.
alter function public.set_owned_transaction_receipt(uuid, text)
  rename to set_owned_transaction_receipt_internal_202607250003;

revoke all on function
  public.set_owned_transaction_receipt_internal_202607250003(uuid, text)
from public, anon, authenticated, service_role;

create function public.set_owned_transaction_receipt(
  p_transaction_id uuid,
  p_new_receipt_url text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    raise exception using
      errcode = '42501',
      message = 'Changing a transaction receipt requires an authenticated user';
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

revoke all on function public.set_owned_transaction_receipt(
  uuid,
  text
) from public, anon, authenticated, service_role;

grant execute on function public.set_owned_transaction_receipt(
  uuid,
  text
) to authenticated;

alter function public.repair_owned_transaction_receipt_file(uuid, text)
  rename to repair_owned_transaction_receipt_file_internal_202607250003;

revoke all on function
  public.repair_owned_transaction_receipt_file_internal_202607250003(
    uuid,
    text
  )
from public, anon, authenticated, service_role;

create function public.repair_owned_transaction_receipt_file(
  p_transaction_id uuid,
  p_new_receipt_url text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    raise exception using
      errcode = '42501',
      message = 'Repairing a transaction receipt requires an authenticated user';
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

revoke all on function public.repair_owned_transaction_receipt_file(
  uuid,
  text
) from public, anon, authenticated, service_role;

grant execute on function public.repair_owned_transaction_receipt_file(
  uuid,
  text
) to authenticated;

-- Authenticated inserts remain supported, but any attached receipt must use
-- the new row's server-assigned transaction id. Service-role sync inserts
-- normally carry no receipt and continue to pass this trigger.
create or replace function public.validate_transaction_receipt_insert_path()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if
    nullif(btrim(new.receipt_url), '') is not null
    and not public.is_direct_transaction_receipt_path(
      new.receipt_url,
      new.id
    )
  then
    raise exception using
      errcode = '23514',
      message = 'Inserted receipt path must be bound to its transaction';
  end if;

  if new.receipt_url is not null and nullif(btrim(new.receipt_url), '') is null then
    raise exception using
      errcode = '23514',
      message = 'Inserted receipt path cannot be blank';
  end if;

  return new;
end;
$$;

drop trigger if exists transactions_validate_receipt_insert_path
  on public.transactions;

create trigger transactions_validate_receipt_insert_path
before insert on public.transactions
for each row
execute function public.validate_transaction_receipt_insert_path();

-- A pending receipt starts life under its own user/id key. Trusted lifecycle
-- functions may later advance a matched receipt to a transaction-bound repair
-- path, but authenticated clients cannot rewrite the path or linkage directly.
create or replace function public.validate_pending_receipt_insert_path()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if not public.is_canonical_pending_receipt_path(
    new.receipt_url,
    new.user_id,
    new.id
  ) then
    raise exception using
      errcode = '23514',
      message = 'Pending receipt path must be bound to its user and receipt id';
  end if;

  if
    new.status is distinct from 'pending'
    or new.matched_transaction_id is not null
    or new.matched_at is not null
    or new.match_score is not null
    or new.match_note is not null
  then
    raise exception using
      errcode = '23514',
      message = 'A new pending receipt cannot start with matched state';
  end if;

  return new;
end;
$$;

drop trigger if exists pending_receipts_validate_insert_path
  on public.pending_receipts;

create trigger pending_receipts_validate_insert_path
before insert on public.pending_receipts
for each row
execute function public.validate_pending_receipt_insert_path();

-- The final client-privilege lockdown is intentionally deferred to migration
-- 202607250010. Production applies that migration only after the compatible
-- Edge Functions and browser application have both been published.
