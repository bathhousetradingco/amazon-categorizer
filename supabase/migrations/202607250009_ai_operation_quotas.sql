-- Bound authenticated AI/OCR usage before an Edge Function spends shared
-- model capacity. The service-only RPC enforces both a short burst window and
-- a UTC-day budget atomically for each user and operation.

create table if not exists public.ai_operation_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  operation text not null,
  usage_date date not null,
  burst_window_started_at timestamptz not null,
  burst_count integer not null default 0,
  daily_count integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, operation, usage_date),
  constraint ai_operation_usage_operation_check
    check (
      char_length(operation) between 1 and 64
      and operation ~ '^[a-z0-9_-]+$'
    ),
  constraint ai_operation_usage_counts_check
    check (burst_count >= 0 and daily_count >= 0)
);

alter table public.ai_operation_usage enable row level security;
alter table public.ai_operation_usage force row level security;

revoke all on table public.ai_operation_usage
from public, anon, authenticated;

create index if not exists ai_operation_usage_updated_at_idx
  on public.ai_operation_usage(updated_at desc);

create or replace function public.consume_ai_operation_quota(
  p_user_id uuid,
  p_operation text,
  p_burst_limit integer,
  p_daily_limit integer,
  p_window_seconds integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_usage_date date := (clock_timestamp() at time zone 'UTC')::date;
  v_window_started_at timestamptz;
  v_burst_count integer;
  v_daily_count integer;
  v_retry_after_seconds integer;
begin
  if p_user_id is null then
    raise exception using
      errcode = '22023',
      message = 'AI quota requires a user id';
  end if;

  p_operation := lower(btrim(p_operation));
  if
    p_operation is null
    or char_length(p_operation) not between 1 and 64
    or p_operation !~ '^[a-z0-9_-]+$'
  then
    raise exception using
      errcode = '22023',
      message = 'AI quota operation is invalid';
  end if;

  if
    p_burst_limit not between 1 and 10000
    or p_daily_limit not between 1 and 100000
    or p_window_seconds not between 1 and 86400
  then
    raise exception using
      errcode = '22023',
      message = 'AI quota limits are invalid';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || ':' || p_operation, 0)
  );

  insert into public.ai_operation_usage (
    user_id,
    operation,
    usage_date,
    burst_window_started_at,
    burst_count,
    daily_count,
    updated_at
  )
  values (
    p_user_id,
    p_operation,
    v_usage_date,
    v_now,
    0,
    0,
    v_now
  )
  on conflict (user_id, operation, usage_date) do nothing;

  select
    usage.burst_window_started_at,
    usage.burst_count,
    usage.daily_count
  into
    v_window_started_at,
    v_burst_count,
    v_daily_count
  from public.ai_operation_usage as usage
  where usage.user_id = p_user_id
    and usage.operation = p_operation
    and usage.usage_date = v_usage_date
  for update;

  if not found then
    raise exception using
      errcode = 'P0001',
      message = 'Unable to initialize AI usage quota';
  end if;

  if v_window_started_at + make_interval(secs => p_window_seconds) <= v_now
  then
    v_window_started_at := v_now;
    v_burst_count := 0;
  end if;

  if v_daily_count >= p_daily_limit then
    v_retry_after_seconds := greatest(
      1,
      ceil(
        extract(
          epoch from (
            ((v_usage_date + 1)::timestamp at time zone 'UTC') - v_now
          )
        )
      )::integer
    );

    return jsonb_build_object(
      'allowed', false,
      'reason', 'daily_limit',
      'retry_after_seconds', v_retry_after_seconds,
      'burst_remaining', greatest(p_burst_limit - v_burst_count, 0),
      'daily_remaining', 0
    );
  end if;

  if v_burst_count >= p_burst_limit then
    v_retry_after_seconds := greatest(
      1,
      ceil(
        extract(
          epoch from (
            v_window_started_at
            + make_interval(secs => p_window_seconds)
            - v_now
          )
        )
      )::integer
    );

    return jsonb_build_object(
      'allowed', false,
      'reason', 'burst_limit',
      'retry_after_seconds', v_retry_after_seconds,
      'burst_remaining', 0,
      'daily_remaining', greatest(p_daily_limit - v_daily_count, 0)
    );
  end if;

  v_burst_count := v_burst_count + 1;
  v_daily_count := v_daily_count + 1;

  update public.ai_operation_usage
  set
    burst_window_started_at = v_window_started_at,
    burst_count = v_burst_count,
    daily_count = v_daily_count,
    updated_at = v_now
  where user_id = p_user_id
    and operation = p_operation
    and usage_date = v_usage_date;

  return jsonb_build_object(
    'allowed', true,
    'reason', null,
    'retry_after_seconds', 0,
    'burst_remaining', greatest(p_burst_limit - v_burst_count, 0),
    'daily_remaining', greatest(p_daily_limit - v_daily_count, 0)
  );
end;
$$;

revoke all on function public.consume_ai_operation_quota(
  uuid,
  text,
  integer,
  integer,
  integer
) from public, anon, authenticated, service_role;

grant execute on function public.consume_ai_operation_quota(
  uuid,
  text,
  integer,
  integer,
  integer
) to service_role;

comment on table public.ai_operation_usage is
  'Service-only per-user counters for bounded AI and receipt-analysis usage.';
