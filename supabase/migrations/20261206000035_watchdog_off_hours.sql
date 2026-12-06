-- Fewer server calls (Vercel) at night and on Sundays: the WhatsApp watchdog
-- keeps checking every 2 minutes during opening hours (with a margin) and
-- every 10 minutes the rest of the time. Messages keep arriving the moment
-- they are sent either way (Evolution's webhook); the watchdog is only the
-- safety net that fills gaps and spots a stuck connection.

create or replace function ping_whatsapp_watchdog() returns text
language plpgsql security definer set search_path = public as $$
declare
    v_app text := setting_text('app_url');
    v_token text;
    v_local timestamp := now() at time zone 'America/Sao_Paulo';
    v_dow int := extract(dow from v_local)::int;
    v_busy boolean;
begin
    -- Monday to Friday 07:00–20:00, Saturday 07:00–15:00
    v_busy := v_dow between 1 and 6
        and v_local::time >= time '07:00'
        and v_local::time < (case when v_dow = 6 then time '15:00' else time '20:00' end);
    if not v_busy and extract(minute from v_local)::int % 10 <> 0 then
        return 'fora do horário';
    end if;
    if v_app is null or v_app !~ '^https?://' then return 'não configurado'; end if;
    select token into v_token from private.internal_tokens where name = 'cron';
    perform net.http_post(
        url := rtrim(v_app, '/') || '/api/cron/whatsapp',
        body := '{}'::jsonb,
        headers := jsonb_build_object('content-type', 'application/json', 'x-cron-token', v_token),
        timeout_milliseconds := 60000
    );
    return 'chamado';
end;
$$;
revoke execute on function ping_whatsapp_watchdog() from public;
do $$
begin
    if exists (select 1 from pg_roles where rolname = 'anon') then
        revoke execute on function ping_whatsapp_watchdog() from anon, authenticated;
    end if;
end;
$$;
