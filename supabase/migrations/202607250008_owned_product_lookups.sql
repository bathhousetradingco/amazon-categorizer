-- Keep staff-confirmed receipt product names private to the staff account that
-- confirmed them. The legacy product_lookup table is retained only for
-- service-controlled canonical seeds.

create table if not exists public.product_lookup_user_overrides (
  user_id uuid not null references auth.users(id) on delete cascade,
  merchant text not null,
  item_number text not null,
  normalized_item_number text generated always as (
    regexp_replace(item_number, '^0+', '')
  ) stored,
  product_name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, merchant, item_number),
  constraint product_lookup_user_overrides_merchant_not_blank
    check (length(btrim(merchant)) between 1 and 64),
  constraint product_lookup_user_overrides_item_number_not_blank
    check (length(btrim(item_number)) between 1 and 128),
  constraint product_lookup_user_overrides_normalized_item_not_blank
    check (length(btrim(normalized_item_number)) between 1 and 128),
  constraint product_lookup_user_overrides_product_name_not_blank
    check (length(btrim(product_name)) between 1 and 500)
);

create unique index if not exists product_lookup_user_overrides_normalized_key
  on public.product_lookup_user_overrides(
    user_id,
    merchant,
    normalized_item_number
  );

alter table public.product_lookup_user_overrides enable row level security;
alter table public.product_lookup_user_overrides force row level security;

revoke all on table public.product_lookup_user_overrides from anon;
revoke all on table public.product_lookup_user_overrides from authenticated;
grant select on table public.product_lookup_user_overrides to authenticated;
grant select, insert, update, delete
  on table public.product_lookup_user_overrides
  to service_role;

drop policy if exists product_lookup_user_overrides_select_own
  on public.product_lookup_user_overrides;
create policy product_lookup_user_overrides_select_own
  on public.product_lookup_user_overrides
  for select
  to authenticated
  using (auth.uid() = user_id);

-- The previous browser writes directly to product_lookup. Keep that request
-- shape working during the phased release, but route authenticated writes into
-- the caller's owned override instead of changing the shared canonical row.
-- Returning null from a BEFORE trigger makes the legacy write a successful
-- no-op on product_lookup after the private override has been saved.
create or replace function public.route_legacy_product_lookup_write()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id uuid;
  v_merchant text;
  v_item_number text;
  v_product_name text;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    return new;
  end if;

  v_merchant := lower(btrim(coalesce(new.merchant, '')));
  v_item_number := regexp_replace(
    btrim(coalesce(new.item_number, '')),
    '^0+',
    ''
  );
  v_product_name := regexp_replace(
    btrim(coalesce(new.product_name, '')),
    '[[:space:]]+',
    ' ',
    'g'
  );

  if length(v_merchant) not between 1 and 64 then
    raise exception 'Merchant must contain 1 to 64 characters'
      using errcode = '22023';
  end if;
  if length(v_item_number) not between 1 and 128 then
    raise exception 'Item number must contain 1 to 128 characters'
      using errcode = '22023';
  end if;
  if length(v_product_name) not between 1 and 500 then
    raise exception 'Product name must contain 1 to 500 characters'
      using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      v_user_id::text || ':' || v_merchant || ':' || v_item_number,
      0
    )
  );

  insert into public.product_lookup_user_overrides (
    user_id,
    merchant,
    item_number,
    product_name
  )
  values (
    v_user_id,
    v_merchant,
    v_item_number,
    v_product_name
  )
  on conflict (user_id, merchant, item_number) do update
  set
    product_name = excluded.product_name,
    updated_at = now();

  return null;
end;
$$;

revoke all on function public.route_legacy_product_lookup_write()
  from public, anon, authenticated;

drop trigger if exists route_legacy_product_lookup_write
  on public.product_lookup;
create trigger route_legacy_product_lookup_write
before insert or update on public.product_lookup
for each row
execute function public.route_legacy_product_lookup_write();

-- Preserve the pre-migration shared table exactly as it was for service-only
-- recovery. Rows without an audit record have no trustworthy owner, so they
-- must not remain globally readable merely because ownership is unknowable.
create table if not exists public.product_lookup_legacy_quarantine (
  merchant text not null,
  item_number text not null,
  product_name text not null,
  verified_by_user boolean not null,
  original_created_at timestamptz,
  quarantined_at timestamptz not null default now(),
  primary key (merchant, item_number)
);

alter table public.product_lookup_legacy_quarantine enable row level security;
alter table public.product_lookup_legacy_quarantine force row level security;
revoke all on table public.product_lookup_legacy_quarantine from anon;
revoke all on table public.product_lookup_legacy_quarantine from authenticated;
grant select on table public.product_lookup_legacy_quarantine to service_role;

insert into public.product_lookup_legacy_quarantine (
  merchant,
  item_number,
  product_name,
  verified_by_user,
  original_created_at
)
select
  merchant,
  item_number,
  product_name,
  verified_by_user,
  created_at
from public.product_lookup
on conflict (merchant, item_number) do nothing;

-- Audit rows contain the only reliable legacy ownership evidence. Restore the
-- latest name confirmed by each user into that user's private override space.
insert into public.product_lookup_user_overrides (
  user_id,
  merchant,
  item_number,
  product_name,
  created_at,
  updated_at
)
select distinct on (
  audit.user_id,
  lower(btrim(audit.merchant)),
  regexp_replace(btrim(audit.item_number), '^0+', '')
)
  audit.user_id,
  lower(btrim(audit.merchant)),
  regexp_replace(btrim(audit.item_number), '^0+', ''),
  btrim(audit.new_product_name),
  audit.created_at,
  audit.created_at
