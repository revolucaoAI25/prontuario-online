-- Financeiro: the reception deletes the entries it made itself (a duplicate,
-- a wrong value), in the agendas it sees. The admin still deletes any. Every
-- deleted entry is kept in payment_deletions (what it was, who deleted it and
-- when), visible to the admin only, so nothing vanishes without a trace.

create table payment_deletions (
    id bigint generated always as identity primary key,
    payment_id uuid not null,
    payment jsonb not null,
    deleted_by uuid references staff (id) on delete set null,
    deleted_at timestamptz not null default now()
);
create index payment_deletions_at_idx on payment_deletions (deleted_at desc);
alter table payment_deletions enable row level security;
create policy payment_deletions_select on payment_deletions for select to authenticated using ((select is_admin()));

create function payments_keep_deleted() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    insert into payment_deletions (payment_id, payment, deleted_by)
    values (old.id, to_jsonb(old), auth.uid());
    return old;
end;
$$;

create trigger payments_keep_deleted before delete on payments
for each row execute function payments_keep_deleted();

drop policy payments_delete on payments;
create policy payments_delete on payments for delete to authenticated using (
    (select is_admin())
    or (
        (select is_reception())
        and created_by = (select auth.uid())
        and (agenda_id is null or agenda_id = any ((select finance_shared_agendas())::uuid[]))
    )
);
