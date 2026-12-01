-- ════════════════════════════════════════════════════════════════
--  Saugerteam – Update: festgelegte Pläne sperren + Absagen/Einspringen
--  In Supabase → SQL Editor → New query einfügen → Run.
--  (Warnung "destructive operations" mit "Run this query" bestätigen.)
-- ════════════════════════════════════════════════════════════════

-- 1) Ist der Plan eines Monats festgelegt, kann niemand mehr Tage an-/abwählen
drop policy if exists "eintragen" on public.availability;
drop policy if exists "aendern"   on public.availability;
drop policy if exists "austragen" on public.availability;

create policy "eintragen" on public.availability for insert with check (
  exists (select 1 from public.months m where m.month = availability.month
          and availability.day = any(m.days) and m.plan is null)
);
create policy "aendern" on public.availability for update using (
  exists (select 1 from public.months m where m.month = availability.month and m.plan is null)
) with check (
  exists (select 1 from public.months m where m.month = availability.month
          and availability.day = any(m.days) and m.plan is null)
);
create policy "austragen" on public.availability for delete using (
  exists (select 1 from public.months m where m.month = availability.month and m.plan is null)
);

-- 2) Absagen / doch dabei / einspringen – ohne PIN, für alle im Team
create or replace function public.slot_update(p_month text, p_day date, p_member text, p_op text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_plan jsonb; v_new jsonb := '[]'::jsonb; s jsonb; v_found boolean := false;
  v_people jsonb; v_canc jsonb; v_c text;
begin
  if not exists (select 1 from public.members where name = p_member and active) then
    raise exception 'Unbekannte Person'; end if;
  if p_day < (now() at time zone 'Europe/Berlin')::date then
    raise exception 'Der Termin liegt in der Vergangenheit'; end if;
  select plan into v_plan from public.months where month = p_month for update;
  if v_plan is null then raise exception 'Plan ist nicht festgelegt'; end if;

  for s in select value from jsonb_array_elements(v_plan->'sessions') loop
    if s->>'day' = p_day::text then
      v_found := true;
      v_people := s->'people';
      v_canc := coalesce(s->'cancelled', '[]'::jsonb);
      if p_op = 'cancel' then
        if not v_people ? p_member then raise exception 'Du bist hier nicht eingeteilt'; end if;
        if not v_canc ? p_member then v_canc := v_canc || to_jsonb(p_member); end if;
      elsif p_op = 'undo' then
        v_canc := v_canc - p_member;
      elsif p_op = 'join' then
        if jsonb_array_length(v_canc) = 0 then raise exception 'Hier fehlt niemand mehr'; end if;
        if v_people ? p_member then raise exception 'Du bist schon eingeteilt'; end if;
        v_c := v_canc->>0;
        v_canc := v_canc - v_c;
        select jsonb_agg(case when x = v_c then p_member else x end order by ord)
          into v_people from jsonb_array_elements_text(v_people) with ordinality t(x, ord);
      else
        raise exception 'Unbekannte Aktion';
      end if;
      s := s || jsonb_build_object('people', v_people, 'cancelled', v_canc);
    end if;
    v_new := v_new || jsonb_build_array(s);
  end loop;

  if not v_found then raise exception 'Termin nicht gefunden'; end if;
  update public.months set plan = jsonb_set(v_plan, '{sessions}', v_new), updated_at = now() where month = p_month;
end $$;

grant execute on function public.slot_update(text, date, text, text) to anon, authenticated;
