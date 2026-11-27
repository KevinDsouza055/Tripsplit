-- TripSplit migration v2. Run in Supabase -> SQL Editor AFTER schema.sql. Safe to re-run.
-- Adds: (1) multiple categories per expense, (2) delete-with-approval for group expenses.

-- =====================================================================
-- 1. MULTIPLE CATEGORIES  (expenses.category text  ->  expenses.categories text[])
-- =====================================================================
alter table public.expenses add column if not exists categories text[];

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'expenses' and column_name = 'category') then
    update public.expenses
       set categories = array[
         case when category = any (array['Fuel','Food','Stay','Toll','Repair','Tickets','Other'])
              then category else 'Other' end]
     where categories is null;
    alter table public.expenses drop column category;   -- also drops its old column grants
  end if;
end $$;

update public.expenses set categories = array['Other'] where categories is null;
alter table public.expenses alter column categories set not null;
alter table public.expenses alter column categories set default array['Other']::text[];

alter table public.expenses drop constraint if exists expenses_categories_ck;
alter table public.expenses add constraint expenses_categories_ck check (
  cardinality(categories) between 1 and 7
  and categories <@ array['Fuel','Food','Stay','Toll','Repair','Tickets','Other']::text[]
);

grant insert (trip_id, amount, cause, categories, type, location) on public.expenses to authenticated;
grant update (amount, cause, categories, type, location)          on public.expenses to authenticated;

-- A group expense can't be flipped to personal (that would hide it from everyone without approval).
create or replace function public.guard_expense_update() returns trigger
language plpgsql as $$
begin
  if old.type = 'group' and new.type = 'personal' then
    raise exception 'A group expense cannot be made personal. Request a delete instead.';
  end if;
  return new;
end $$;

drop trigger if exists expenses_guard on public.expenses;
create trigger expenses_guard before update on public.expenses
for each row execute function public.guard_expense_update();

-- =====================================================================
-- 2. DELETE WITH APPROVAL (group expenses)
--    Direct deletes are only allowed for your OWN personal expenses.
--    A group expense is deleted only after EVERY current member approves.
-- =====================================================================
drop policy if exists exp_delete on public.expenses;
create policy exp_delete on public.expenses for delete to authenticated
  using (type = 'personal' and user_id = auth.uid() and public.is_member(trip_id));

create table if not exists public.delete_requests (
  expense_id    uuid primary key references public.expenses(id) on delete cascade,
  trip_id       uuid not null references public.trips(id) on delete cascade,
  requested_by  uuid not null default auth.uid(),
  status        text not null default 'pending' check (status in ('pending','rejected')),
  rejected_by   uuid,
  created_at    timestamptz not null default now()
);

create table if not exists public.delete_approvals (
  expense_id  uuid not null references public.delete_requests(expense_id) on delete cascade,
  trip_id     uuid not null references public.trips(id) on delete cascade,
  user_id     uuid not null,
  created_at  timestamptz not null default now(),
  primary key (expense_id, user_id)
);

-- Read-only for clients; all writes go through the functions below.
revoke all on public.delete_requests, public.delete_approvals from anon, authenticated;
grant select on public.delete_requests, public.delete_approvals to authenticated;

alter table public.delete_requests  enable row level security;
alter table public.delete_approvals enable row level security;

drop policy if exists dr_select on public.delete_requests;
create policy dr_select on public.delete_requests for select to authenticated using (public.is_member(trip_id));
drop policy if exists da_select on public.delete_approvals;
create policy da_select on public.delete_approvals for select to authenticated using (public.is_member(trip_id));

-- internal: delete the expense if every current member has approved
create or replace function public.finalize_delete(p_expense uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare r public.delete_requests;
begin
  select * into r from public.delete_requests where expense_id = p_expense and status = 'pending';
  if not found then return false; end if;
  if exists (
    select 1 from public.members m
    where m.trip_id = r.trip_id
      and not exists (select 1 from public.delete_approvals a
                      where a.expense_id = p_expense and a.user_id = m.user_id)
  ) then
    return false;
  end if;
  delete from public.expenses where id = p_expense;   -- cascades the request + approvals
  return true;
end $$;

-- requester asks everyone to approve (their own approval is recorded automatically)
create or replace function public.request_delete(p_expense uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e public.expenses;
begin
  select * into e from public.expenses where id = p_expense;
  if not found then raise exception 'Expense not found'; end if;
  if not public.is_member(e.trip_id) then raise exception 'Not allowed'; end if;
  if e.type <> 'group' then raise exception 'Only group expenses need approval'; end if;

  delete from public.delete_requests where expense_id = p_expense and status = 'rejected';
  if exists (select 1 from public.delete_requests where expense_id = p_expense) then
    raise exception 'A delete request is already pending';
  end if;

  insert into public.delete_requests (expense_id, trip_id) values (p_expense, e.trip_id);
  insert into public.delete_approvals (expense_id, trip_id, user_id) values (p_expense, e.trip_id, auth.uid());
  perform public.finalize_delete(p_expense);   -- instant if you're the only member
end $$;

-- a member approves or rejects
create or replace function public.respond_delete(p_expense uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare r public.delete_requests;
begin
  select * into r from public.delete_requests where expense_id = p_expense;
  if not found then raise exception 'No delete request for this expense'; end if;
  if not public.is_member(r.trip_id) then raise exception 'Not allowed'; end if;
  if r.status <> 'pending' then raise exception 'This request is already closed'; end if;

  if p_approve then
    insert into public.delete_approvals (expense_id, trip_id, user_id)
    values (p_expense, r.trip_id, auth.uid()) on conflict do nothing;
    perform public.finalize_delete(p_expense);
  else
    update public.delete_requests set status = 'rejected', rejected_by = auth.uid()
    where expense_id = p_expense;
  end if;
end $$;

-- requester withdraws their request (also clears a rejected one)
create or replace function public.cancel_delete(p_expense uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.delete_requests where expense_id = p_expense and requested_by = auth.uid();
end $$;

-- if a member leaves, pending requests may now have everyone's approval
create or replace function public.members_after_delete() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select expense_id from public.delete_requests where trip_id = old.trip_id and status = 'pending' loop
    perform public.finalize_delete(r.expense_id);
  end loop;
  return old;
end $$;

drop trigger if exists members_after_delete on public.members;
create trigger members_after_delete after delete on public.members
for each row execute function public.members_after_delete();

revoke all on function public.finalize_delete(uuid)            from public, anon, authenticated;
revoke all on function public.request_delete(uuid)             from public, anon;
revoke all on function public.respond_delete(uuid, boolean)    from public, anon;
revoke all on function public.cancel_delete(uuid)              from public, anon;
grant execute on function public.request_delete(uuid)          to authenticated;
grant execute on function public.respond_delete(uuid, boolean) to authenticated;
grant execute on function public.cancel_delete(uuid)           to authenticated;

-- realtime
do $$ begin alter publication supabase_realtime add table public.delete_requests;
exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table public.delete_approvals;
exception when duplicate_object then null; end $$;