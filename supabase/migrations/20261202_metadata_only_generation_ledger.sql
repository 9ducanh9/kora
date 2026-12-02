-- Upgrade installations that have already applied the original Step 7 migration.
begin;

drop function public.kora_settle_generation(uuid, text, text, integer, text, integer, integer, integer, jsonb);
alter table public.kora_usage_ledger drop column replay_payload;

create function public.kora_settle_generation(
  p_account_id uuid,
  p_idempotency_key text,
  p_returned_model text,
  p_units_settled integer,
  p_usage_source text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_total_tokens integer
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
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
      updated_at = now()
  where account_id = p_account_id and idempotency_key = p_idempotency_key
    and status = 'RESERVED'
  returning * into v_row;

  if not found then
    select * into v_row from public.kora_usage_ledger
    where account_id = p_account_id and idempotency_key = p_idempotency_key;
  end if;

  return case when v_row.account_id is null then null else to_jsonb(v_row) end;
end;
$$;

alter function public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer)
  set search_path = pg_catalog, pg_temp;
alter function public.kora_release_generation(uuid, text) set search_path = pg_catalog, pg_temp;
alter function public.kora_mark_unknown_generation(uuid, text) set search_path = pg_catalog, pg_temp;

revoke all privileges on public.kora_entitlements, public.kora_usage_ledger from public, anon, authenticated;
grant select on public.kora_entitlements, public.kora_usage_ledger to service_role;

revoke execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer),
  public.kora_settle_generation(uuid, text, text, integer, text, integer, integer, integer),
  public.kora_release_generation(uuid, text),
  public.kora_mark_unknown_generation(uuid, text)
from public, anon, authenticated;

grant execute on function
  public.kora_reserve_generation(uuid, text, text, text, text, integer, integer, integer),
  public.kora_settle_generation(uuid, text, text, integer, text, integer, integer, integer),
  public.kora_release_generation(uuid, text),
  public.kora_mark_unknown_generation(uuid, text)
to service_role;

commit;
