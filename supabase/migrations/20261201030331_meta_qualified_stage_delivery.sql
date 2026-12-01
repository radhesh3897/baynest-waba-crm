create table public.meta_qualified_stage_deliveries (
  lead_id text primary key check (lead_id ~ '^[0-9]{8,}$'),
  contact_id uuid not null unique,
  stage text not null,
  occurred_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'already_sent')),
  available_at timestamptz not null default now(),
  attempts smallint not null default 0,
  completed_at timestamptz,
  trace_id text,
  error_code text
);
create index meta_qualified_stage_due_idx on public.meta_qualified_stage_deliveries (available_at)
  where status = 'pending';
alter table public.meta_qualified_stage_deliveries enable row level security;
revoke all on public.meta_qualified_stage_deliveries from public, anon, authenticated;
grant select, update on public.meta_qualified_stage_deliveries to service_role;

create or replace function private.meta_qualified_worker_key()
returns text language sql security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets
  where name = 'baynest_meta_qualified_worker' and (select auth.role()) = 'service_role';
$$;
revoke all on function private.meta_qualified_worker_key() from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.meta_qualified_worker_key() to service_role;
create or replace function public.meta_qualified_worker_key()
returns text language sql security invoker set search_path = '' as $$
  select private.meta_qualified_worker_key();
$$;
revoke all on function public.meta_qualified_worker_key() from public, anon, authenticated;
grant execute on function public.meta_qualified_worker_key() to service_role;

select vault.create_secret(
  gen_random_uuid()::text || gen_random_uuid()::text,
  'baynest_meta_qualified_worker',
  'Authenticates the Baynest Qualified stage delivery worker'
) where not exists (select 1 from vault.secrets where name = 'baynest_meta_qualified_worker');

