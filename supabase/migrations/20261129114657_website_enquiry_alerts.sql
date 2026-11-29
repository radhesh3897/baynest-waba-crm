create table public.website_enquiry_alerts (
  enquiry_id uuid primary key references public.website_enquiries(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  created_at timestamptz not null
);

create index website_enquiry_alerts_recent_idx
  on public.website_enquiry_alerts (created_at desc, enquiry_id desc);
create index website_enquiry_alerts_contact_idx
  on public.website_enquiry_alerts (contact_id);

alter table public.website_enquiry_alerts enable row level security;
revoke all on public.website_enquiry_alerts from public, anon, authenticated;
grant select on public.website_enquiry_alerts to authenticated;
grant select, insert on public.website_enquiry_alerts to service_role;

create policy "Read alerts for visible CRM contacts"
  on public.website_enquiry_alerts for select to authenticated
  using (
    exists (
      select 1 from public.contacts
      where contacts.id = website_enquiry_alerts.contact_id
    )
  );

create schema if not exists private;

create function private.record_website_enquiry_alert()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  insert into public.website_enquiry_alerts (enquiry_id, contact_id, created_at)
  values (new.id, new.contact_id, new.created_at);
  return new;
end;
$$;

revoke all on function private.record_website_enquiry_alert() from public, anon, authenticated;

create trigger record_website_enquiry_alert
after insert on public.website_enquiries
for each row execute function private.record_website_enquiry_alert();

alter publication supabase_realtime add table public.website_enquiry_alerts;
