create table if not exists public.pending_receipts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  receipt_url text not null,
  receipt_file_name text,
  merchant_name text,
  purchase_date date,
  amount numeric,
  status text not null default 'pending',
  matched_transaction_id uuid references public.transactions(id) on delete set null,
  matched_at timestamptz,
  match_score integer,
  match_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pending_receipts_status_check
    check (status in ('pending', 'matched', 'dismissed'))
);

create index if not exists pending_receipts_user_status_created_idx
  on public.pending_receipts(user_id, status, created_at desc);

create index if not exists pending_receipts_user_purchase_date_idx
  on public.pending_receipts(user_id, purchase_date desc)
  where status = 'pending';

create index if not exists pending_receipts_matched_transaction_idx
  on public.pending_receipts(matched_transaction_id)
  where matched_transaction_id is not null;

create or replace function public.set_pending_receipts_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists pending_receipts_set_updated_at on public.pending_receipts;
create trigger pending_receipts_set_updated_at
before update on public.pending_receipts
for each row
execute function public.set_pending_receipts_updated_at();

alter table public.pending_receipts enable row level security;
alter table public.pending_receipts force row level security;

revoke all on table public.pending_receipts from anon;
grant select, insert, update, delete on table public.pending_receipts to authenticated;

drop policy if exists pending_receipts_select_own on public.pending_receipts;
create policy pending_receipts_select_own
  on public.pending_receipts
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists pending_receipts_insert_own on public.pending_receipts;
create policy pending_receipts_insert_own
  on public.pending_receipts
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists pending_receipts_update_own on public.pending_receipts;
create policy pending_receipts_update_own
  on public.pending_receipts
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists pending_receipts_delete_own on public.pending_receipts;
create policy pending_receipts_delete_own
  on public.pending_receipts
  for delete
  to authenticated
  using (auth.uid() = user_id);