create function private.wake_meta_qualified_worker()
returns bigint language sql security invoker set search_path = '' as $$
  select net.http_post(
    url := 'https://oeygcusojsznwuodbckz.supabase.co/functions/v1/meta-qualified-stage',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-qualification-worker-key',
      (select decrypted_secret from vault.decrypted_secrets where name = 'baynest_meta_qualified_worker')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
$$;
revoke all on function private.wake_meta_qualified_worker() from public, anon, authenticated;

-- Only the original verified Instant Form ID can enter this dataset. The CRM
-- stage logger runs this trigger in its existing privileged transaction.
create function private.enqueue_meta_qualified_stage()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  v_lead_id text;
begin
  if new.to_stage is not distinct from new.from_stage or new.to_stage in ('Lost', 'Not qualified', 'Not interested') then
    return new;
  end if;
  if new.to_stage not in ('Qualified', 'Options sent', 'Schedule visit', 'Visit scheduled', 'Visited', 'Negotiation', 'Deal closed')
    and not exists (
      select 1 from public.app_settings config,
        lateral jsonb_array_elements_text(config.pipeline_sections->'D') with ordinality current_stage(stage, position),
        lateral jsonb_array_elements_text(config.pipeline_sections->'D') with ordinality negotiation(stage, position)
      where config.id = 1 and current_stage.stage = new.to_stage
        and negotiation.stage = 'Negotiation' and current_stage.position > negotiation.position
    ) then
    return new;
  end if;
  select l.leadgen_id into v_lead_id
  from public.contacts c
  join public.meta_leadgen_events l on l.contact_id = c.id and l.leadgen_id = c.attributes->>'meta_lead_id'
  where c.id = new.contact_id and l.status = 'ingested' and l.leadgen_id ~ '^[0-9]{8,}$';
  if v_lead_id is null or exists (
    select 1 from public.contacts c
    where (c.id = new.contact_id or c.attributes->>'meta_lead_id' = v_lead_id)
      and (
        c.capi_status = 'sent (Qualified)'
        or (c.attributes#>>'{meta_qualified_feedback,status}' = 'accepted'
          and c.attributes#>>'{meta_qualified_feedback,event_name}' = 'Qualified'
          and c.attributes#>>'{meta_qualified_feedback,dataset_id}' = '1100154094855138')
      )
  ) then
    return new;
  end if;

  insert into public.meta_qualified_stage_deliveries (lead_id, contact_id, stage, occurred_at)
  values (v_lead_id, new.contact_id, new.to_stage, new.changed_at)
  on conflict do nothing;
  if found then
    begin
      perform private.wake_meta_qualified_worker();
    exception when others then
      raise warning 'Could not wake the Baynest Meta stage worker. The scheduled retry will pick it up.';
    end;
  end if;
  return new;
end;
$$;
revoke all on function private.enqueue_meta_qualified_stage() from public, anon, authenticated;
create trigger enqueue_meta_qualified_stage
after insert on public.contact_stage_events
for each row execute function private.enqueue_meta_qualified_stage();

create function public.claim_meta_qualified_stage()
returns table (lead_id text, contact_id uuid, occurred_at timestamptz, attempts smallint, contact_name text, first_name text, last_name text, already_sent boolean, still_linked boolean)
language sql security invoker set search_path = '' as $$
  with expired as (
    update public.meta_qualified_stage_deliveries delivery
    set status = 'failed', completed_at = now(), error_code = 'retry_window_ended'
    where delivery.status = 'pending' and delivery.available_at <= now()
      and (delivery.attempts >= 8 or delivery.occurred_at <= now() - interval '7 days')
  ), ready as (
    select delivery.lead_id from public.meta_qualified_stage_deliveries delivery
    where delivery.status = 'pending' and delivery.available_at <= now()
      and delivery.attempts < 8 and delivery.occurred_at > now() - interval '7 days'
    order by delivery.available_at limit 10 for update skip locked
  ), claimed as (
    update public.meta_qualified_stage_deliveries delivery
    set attempts = delivery.attempts + 1, available_at = now() + interval '2 minutes'
    from ready where delivery.lead_id = ready.lead_id
    returning delivery.lead_id, delivery.contact_id, delivery.occurred_at, delivery.attempts
  )
  select a.lead_id, a.contact_id, a.occurred_at, a.attempts,
    c.profile_name, c.first_name, c.last_name,
    coalesce(c.capi_status = 'sent (Qualified)', false)
      or coalesce(c.attributes#>>'{meta_qualified_feedback,status}' = 'accepted'
        and c.attributes#>>'{meta_qualified_feedback,event_name}' = 'Qualified'
        and c.attributes#>>'{meta_qualified_feedback,dataset_id}' = '1100154094855138', false),
    exists (
      select 1 from public.meta_leadgen_events l
      where l.leadgen_id = a.lead_id and l.contact_id = a.contact_id and l.status = 'ingested'
    )
  from claimed a left join public.contacts c on c.id = a.contact_id;
$$;
revoke all on function public.claim_meta_qualified_stage() from public, anon, authenticated;
grant execute on function public.claim_meta_qualified_stage() to service_role;

create function public.finish_meta_qualified_stage(
  p_lead_id text, p_attempt integer, p_outcome text, p_trace_id text, p_error_code text
)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  v_delivery public.meta_qualified_stage_deliveries;
  v_sent_at timestamptz := now();
begin
  if p_outcome not in ('sent', 'already_sent', 'retry', 'failed') then
    raise exception 'Invalid Meta delivery outcome';
  end if;
  update public.meta_qualified_stage_deliveries delivery
  set status = case when p_outcome = 'retry' and delivery.attempts < 8 then 'pending'
    when p_outcome = 'retry' then 'failed' else p_outcome end,
    available_at = now() + interval '1 minute' * least(60, cast(power(2, delivery.attempts - 1) as integer)),
    completed_at = case when p_outcome = 'retry' and delivery.attempts < 8 then null else v_sent_at end,
    trace_id = p_trace_id,
    error_code = p_error_code
  where delivery.lead_id = p_lead_id and delivery.status = 'pending' and delivery.attempts = p_attempt
  returning * into v_delivery;
  if not found then return false; end if;
  if p_outcome = 'sent' then
    update public.contacts
    set capi_status = 'sent (Qualified)',
      attributes = coalesce(attributes, '{}'::jsonb) || jsonb_build_object(
        'meta_qualified_feedback', jsonb_build_object(
          'status', 'accepted', 'dataset_id', '1100154094855138', 'event_name', 'Qualified',
          'event_id', 'baynest-qualified-' || p_lead_id, 'event_time', floor(extract(epoch from v_delivery.occurred_at)),
          'event_time_precision', 'second', 'stage_at_send', v_delivery.stage, 'sent_at', v_sent_at,
          'fbtrace_id', p_trace_id
        )
      )
    where id = v_delivery.contact_id and capi_status is distinct from 'sent (Qualified)';
  end if;
  return true;
end;
$$;
revoke all on function public.finish_meta_qualified_stage(text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.finish_meta_qualified_stage(text, integer, text, text, text) to service_role;

select cron.schedule('baynest-meta-qualified-stage', '* * * * *', $job$
  select private.wake_meta_qualified_worker()
  where exists (
    select 1 from public.meta_qualified_stage_deliveries
    where status = 'pending' and available_at <= now()
  );
$job$);
