-- ════════════════════════════════════════════════════════════════
--  Saugerteam – Update: manuelle Planung + Backup/Import
--  In Supabase → SQL Editor → New query einfügen → Run.
--  (Warnung "destructive operations" mit "Run this query" bestätigen.)
-- ════════════════════════════════════════════════════════════════

-- 1) Manuelle Planungs-Änderungen der Orga (pro Monat)
alter table public.months add column if not exists draft jsonb;

create or replace function public.admin_save_draft(p_pin text, p_month text, p_draft jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public._require_pin(p_pin);
  update public.months set draft = p_draft, updated_at = now() where month = p_month;
end $$;

-- 2) Backup einspielen: 'merge' = ergänzen/aktualisieren, 'replace' = alles ersetzen
create or replace function public.admin_import(p_pin text, p_data jsonb, p_mode text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare n_sessions int := 0;
begin
  perform public._require_pin(p_pin);
  if p_mode not in ('merge', 'replace') then raise exception 'Unbekannter Modus'; end if;

  if p_mode = 'replace' then
    delete from public.availability;
    delete from public.notes;
    delete from public.sessions;
    delete from public.months;
    delete from public.sectors;
    delete from public.members;
  end if;

  insert into public.members(name, sort, active)
  select x.name, coalesce(x.sort, 0), coalesce(x.active, true)
  from jsonb_to_recordset(coalesce(p_data->'members', '[]')) as x(name text, sort int, active boolean)
  where coalesce(x.name, '') <> ''
  on conflict (name) do update set sort = excluded.sort, active = excluded.active;

  insert into public.sectors(id, sort, interval_summer, interval_winter)
  select x.id, coalesce(x.sort, 0), coalesce(x.interval_summer, 40), coalesce(x.interval_winter, 15)
  from jsonb_to_recordset(coalesce(p_data->'sectors', '[]')) as x(id text, sort int, interval_summer int, interval_winter int)
  where coalesce(x.id, '') <> ''
  on conflict (id) do update set sort = excluded.sort, interval_summer = excluded.interval_summer, interval_winter = excluded.interval_winter;

  insert into public.months(month, days, target, plan, draft, updated_at)
  select x.month, coalesce(x.days, '{}'), coalesce(x.target, 2), x.plan, x.draft, now()
  from jsonb_to_recordset(coalesce(p_data->'months', '[]')) as x(month text, days date[], target int, plan jsonb, draft jsonb)
  where x.month ~ '^\d{4}-\d{2}$'
  on conflict (month) do update set days = excluded.days, target = excluded.target, plan = excluded.plan, draft = excluded.draft, updated_at = now();

  insert into public.availability(month, member, day)
  select x.month, x.member, x.day
  from jsonb_to_recordset(coalesce(p_data->'availability', '[]')) as x(month text, member text, day date)
  where exists (select 1 from public.months m where m.month = x.month)
    and exists (select 1 from public.members p where p.name = x.member)
  on conflict (member, day) do nothing;

  insert into public.notes(month, member, note)
  select x.month, x.member, coalesce(x.note, '')
  from jsonb_to_recordset(coalesce(p_data->'notes', '[]')) as x(month text, member text, note text)
  where exists (select 1 from public.months m where m.month = x.month)
    and exists (select 1 from public.members p where p.name = x.member)
  on conflict (month, member) do update set note = excluded.note;

  insert into public.sessions(day, person1, person2, sectors, note)
  select x.day, x.person1, nullif(x.person2, ''), coalesce(x.sectors, '{}'), coalesce(x.note, '')
  from jsonb_to_recordset(coalesce(p_data->'sessions', '[]')) as x(day date, person1 text, person2 text, sectors text[], note text)
  where x.day is not null and coalesce(x.person1, '') <> ''
    and not exists (select 1 from public.sessions s
                    where s.day = x.day and s.person1 = x.person1 and coalesce(s.person2, '') = coalesce(x.person2, ''));
  get diagnostics n_sessions = row_count;

  return jsonb_build_object('sessions', n_sessions);
end $$;

grant execute on function public.admin_save_draft(text, text, jsonb), public.admin_import(text, jsonb, text) to anon, authenticated;
