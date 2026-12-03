-- Run against an isolated database after both Kora migrations.
begin;

do $$
declare
  fn regprocedure;
  signatures regprocedure[] := array[
    'public.kora_reserve_generation(uuid,text,text,text,text,integer,integer,integer,integer,integer,integer,integer)'::regprocedure,
    'public.kora_settle_generation(uuid,text,text,integer,text,integer,integer,integer)'::regprocedure,
    'public.kora_release_generation(uuid,text)'::regprocedure,
    'public.kora_mark_unknown_generation(uuid,text)'::regprocedure
  ];
begin
  foreach fn in array signatures loop
    if has_function_privilege('anon', fn, 'EXECUTE') or has_function_privilege('authenticated', fn, 'EXECUTE')
       or not has_function_privilege('service_role', fn, 'EXECUTE') then
      raise exception 'Unexpected execute privileges on %', fn;
    end if;
  end loop;

  if to_regprocedure('public.kora_reserve_generation(uuid,text,text,text,text,integer,integer,integer)') is not null
     or to_regprocedure('public.kora_settle_generation(uuid,text,text,integer,text,integer,integer,integer,jsonb)') is not null
     or exists (select 1 from information_schema.columns where table_schema = 'public'
                and table_name = 'kora_usage_ledger' and column_name = 'replay_payload') then
    raise exception 'Legacy replay storage still present';
  end if;
end;
$$;

insert into auth.users(id) values ('5977c112-2cde-4600-98fd-64aea7844100');
set local role service_role;

do $$
declare
  account uuid := '5977c112-2cde-4600-98fd-64aea7844100';
  result jsonb;
begin
  result := public.kora_reserve_generation(account, 'first-test', 'correlation', 'deepseek', 'model', 1, 1, 1000, 100, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'Expected reservation'; end if;
  result := public.kora_release_generation(account, 'first-test');
  if result->>'status' is distinct from 'RELEASED' then raise exception 'Expected release'; end if;

  result := public.kora_reserve_generation(account, 'second-test', 'correlation', 'deepseek', 'model', 1, 1, 1000, 100, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'Released quota unavailable'; end if;
  result := public.kora_settle_generation(account, 'second-test', 'model', 1, 'provider-reported', 8, 2, 10);
  if result->>'status' is distinct from 'SETTLED' or result->>'total_tokens' is distinct from '10' then
    raise exception 'Usage metadata missing';
  end if;

  result := public.kora_reserve_generation(account, 'second-test', 'retry', 'deepseek', 'model', 1, 1, 1000, 100, 60, 1, 70);
  if result->>'kind' is distinct from 'idempotent-replay' or result->'entry'->>'units_settled' is distinct from '1' then
    raise exception 'Duplicate reservation';
  end if;
  result := public.kora_reserve_generation(account, 'third-test', 'correlation', 'deepseek', 'model', 1, 1, 1000, 100, 60, 1, 70);
  if result->>'reason' is distinct from 'quota_exhausted' then raise exception 'Monthly limit ignored'; end if;
  result := public.kora_reserve_generation(account, 'third-test', 'correlation', 'deepseek', 'model', 1, 2, 1000, 100, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'Expected a higher quota to admit the request'; end if;
  result := public.kora_mark_unknown_generation(account, 'third-test');
  if result->>'status' is distinct from 'UNKNOWN' then raise exception 'Expected unknown status'; end if;
end;
$$;

reset role;

insert into auth.users(id) values
  ('5977c112-2cde-4600-98fd-64aea7844101'),
  ('5977c112-2cde-4600-98fd-64aea7844102');

insert into public.kora_usage_ledger (
  account_id, idempotency_key, correlation_id, provider, requested_model, status, created_at
) values (
  '5977c112-2cde-4600-98fd-64aea7844102', 'abandoned', 'correlation', 'deepseek', 'model', 'RESERVED',
  clock_timestamp() - interval '71 seconds'
);

set local role service_role;

do $$
declare
  account uuid := '5977c112-2cde-4600-98fd-64aea7844101';
  abandoned_account uuid := '5977c112-2cde-4600-98fd-64aea7844102';
  result jsonb;
begin
  result := public.kora_reserve_generation(account, 'attempt-1', 'correlation', 'deepseek', 'model', 1, 1, 1000, 2, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'First admission failed'; end if;

  result := public.kora_reserve_generation(account, 'attempt-2', 'correlation', 'deepseek', 'model', 1, 1, 1000, 2, 60, 1, 70);
  if result->>'reason' is distinct from 'concurrency' or coalesce((result->>'retry_after_seconds')::integer, 0) < 1 then
    raise exception 'Concurrent call should be refused with retry seconds';
  end if;
  if exists (select 1 from public.kora_usage_ledger where account_id = account and idempotency_key = 'attempt-2') then
    raise exception 'Concurrency rejection reserved quota';
  end if;

  perform public.kora_release_generation(account, 'attempt-1');
  result := public.kora_reserve_generation(account, 'attempt-2', 'correlation', 'deepseek', 'model', 1, 1, 1000, 2, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'Released quota or slot was not reusable'; end if;
  perform public.kora_release_generation(account, 'attempt-2');

  result := public.kora_reserve_generation(account, 'attempt-3', 'correlation', 'deepseek', 'model', 1, 1, 1000, 2, 60, 1, 70);
  if result->>'reason' is distinct from 'rate' or coalesce((result->>'retry_after_seconds')::integer, 0) < 1 then
    raise exception 'Released attempts should count toward the rate limit';
  end if;
  if (select count(*) from public.kora_usage_ledger where account_id = account) <> 2 then
    raise exception 'Rate rejection changed the ledger';
  end if;

  result := public.kora_reserve_generation(abandoned_account, 'new-attempt', 'correlation', 'deepseek', 'model', 1, 1, 1000, 2, 60, 1, 70);
  if result->>'reason' is distinct from 'quota_exhausted' then raise exception 'Expired slot must still count against quota'; end if;

  result := public.kora_reserve_generation(abandoned_account, 'new-attempt', 'correlation', 'deepseek', 'model', 1, 2, 1000, 2, 60, 1, 70);
  if result->>'kind' is distinct from 'reserved' then raise exception 'Expired slot blocked new admission'; end if;
end;
$$;

rollback;
