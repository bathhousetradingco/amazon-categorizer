alter table if exists public.transactions
  add column if not exists receipt_verified boolean not null default false;

alter table if exists public.transactions
  add column if not exists receipt_verified_at timestamptz;

alter table if exists public.transactions
  add column if not exists receipt_verified_by uuid;

comment on column public.transactions.receipt_verified is
  'True only after an authenticated user reviews the attached receipt against the purchase.';

comment on column public.transactions.receipt_verified_at is
  'Timestamp of the most recent manual receipt verification; null when unverified.';

comment on column public.transactions.receipt_verified_by is
  'Authenticated user who most recently verified the receipt; null when unverified.';

create index if not exists transactions_user_receipt_verification_idx
  on public.transactions (user_id, receipt_verified)
  where superseded_at is null;

create or replace function public.reset_transaction_receipt_verification_on_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.receipt_url is distinct from old.receipt_url then
    new.receipt_verified := false;
    new.receipt_verified_at := null;
    new.receipt_verified_by := null;
  elsif new.receipt_verified is distinct from old.receipt_verified then
    if new.receipt_verified then
      new.receipt_verified_at := now();
      new.receipt_verified_by := auth.uid();
    else
      new.receipt_verified_at := null;
      new.receipt_verified_by := null;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists transactions_reset_receipt_verification
  on public.transactions;

create trigger transactions_reset_receipt_verification
before update of receipt_url, receipt_verified on public.transactions
for each row
execute function public.reset_transaction_receipt_verification_on_change();
