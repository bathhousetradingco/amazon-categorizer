-- Apply only after the compatible browser release is live. The production
-- workflow intentionally defers this migration until after Pages deployment.

-- Receipt and transaction lifecycle lockdown. Authenticated clients can create
-- manual bookkeeping rows and edit categorization fields, while source facts,
-- receipt pointers, verification, and deletion remain trusted-server concerns.
revoke insert, update, delete on table public.transactions from authenticated;

grant insert (
  user_id,
  date,
  name,
  merchant_name,
  amount,
  category,
  splits,
  review_status,
  deduction_status,
  review_note
) on table public.transactions to authenticated;

grant update (
  category,
  splits,
  review_status,
  deduction_status,
  review_note
) on table public.transactions to authenticated;

revoke update on table public.pending_receipts from authenticated;

grant update (
  receipt_file_name,
  merchant_name,
  purchase_date,
  amount
) on table public.pending_receipts to authenticated;

drop policy if exists pending_receipts_delete_own on public.pending_receipts;

create policy pending_receipts_delete_own
  on public.pending_receipts
  for delete
  to authenticated
  using (auth.uid() = user_id and status = 'pending');

-- Product lookup lockdown. Apply only after the browser release that writes
-- verified product names
-- through set_owned_product_lookup is live. Migration 008 intentionally leaves
-- the legacy product_lookup and product_lookup_audit writes available so the
-- previous browser remains compatible during the database/functions-first
-- release phase.

-- Preserve the shared-table state at final lockdown. This second quarantine
-- captures any legacy-browser writes made after migration 008, including a
-- value whose audit insert may have failed in the old two-request flow.
create table if not exists public.product_lookup_lockdown_quarantine (
  merchant text not null,
  item_number text not null,
  product_name text not null,
  verified_by_user boolean not null,
  original_created_at timestamptz,
  quarantined_at timestamptz not null default now(),
  primary key (merchant, item_number)
);

alter table public.product_lookup_lockdown_quarantine
  enable row level security;
alter table public.product_lookup_lockdown_quarantine
  force row level security;
revoke all on table public.product_lookup_lockdown_quarantine from anon;
revoke all on table public.product_lookup_lockdown_quarantine
  from authenticated;
grant select on table public.product_lookup_lockdown_quarantine
  to service_role;

insert into public.product_lookup_lockdown_quarantine (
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

-- Replay latest per-user audit evidence so an old browser save made during the
-- transition becomes an owned override before shared writes are disabled.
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
    from auth.users as existing_user
    where existing_user.id = audit.user_id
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

-- Nothing left in the shared table is treated as user-authored. Re-establish
-- only the four canonical mappings versioned in this repository.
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

-- Canonical mappings remain readable, while every authenticated mutation path
-- is removed. Future canonical edits must be service-side migrations.
alter table public.product_lookup enable row level security;
alter table public.product_lookup force row level security;

drop policy if exists "Users can read verified product lookup"
  on public.product_lookup;
drop policy if exists "Users can upsert verified product lookup"
  on public.product_lookup;
drop policy if exists "Users can update verified product lookup"
  on public.product_lookup;
drop policy if exists product_lookup_select_authenticated
  on public.product_lookup;
drop policy if exists product_lookup_insert_verified
  on public.product_lookup;
drop policy if exists product_lookup_update_verified
  on public.product_lookup;
drop policy if exists product_lookup_select_canonical
  on public.product_lookup;

revoke all on table public.product_lookup from anon;
revoke all on table public.product_lookup from authenticated;
grant select on table public.product_lookup to authenticated;
grant select, insert, update, delete on table public.product_lookup
  to service_role;

create policy product_lookup_select_canonical
  on public.product_lookup
  for select
  to authenticated
  using (auth.uid() is not null);

-- The new RPC writes the audit atomically. Keep own-user audit reads, but
-- remove the old browser's ability to insert a free-standing audit event.
alter table public.product_lookup_audit enable row level security;
alter table public.product_lookup_audit force row level security;

drop policy if exists "Users can insert their product lookup audit"
  on public.product_lookup_audit;
drop policy if exists product_lookup_audit_insert_own
  on public.product_lookup_audit;

revoke all on table public.product_lookup_audit from anon;
revoke all on table public.product_lookup_audit from authenticated;
grant select on table public.product_lookup_audit to authenticated;
grant select, insert on table public.product_lookup_audit to service_role;
