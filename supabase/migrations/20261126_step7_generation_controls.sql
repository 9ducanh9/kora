-- Kora Step 7: Entitlements and Atomic Usage Ledger (BYOK-only public launch)
-- Safe to run on Supabase Postgres. Tables have RLS enabled with no public/anon
-- policies; only server-side service_role calls access them via API routes.

begin;

create table if not exists public.kora_entitlements (
  account_id uuid primary key references auth.users(id) on delete cascade,
  plan_id text not null default 'free-byok',
  status text not null default 'active' check (status in ('active', 'paused', 'suspended')),
  monthly_quota_units integer not null default 200 check (monthly_quota_units >= 0),
  updated_at timestamptz not null default now()
);

alter table public.kora_entitlements enable row level security;

create table if not exists public.kora_usage_ledger (
  account_id uuid not null references auth.users(id) on delete cascade,
  idempotency_key text not null,
  correlation_id text not null,
  provider text not null,
  requested_model text not null,
  returned_model text,
  status text not null check (status in ('RESERVED', 'SETTLED', 'RELEASED', 'UNKNOWN')),
  units_reserved integer not null default 1 check (units_reserved >= 0),
  units_settled integer not null default 0 check (units_settled >= 0),
  usage_source text not null default 'unavailable' check (usage_source in ('provider-reported', 'unavailable')),
  prompt_tokens integer,
  completion_tokens integer,
  total_tokens integer,
  replay_payload jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, idempotency_key)
);

create index if not exists kora_usage_ledger_account_created_idx
  on public.kora_usage_ledger (account_id, created_at desc);

create index if not exists kora_usage_ledger_created_idx
  on public.kora_usage_ledger (created_at desc);

alter table public.kora_usage_ledger enable row level security;

-- Atomic reservation: checks idempotency, global daily hard-stop, and account monthly quota.
create or replace function public.kora_reserve_generation(
  p_account_id uuid,
  p_idempotency_key text,
  p_correlation_id text,
  p_provider text,
  p_requested_model text,
  p_units_to_reserve integer,
  p_monthly_quota_units integer,
  p_global_daily_ceiling integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.kora_usage_ledger%rowtype;
  v_created public.kora_usage_ledger%rowtype;
  v_global_used integer;
  v_account_used integer;
  v_day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  v_month_start timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
begin
  -- Serialize reservations across serverless instances for global ceiling & account quota.
  perform pg_advisory_xact_lock(hashtext('kora:global-daily-ceiling'));
  perform pg_advisory_xact_lock(hashtext('kora:account:' || p_account_id::text));

  select * into v_existing
  from public.kora_usage_ledger
  where account_id = p_account_id and idempotency_key = p_idempotency_key;

  if found then
    return jsonb_build_object(
      'kind', 'idempotent-replay',
      'entry', to_jsonb(v_existing)
    );
  end if;

  select coalesce(sum(
    case
      when status in ('RESERVED', 'UNKNOWN') then units_reserved
      when status = 'SETTLED' then units_settled
      else 0
    end
  ), 0) into v_global_used
  from public.kora_usage_ledger
  where created_at >= v_day_start;

  if v_global_used + p_units_to_reserve > p_global_daily_ceiling then
    return jsonb_build_object('kind', 'denied', 'reason', 'global_hard_stop');
  end if;

  select coalesce(sum(
    case
      when status in ('RESERVED', 'UNKNOWN') then units_reserved
      when status = 'SETTLED' then units_settled
      else 0
    end
  ), 0) into v_account_used
  from public.kora_usage_ledger
  where account_id = p_account_id and created_at >= v_month_start;

  if v_account_used + p_units_to_reserve > p_monthly_quota_units then
    return jsonb_build_object('kind', 'denied', 'reason', 'quota_exhausted');
  end if;

  insert into public.kora_usage_ledger (
    account_id, idempotency_key, correlation_id, provider, requested_model,
    status, units_reserved, units_settled, usage_source
  ) values (
    p_account_id, p_idempotency_key, p_correlation_id, p_provider, p_requested_model,
    'RESERVED', p_units_to_reserve, 0, 'unavailable'
  )
  returning * into v_created;

  return jsonb_build_object(
    'kind', 'reserved',
    'entry', to_jsonb(v_created)
  );
end;
$$;

create or replace function public.kora_settle_generation(
  p_account_id uuid,
  p_idempotency_key text,
  p_returned_model text,
  p_units_settled integer,
  p_usage_source text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_total_tokens integer,
  p_replay_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.kora_usage_ledger%rowtype;
begin
  update public.kora_usage_ledger
  set status = 'SETTLED',
      returned_model = p_returned_model,
      units_settled = p_units_settled,
      usage_source = p_usage_source,
      prompt_tokens = p_prompt_tokens,
      completion_tokens = p_completion_tokens,
      total_tokens = p_total_tokens,
      replay_payload = p_replay_payload,
      updated_at = now()
  where account_id = p_account_id
    and idempotency_key = p_idempotency_key
    and status = 'RESERVED'
  returning * into v_row;

  if not found then
    select * into v_row
    from public.kora_usage_ledger
    where account_id = p_account_id and idempotency_key = p_idempotency_key;
  end if;

  return case when v_row.account_id is null then null else to_jsonb(v_row) end;
end;
$$;

create or replace function public.kora_release_generation(
  p_account_id uuid,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.kora_usage_ledger%rowtype;
begin
  update public.kora_usage_ledger
  set status = 'RELEASED',
      units_settled = 0,
      updated_at = now()
  where account_id = p_account_id
    and idempotency_key = p_idempotency_key
    and status = 'RESERVED'
  returning * into v_row;

  if not found then
    select * into v_row
    from public.kora_usage_ledger
    where account_id = p_account_id and idempotency_key = p_idempotency_key;
  end if;

  return case when v_row.account_id is null then null else to_jsonb(v_row) end;
end;
$$;

create or replace function public.kora_mark_unknown_generation(
  p_account_id uuid,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.kora_usage_ledger%rowtype;
begin
  update public.kora_usage_ledger
  set status = 'UNKNOWN',
      updated_at = now()
  where account_id = p_account_id
    and idempotency_key = p_idempotency_key
    and status = 'RESERVED'
  returning * into v_row;

  if not found then
    select * into v_row
    from public.kora_usage_ledger
    where account_id = p_account_id and idempotency_key = p_idempotency_key;
  end if;

  return case when v_row.account_id is null then null else to_jsonb(v_row) end;
end;
$$;

revoke all privileges on public.kora_entitlements, public.kora_usage_ledger from public, anon, authenticated;
grant select on public.kora_entitlements, public.kora_usage_ledger to service_role;

revoke execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer),
  public.kora_settle_generation(uuid, text, text, integer, text, integer, integer, integer, jsonb),
  public.kora_release_generation(uuid, text),
  public.kora_mark_unknown_generation(uuid, text)
from public, anon, authenticated;

grant execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer),
  public.kora_settle_generation(uuid, text, text, integer, text, integer, integer, integer, jsonb),
  public.kora_release_generation(uuid, text),
  public.kora_mark_unknown_generation(uuid, text)
to service_role;

commit;