from public.product_lookup_audit as audit
where audit.user_id is not null
  and exists (
    select 1
    from auth.users as audit_user
    where audit_user.id = audit.user_id
  )
  and length(btrim(audit.merchant)) between 1 and 64
  and length(btrim(audit.item_number)) between 1 and 128
  and length(regexp_replace(btrim(audit.item_number), '^0+', ''))
    between 1 and 128
  and length(btrim(audit.new_product_name)) between 1 and 500
order by
  audit.user_id,
  lower(btrim(audit.merchant)),
  regexp_replace(btrim(audit.item_number), '^0+', ''),
  audit.created_at desc,
  audit.id desc
on conflict (user_id, merchant, item_number) do update
set
  product_name = excluded.product_name,
  updated_at = excluded.updated_at;

-- Replace the ambiguous shared rows with the canonical mappings that are
-- explicitly versioned in this repository. Future canonical changes must be
-- delivered by a service-side migration, never by an authenticated browser.
delete from public.product_lookup;

insert into public.product_lookup (
  merchant,
  item_number,
  product_name,
  verified_by_user
)
values
  (
    'sams_club',
    '744575',
    'Sharpie Permanent Marker, Fine Tip, Black, 24 Count',
    false
  ),
  (
    'sams_club',
    '980022771',
    'Scotch Heavy Duty Shipping Packaging Tape, 1.88" x 60.15 yd, 6-Pack',
    false
  ),
  (
    'sams_club',
    '990012260',
    'If You Care #4 Unbleached Coffee Filter, 400 ct.',
    false
  ),
  (
    'sams_club',
    '980066417',
    'Member''s Mark Premium Cane Sugar, 25 lbs.',
    false
  )
on conflict (merchant, item_number) do update
set
  product_name = excluded.product_name,
  verified_by_user = false;

-- Keep the legacy authenticated write policies temporarily. Production applies
-- database/functions before the replacement browser, so removing them here
-- would break the still-live frontend. The post-frontend lockdown migration
-- replays any transition-window audit rows, resets canonical values, and only
-- then removes these legacy writes.

create or replace function public.set_owned_product_lookup(
  p_merchant text,
  p_item_number text,
  p_product_name text,
  p_reason text default null
)
returns table (
  merchant text,
  item_number text,
  product_name text,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id uuid;
  v_merchant text;
  v_item_number text;
  v_product_name text;
  v_reason text;
  v_previous_product_name text;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Authentication required'
      using errcode = '42501';
  end if;

  v_merchant := lower(btrim(coalesce(p_merchant, '')));
  v_item_number := regexp_replace(
    btrim(coalesce(p_item_number, '')),
    '^0+',
    ''
  );
  v_product_name := regexp_replace(
    btrim(coalesce(p_product_name, '')),
    '[[:space:]]+',
    ' ',
    'g'
  );
  v_reason := nullif(
    regexp_replace(
      btrim(coalesce(p_reason, '')),
      '[[:space:]]+',
      ' ',
      'g'
    ),
    ''
  );

  if length(v_merchant) not between 1 and 64 then
    raise exception 'Merchant must contain 1 to 64 characters'
      using errcode = '22023';
  end if;
  if length(v_item_number) not between 1 and 128 then
    raise exception 'Item number must contain 1 to 128 characters'
      using errcode = '22023';
  end if;
  if length(v_product_name) not between 1 and 500 then
    raise exception 'Product name must contain 1 to 500 characters'
      using errcode = '22023';
  end if;
  if v_reason is not null and length(v_reason) > 1000 then
    raise exception 'Reason must not exceed 1000 characters'
      using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      v_user_id::text || ':' || v_merchant || ':' || v_item_number,
      0
    )
  );

  select owned.product_name
  into v_previous_product_name
  from public.product_lookup_user_overrides as owned
  where owned.user_id = v_user_id
    and owned.merchant = v_merchant
    and owned.item_number = v_item_number
  for update;

  if v_previous_product_name is null then
    select canonical.product_name
    into v_previous_product_name
    from public.product_lookup as canonical
    where canonical.normalized_item_number = v_item_number
      and canonical.merchant in (v_merchant, 'any')
    order by
      case when canonical.merchant = v_merchant then 0 else 1 end
    limit 1;
  end if;

  insert into public.product_lookup_user_overrides (
    user_id,
    merchant,
    item_number,
    product_name
  )
  values (
    v_user_id,
    v_merchant,
    v_item_number,
    v_product_name
  )
  on conflict (user_id, merchant, item_number) do update
  set
    product_name = excluded.product_name,
    updated_at = now();

  insert into public.product_lookup_audit (
    merchant,
    item_number,
    previous_product_name,
    new_product_name,
    reason,
    user_id
  )
  values (
    v_merchant,
    v_item_number,
    v_previous_product_name,
    v_product_name,
    v_reason,
    v_user_id
  );

  return query
  select
    owned.merchant,
    owned.item_number,
    owned.product_name,
    owned.updated_at
  from public.product_lookup_user_overrides as owned
  where owned.user_id = v_user_id
    and owned.merchant = v_merchant
    and owned.item_number = v_item_number;
end;
$$;

revoke all on function public.set_owned_product_lookup(
  text,
  text,
  text,
  text
) from public;
revoke all on function public.set_owned_product_lookup(
  text,
  text,
  text,
  text
) from anon;
revoke all on function public.set_owned_product_lookup(
  text,
  text,
  text,
  text
) from authenticated;
grant execute on function public.set_owned_product_lookup(
  text,
  text,
  text,
  text
) to authenticated;
