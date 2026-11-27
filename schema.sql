-- TripSplit schema. Paste the whole file into Supabase -> SQL Editor -> Run.
-- Prereq: Authentication -> Sign In / Providers -> enable "Allow anonymous sign-ins".

create extension if not exists pgcrypto with schema extensions;

-- ---------- tables ----------
create table if not exists public.trips (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 60),
  code        text not null unique,
  created_by  uuid not null default auth.uid(),
  created_at  timestamptz not null default now()
);

create table if not exists public.members (
  trip_id       uuid not null references public.trips(id) on delete cascade,
  user_id       uuid not null default auth.uid(),
  display_name  text not null check (char_length(display_name) between 1 and 30),
  joined_at     timestamptz not null default now(),
  primary key (trip_id, user_id)
);

create table if not exists public.expenses (
  id          uuid primary key default gen_random_uuid(),
  trip_id     uuid not null references public.trips(id) on delete cascade,
  user_id     uuid not null default auth.uid(),
  amount      numeric(12,2) not null check (amount > 0 and amount < 10000000),
  cause       text not null default '' check (char_length(cause) <= 120),
  category    text not null default 'Other' check (char_length(category) <= 20),
  type        text not null default 'group' check (type in ('group','personal')),
  location    text check (char_length(location) <= 120),
  created_at  timestamptz not null default now(),   -- time is captured by the server, not the client
  updated_at  timestamptz not null default now()
);
create index if not exists expenses_trip_time_idx on public.expenses (trip_id, created_at desc);

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;

drop trigger if exists expenses_touch on public.expenses;
create trigger expenses_touch before update on public.expenses
for each row execute function public.touch_updated_at();

-- ---------- helper: membership check (security definer avoids RLS recursion) ----------
create or replace function public.is_member(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where trip_id = t and user_id = auth.uid());
$$;

-- ---------- RPCs: create / join a trip ----------
create or replace function public.create_trip(p_name text, p_display text)
returns public.trips
language plpgsql security definer set search_path = public, extensions as $$
declare
  alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O/1/I confusion
  c text;
  t public.trips;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  loop
    c := '';
    for i in 1..6 loop
      c := c || substr(alphabet, 1 + (get_byte(gen_random_bytes(1), 0) % 32), 1);
    end loop;
    exit when not exists (select 1 from public.trips where code = c);
  end loop;
  insert into public.trips (name, code) values (left(trim(p_name), 60), c) returning * into t;
  insert into public.members (trip_id, display_name) values (t.id, left(trim(p_display), 30));
  return t;
end $$;

create or replace function public.join_trip(p_code text, p_display text)
returns public.trips
language plpgsql security definer set search_path = public as $$
declare t public.trips;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into t from public.trips where code = upper(trim(p_code));
  if not found then raise exception 'Invalid trip code'; end if;
  insert into public.members (trip_id, display_name)
  values (t.id, left(trim(p_display), 30))
  on conflict (trip_id, user_id) do update set display_name = excluded.display_name;
  return t;
end $$;

revoke all on function public.create_trip(text, text) from public, anon;
revoke all on function public.join_trip(text, text)   from public, anon;
grant execute on function public.create_trip(text, text) to authenticated;
grant execute on function public.join_trip(text, text)   to authenticated;
grant execute on function public.is_member(uuid)         to authenticated;

-- ---------- privileges (column-level, so clients can't forge user_id / created_at) ----------
revoke all on public.trips, public.members, public.expenses from anon, authenticated;
grant select, delete on public.trips to authenticated;
grant select, delete on public.members to authenticated;
grant update (display_name) on public.members to authenticated;
grant select, delete on public.expenses to authenticated;
grant insert (trip_id, amount, cause, category, type, location) on public.expenses to authenticated;
grant update (amount, cause, category, type, location) on public.expenses to authenticated;

-- ---------- Row Level Security ----------
alter table public.trips    enable row level security;
alter table public.members  enable row level security;
alter table public.expenses enable row level security;

drop policy if exists trips_select on public.trips;
create policy trips_select on public.trips for select to authenticated using (public.is_member(id));
drop policy if exists trips_delete on public.trips;
create policy trips_delete on public.trips for delete to authenticated using (created_by = auth.uid());

drop policy if exists members_select on public.members;
create policy members_select on public.members for select to authenticated using (public.is_member(trip_id));
drop policy if exists members_update on public.members;
create policy members_update on public.members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists members_delete on public.members;
create policy members_delete on public.members for delete to authenticated using (user_id = auth.uid());

-- Group expenses: every member can see / edit / delete.
-- Personal expenses: only the owner can see / edit / delete.
drop policy if exists exp_select on public.expenses;
create policy exp_select on public.expenses for select to authenticated
  using (public.is_member(trip_id) and (type = 'group' or user_id = auth.uid()));

drop policy if exists exp_insert on public.expenses;
create policy exp_insert on public.expenses for insert to authenticated
  with check (public.is_member(trip_id) and user_id = auth.uid());

drop policy if exists exp_update on public.expenses;
create policy exp_update on public.expenses for update to authenticated
  using (public.is_member(trip_id) and (type = 'group' or user_id = auth.uid()))
  with check (public.is_member(trip_id) and (type = 'group' or user_id = auth.uid()));

drop policy if exists exp_delete on public.expenses;
create policy exp_delete on public.expenses for delete to authenticated
  using (public.is_member(trip_id) and (type = 'group' or user_id = auth.uid()));

-- ---------- realtime (friends see changes instantly) ----------
do $$ begin
  alter publication supabase_realtime add table public.expenses;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.members;
exception when duplicate_object then null; end $$;
