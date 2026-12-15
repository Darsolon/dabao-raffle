-- Signup mailbox for the draw page. Paste into the Supabase SQL editor and run it once (again is fine).
--
-- The tables can't be read or written directly: everything goes through the functions below. The host's
-- browser makes a random key; the QR code only holds its hash (the "room"), so phones can add a name but
-- only the host can read the list. Names are deleted when the raffle starts, and after 2 days at the latest.

create table if not exists public.rooms (
  room text primary key check (room ~ '^[0-9a-f]{64}$'),
  is_open boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.signups (
  id bigint generated always as identity primary key,
  room text not null references public.rooms on delete cascade,
  ticket text not null check (ticket ~ '^[0-9a-f]{32}$'),
  name text not null check (char_length(name) between 1 and 40 and name !~ '[[:cntrl:]]'),
  unique (room, ticket)
);
create unique index if not exists signups_one_per_name on public.signups (room, lower(name));

alter table public.rooms enable row level security;
alter table public.signups enable row level security;
revoke all on public.rooms, public.signups from public, anon, authenticated;

create or replace function public.room_of(host_key text) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(host_key, 'UTF8')), 'hex')
$$;

-- Host: open signup (or open it again after a reload).
create or replace function public.open_signup(host_key text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if host_key !~ '^[0-9a-f]{64}$' then raise exception 'bad host key'; end if;
  delete from public.rooms where created_at < now() - interval '2 days';
  insert into public.rooms (room) values (public.room_of(host_key))
    on conflict (room) do update set is_open = true;
end $$;

-- Phone: add a name. Returns 'ok', 'taken', 'closed' or 'full'. Sending the same ticket again is harmless.
create or replace function public.sign_up(room_id text, ticket_id text, display_name text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  clean text := btrim(regexp_replace(display_name, '\s+', ' ', 'g'));
begin
  -- the lock makes signups and closing take turns, so nobody is told 'ok' after the list was read
  perform 1 from public.rooms where room = room_id and is_open for update;
  if not found then return 'closed'; end if;
  if exists (select 1 from public.signups where room = room_id and ticket = ticket_id) then return 'ok'; end if;
  if exists (select 1 from public.signups where room = room_id and lower(name) = lower(clean)) then return 'taken'; end if;
  if (select count(*) from public.signups where room = room_id) >= 500 then return 'full'; end if;
  insert into public.signups (room, ticket, name) values (room_id, ticket_id, clean);
  return 'ok';
end $$;

-- Host: the names so far.
create or replace function public.list_signups(host_key text) returns table (id bigint, name text)
language sql stable security definer set search_path = '' as $$
  select s.id, s.name from public.signups s where s.room = public.room_of(host_key) order by s.id
$$;

-- Host: stop signup and get the final names.
create or replace function public.close_signup(host_key text) returns table (id bigint, name text)
language plpgsql security definer set search_path = '' as $$
begin
  update public.rooms set is_open = false where room = public.room_of(host_key);
  return query select s.id, s.name from public.signups s where s.room = public.room_of(host_key) order by s.id;
end $$;

-- Host: delete the names.
create or replace function public.delete_signup(host_key text) returns void
language sql security definer set search_path = '' as $$
  delete from public.rooms where room = public.room_of(host_key)
$$;

revoke all on function public.room_of(text) from public, anon, authenticated;
revoke all on function public.open_signup(text), public.sign_up(text, text, text), public.list_signups(text),
  public.close_signup(text), public.delete_signup(text) from public, authenticated;
grant execute on function public.open_signup(text), public.sign_up(text, text, text), public.list_signups(text),
  public.close_signup(text), public.delete_signup(text) to anon;
