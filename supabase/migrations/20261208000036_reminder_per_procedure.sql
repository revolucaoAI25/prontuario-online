-- Return reminders: on or off per procedure, and the FastClinic history
-- counts.
--
-- 1. procedures.reminder_enabled: the clinic chooses which procedures get a
--    return reminder (Ajustes → Procedimentos e retornos). Turning one off
--    cancels its pending reminders (except the ones added by hand); turning
--    it back on recomputes them from the visits.
-- 2. Visits imported from FastClinic now count for the countdown too, so a
--    patient who did Botox before the system started gets the reminder 4
--    months after that visit. Only while it is still timely: an imported
--    visit whose return is already past the tolerance (Ajustes → Lembretes,
--    30 days by default) creates nothing, so years of history never turn
--    into a wave of messages.

alter table procedures add column reminder_enabled boolean not null default true;

alter table reminders drop constraint reminders_closed_reason_check;
alter table reminders add constraint reminders_closed_reason_check
    check (closed_reason in ('manual', 'origem_desfeita', 'vencido', 'desativado'));

create or replace function recompute_reminder(p_patient_id uuid, p_procedure_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_last_id uuid;
    v_last_at timestamptz;
    v_imported boolean;
    v_due date;
    v_pending reminders;
begin
    select * into v_pending from reminders
    where patient_id = p_patient_id and procedure_id = p_procedure_id and status = 'pendente'
    for update;

    -- Reminders switched off for this procedure.
    if not coalesce((select reminder_enabled from procedures where id = p_procedure_id), false) then
        if v_pending.id is not null and not v_pending.created_manually then
            update reminders set status = 'cancelado', closed_reason = 'desativado', locked_until = null
            where id = v_pending.id;
        end if;
        return;
    end if;

    select a.id, a.starts_at,
           a.source = 'legado' and not coalesce(a.status_changed_at > a.legacy_synced_at, false)
      into v_last_id, v_last_at, v_imported
    from appointments a
    join appointment_procedures ap on ap.appointment_id = a.id
    where a.patient_id = p_patient_id
      and ap.procedure_id = p_procedure_id
      and a.status = 'chegou'
    order by a.starts_at desc
    limit 1;

    if v_last_id is null then
        -- The visit that generated the reminder no longer counts.
        if v_pending.id is not null and not v_pending.created_manually then
            update reminders set status = 'cancelado', closed_reason = 'origem_desfeita', locked_until = null
            where id = v_pending.id;
        end if;
        return;
    end if;

    -- This visit's reminder was already sent, expired or deliberately cancelled.
    if exists (
        select 1 from reminders
        where patient_id = p_patient_id and procedure_id = p_procedure_id
          and source_appointment_id = v_last_id
          and (status in ('enviado', 'expirado', 'erro') or (status = 'cancelado' and closed_reason = 'manual'))
    ) then
        if v_pending.id is not null and v_pending.source_appointment_id is distinct from v_last_id
           and not v_pending.created_manually then
            update reminders set status = 'cancelado', closed_reason = 'origem_desfeita', locked_until = null
            where id = v_pending.id;
        end if;
        return;
    end if;

    v_due := ((v_last_at at time zone clinic_tz())::date + make_interval(months => reminder_months_for(p_procedure_id)))::date;

    -- An imported visit whose return is long past: not a reminder anymore.
    if v_imported and v_pending.id is null
       and v_due < clinic_today() - setting_int('reminder_max_overdue_days', 30) then
        return;
    end if;

    if v_pending.id is null then
        insert into reminders (patient_id, procedure_id, source_appointment_id, last_done_at, due_on)
        values (p_patient_id, p_procedure_id, v_last_id, v_last_at, v_due);
    elsif v_pending.source_appointment_id is distinct from v_last_id then
        -- A newer visit with the same procedure: restart the countdown.
        update reminders
        set source_appointment_id = v_last_id, last_done_at = v_last_at, due_on = v_due,
            manual_due = false, created_manually = false, attempts = 0, next_attempt_at = null, locked_until = null, last_error = null
        where id = v_pending.id;
    elsif not v_pending.manual_due and (v_pending.due_on <> v_due or v_pending.last_done_at <> v_last_at) then
        update reminders set due_on = v_due, last_done_at = v_last_at where id = v_pending.id;
    end if;
end;
$$;

create or replace function recompute_patient_reminders(p_patient_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_procedure_id uuid;
begin
    for v_procedure_id in
        select procedure_id from reminders where patient_id = p_patient_id and status = 'pendente'
        union
        select ap.procedure_id
        from appointments a
        join appointment_procedures ap on ap.appointment_id = a.id
        join procedures p on p.id = ap.procedure_id
        where a.patient_id = p_patient_id and a.status = 'chegou' and p.reminder_enabled
    loop
        perform recompute_reminder(p_patient_id, v_procedure_id);
    end loop;
end;
$$;

-- A procedure's period or switch changed: its pending reminders follow, and
-- switching it on brings back the reminders of everyone who did it.
create or replace function procedures_queue_reminders() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    perform enqueue_reminder_recalc(r.patient_id)
    from reminders r
    where r.procedure_id = new.id and r.status = 'pendente';
    if new.reminder_enabled and not old.reminder_enabled then
        perform enqueue_reminder_recalc(a.patient_id)
        from (
            select distinct a.patient_id
            from appointments a join appointment_procedures ap on ap.appointment_id = a.id
            where ap.procedure_id = new.id and a.status = 'chegou'
        ) a;
    end if;
    return null;
end;
$$;

drop trigger procedures_queue_reminders on procedures;
create trigger procedures_queue_reminders
after update of reminder_months, reminder_enabled on procedures
for each row when (old.reminder_months is distinct from new.reminder_months
                   or old.reminder_enabled is distinct from new.reminder_enabled)
execute function procedures_queue_reminders();
