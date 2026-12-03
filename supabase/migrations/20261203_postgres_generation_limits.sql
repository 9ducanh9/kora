-- Use the ledger for both rate limiting and quota, without storing request contents.
begin;

drop function public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer);

create function public.kora_reserve_generation(
  p_account_id uuid,
  p_idempotency_key text,
  p_correlation_id text,
  p_provider text,
  p_requested_model text,
  p_units_to_reserve integer,
  p_monthly_quota_units integer,
  p_global_daily_ceiling integer,
  p_max_requests integer,
  p_window_seconds integer,
  p_max_concurrent integer,
  p_active_seconds integer
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_existing public.kora_usage_ledger%rowtype;
  v_created public.kora_usage_ledger%rowtype;
  v_global_used bigint;
  v_account_used bigint;
  v_now timestamptz;
  v_day_start timestamptz;
  v_month_start timestamptz;
  v_window interval;
  v_active interval;
  v_last_slot timestamptz;
begin
  if p_max_requests is null or p_max_requests < 1
    or p_window_seconds is null or p_window_seconds < 1
    or p_max_concurrent is null or p_max_concurrent < 1
    or p_active_seconds is null or p_active_seconds < 1
    or p_units_to_reserve is null or p_units_to_reserve < 1
    or p_monthly_quota_units is null or p_monthly_quota_units < 0
    or p_global_daily_ceiling is null or p_global_daily_ceiling < 1 then
    raise exception 'Invalid generation limits' using errcode = '22023';
  end if;

  -- All admissions share the global cap. Keep the lock inside this RPC and
  -- take the timestamp after acquiring it so waiting calls use current time.
  perform pg_advisory_xact_lock(hashtext('kora:global-daily-ceiling'));
  v_now := clock_timestamp();
  v_day_start := date_trunc('day', v_now, 'UTC');
  v_month_start := date_trunc('month', v_now, 'UTC');
  v_window := make_interval(secs => p_window_seconds);
  v_active := make_interval(secs => p_active_seconds);

  select * into v_existing
  from public.kora_usage_ledger
  where account_id = p_account_id and idempotency_key = p_idempotency_key;

  if found then
    return jsonb_build_object(
      'kind', 'idempotent-replay',
      'entry', to_jsonb(v_existing)
    );
  end if;

  -- A reservation owns a concurrency slot only while in flight. If the
  -- caller disappears, its slot expires but its uncertain quota still counts.
  select created_at into v_last_slot
  from public.kora_usage_ledger
  where account_id = p_account_id and status = 'RESERVED'
    and created_at > v_now - v_active
  order by created_at desc
  offset (p_max_concurrent - 1) limit 1;

  if found then
    return jsonb_build_object(
      'kind', 'denied', 'reason', 'concurrency',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from v_last_slot + v_active - v_now)))
    );
  end if;

  -- Every admitted attempt counts within the rolling window, including when
  -- its monthly quota was subsequently returned after a provider rejection.
  select created_at into v_last_slot
  from public.kora_usage_ledger
  where account_id = p_account_id and created_at > v_now - v_window
  order by created_at desc
  offset (p_max_requests - 1) limit 1;

  if found then
    return jsonb_build_object(
      'kind', 'denied', 'reason', 'rate',
      'retry_after_seconds', greatest(1, ceil(extract(epoch from v_last_slot + v_window - v_now)))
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
    status, units_reserved, units_settled, usage_source, created_at, updated_at
  ) values (
    p_account_id, p_idempotency_key, p_correlation_id, p_provider, p_requested_model,
    'RESERVED', p_units_to_reserve, 0, 'unavailable', v_now, v_now
  )
  returning * into v_created;

  return jsonb_build_object(
    'kind', 'reserved',
    'entry', to_jsonb(v_created)
  );
end;
$$;

revoke execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer, integer, integer, integer, integer)
from public, anon, authenticated;

grant execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer, integer, integer, integer, integer)
to service_role;

notify pgrst, 'reload schema';

commit;
