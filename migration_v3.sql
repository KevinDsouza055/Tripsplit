-- TripSplit migration v3. Run in Supabase -> SQL Editor AFTER migration_v2.sql. Safe to re-run.
-- Adds: (1) paid_by  = who actually paid (can differ from user_id = who typed the entry)
--       (2) split_among = which members share a group expense (NULL = everyone in the trip)

-- ---------- columns ----------
alter table public.expenses add column if not exists paid_by uuid;
alter table public.expenses add column if not exists split_among uuid[];

-- existing rows: the person who entered it is the person who paid
update public.expenses set paid_by = user_id where paid_by is null;
alter table public.expenses alter column paid_by set not null;

alter table public.expenses drop constraint if exists expenses_split_ck;
alter table public.expenses add constraint expenses_split_ck
  check (split_among is null or cardinality(split_among) >= 1);

-- ---------- validation ----------
-- Personal expenses: payer is always the owner, no split list.
-- Group expenses: payer and every person in split_among must be members of the trip.
create or replace function public.validate_expense() returns trigger
language plpgsql security definer set search_path = public as $$
declare bad int;
begin
  if new.type = 'personal' then
    new.paid_by := new.user_id;
    new.split_among := null;
    return new;
  end if;

  if new.paid_by is null then new.paid_by := new.user_id; end if;
  if not exists (select 1 from public.members
                 where trip_id = new.trip_id and user_id = new.paid_by) then
    raise exception 'The person who paid must be a member of this trip';
  end if;

  if new.split_among is not null then
    new.split_among := array(select distinct u from unnest(new.split_among) u);  -- de-duplicate
    if cardinality(new.split_among) = 0 then
      raise exception 'Pick at least one person to split with';
    end if;
    select count(*) into bad
      from unnest(new.split_among) u
     where not exists (select 1 from public.members m where m.trip_id = new.trip_id and m.user_id = u);
    if bad > 0 then raise exception 'Split list contains someone who is not in this trip'; end if;
  end if;
  return new;
end $$;

drop trigger if exists expenses_validate on public.expenses;
create trigger expenses_validate before insert or update on public.expenses
for each row execute function public.validate_expense();

-- ---------- privileges ----------
grant insert (paid_by, split_among) on public.expenses to authenticated;
grant update (paid_by, split_among) on public.expenses to authenticated;