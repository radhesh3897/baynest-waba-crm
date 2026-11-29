create table public.website_push_recipients (
  user_id uuid primary key references auth.users(id) on delete cascade,
  vapid_public_key text
);
alter table public.website_push_recipients enable row level security;
revoke all on public.website_push_recipients from public, anon, authenticated;
grant select on public.website_push_recipients to authenticated, service_role;
create policy "Read your website push settings"
  on public.website_push_recipients for select to authenticated
  using (user_id = (select auth.uid()));

insert into public.website_push_recipients (user_id)
select id from auth.users
where lower(email) = 'manish@baynestrealty.com' and email_confirmed_at is not null;

alter table public.push_subscriptions add column website_leads boolean not null default false;
drop policy push_subscriptions_all_authenticated on public.push_subscriptions;
create policy "Manage your own push devices"
  on public.push_subscriptions for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid()) and (
      not website_leads or exists (
        select 1 from public.website_push_recipients recipient
        where recipient.user_id = push_subscriptions.user_id
      )
    )
  );

create table public.website_push_deliveries (
  enquiry_id uuid not null references public.website_enquiry_alerts(enquiry_id) on delete cascade,
  subscription_id uuid not null references public.push_subscriptions(id) on delete cascade,
  attempts smallint not null default 0,
  available_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in ('sent', 'invalid_device', 'failed')),
  primary key (enquiry_id, subscription_id)
);
create index website_push_pending_idx
  on public.website_push_deliveries (available_at) where finished_at is null;
create index website_push_subscription_idx
  on public.website_push_deliveries (subscription_id);
alter table public.website_push_deliveries enable row level security;
revoke all on public.website_push_deliveries from public, anon, authenticated;
grant select, insert, update on public.website_push_deliveries to service_role;

create function private.enqueue_website_push()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.website_push_deliveries (enquiry_id, subscription_id)
  select new.enquiry_id, s.id from public.push_subscriptions s
  join public.website_push_recipients r on r.user_id = s.user_id
  where s.website_leads and r.vapid_public_key is not null;
  return new;
end;
$$;
revoke all on function private.enqueue_website_push() from public, anon, authenticated;
create trigger enqueue_website_push
after insert on public.website_enquiry_alerts
for each row execute function private.enqueue_website_push();

-- Claims have a short lease. Each browser is tracked separately so one failing
-- device does not cause a resend to devices that already accepted the alert.
create function public.claim_website_push()
returns table (enquiry_id uuid, subscription_id uuid, attempts smallint, endpoint text, p256dh text, auth text)
language sql security invoker set search_path = '' as $$
  with abandoned as (
    update public.website_push_deliveries
    set finished_at = now(), outcome = 'failed'
    where finished_at is null and attempts >= 5 and available_at <= now()
  ), ready as (
    select delivery.enquiry_id, delivery.subscription_id
    from public.website_push_deliveries delivery
    join public.push_subscriptions s on s.id = delivery.subscription_id and s.website_leads
    join public.website_push_recipients r on r.user_id = s.user_id
    where delivery.finished_at is null and delivery.available_at <= now() and delivery.attempts < 5
    order by delivery.available_at limit 20 for update of delivery skip locked
  ), claimed as (
    update public.website_push_deliveries delivery
    set attempts = delivery.attempts + 1, available_at = now() + interval '2 minutes'
    from ready
    where (delivery.enquiry_id, delivery.subscription_id) = (ready.enquiry_id, ready.subscription_id)
    returning delivery.enquiry_id, delivery.subscription_id, delivery.attempts
  )
  select c.enquiry_id, c.subscription_id, c.attempts, s.endpoint, s.p256dh, s.auth
  from claimed c
  join public.push_subscriptions s on s.id = c.subscription_id and s.website_leads
  join public.website_push_recipients r on r.user_id = s.user_id;
$$;
revoke all on function public.claim_website_push() from public, anon, authenticated;
grant execute on function public.claim_website_push() to service_role;

-- Only the service-role worker may read these two named Vault secrets.
create function private.website_push_worker_config()
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_object_agg(name, decrypted_secret)
  from vault.decrypted_secrets
  where (select auth.role()) = 'service_role'
    and name in ('baynest_website_push_vapid', 'baynest_website_push_cron');
$$;
revoke all on function private.website_push_worker_config() from public, anon, authenticated;
grant usage on schema private to service_role;
grant execute on function private.website_push_worker_config() to service_role;

create function public.website_push_worker_config()
returns jsonb language sql security invoker set search_path = '' as $$
  select private.website_push_worker_config();
$$;
revoke all on function public.website_push_worker_config() from public, anon, authenticated;
grant execute on function public.website_push_worker_config() to service_role;

select vault.create_secret(
  gen_random_uuid()::text || gen_random_uuid()::text,
  'baynest_website_push_cron', 'Authenticates the website lead phone notification worker'
) where not exists (select 1 from vault.secrets where name = 'baynest_website_push_cron');

select cron.schedule('baynest-website-lead-push', '* * * * *', $job$
  select net.http_post(
    url := 'https://oeygcusojsznwuodbckz.supabase.co/functions/v1/website-lead-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-website-push-key', (
        select decrypted_secret from vault.decrypted_secrets where name = 'baynest_website_push_cron'
      )
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  )
  where exists (
    select 1 from public.website_push_deliveries
    where finished_at is null and available_at <= now()
  );
$job$);
