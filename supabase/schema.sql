-- VibeGram Supabase schema
-- Run in Supabase SQL Editor (clean start)

create extension if not exists pgcrypto;

-- ---------- profiles ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  uname text not null unique,
  name text not null,
  bio text not null default '',
  avatar_url text,
  balance integer not null default 100 check (balance >= 0),
  donate_id text not null unique default encode(gen_random_bytes(8), 'hex'),
  priv jsonb not null default '{"write":"all","call":"all","donate":"all","showBalance":true}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists profiles_uname_idx on public.profiles (lower(uname));

-- ---------- chats ----------
create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in ('dm','group','channel')),
  title text not null default '',
  uname text unique,
  bio text not null default '',
  avatar_url text,
  owner_id uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists chats_type_idx on public.chats (type);
create index if not exists chats_uname_idx on public.chats (lower(uname));

-- ---------- chat members ----------
create table if not exists public.chat_members (
  chat_id uuid not null references public.chats(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null default 'member' check (role in ('owner','admin','member')),
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (chat_id, user_id)
);

create index if not exists chat_members_user_idx on public.chat_members (user_id);
create index if not exists chat_members_chat_idx on public.chat_members (chat_id);

-- ---------- messages ----------
create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  sender_id uuid references public.profiles(id) on delete set null,
  kind text not null default 'text' check (kind in ('text','system','image','video','voice','circle')),
  text text not null default '',
  media_url text,
  media_dur numeric,
  tokens integer not null default 0 check (tokens >= 0),
  created_at timestamptz not null default now()
);

create index if not exists messages_chat_created_idx on public.messages (chat_id, created_at desc);

-- ---------- donations ----------
create table if not exists public.donations (
  id uuid primary key default gen_random_uuid(),
  from_user_id uuid not null references public.profiles(id) on delete cascade,
  to_user_id uuid not null references public.profiles(id) on delete cascade,
  amount integer not null check (amount > 0),
  chat_id uuid references public.chats(id) on delete set null,
  message_id uuid references public.messages(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists donations_to_idx on public.donations (to_user_id, created_at desc);

-- ---------- push subscriptions ----------
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

-- ---------- call signals (ephemeral signaling) ----------
create table if not exists public.call_signals (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  from_user_id uuid not null references public.profiles(id) on delete cascade,
  to_user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('offer','answer','ice','hangup','reject','busy')),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists call_signals_to_idx on public.call_signals (to_user_id, created_at desc);
create index if not exists call_signals_chat_idx on public.call_signals (chat_id, created_at desc);

-- ---------- updated_at trigger ----------
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_profiles_updated_at on public.profiles;
create trigger set_profiles_updated_at before update on public.profiles
for each row execute function public.set_updated_at();

drop trigger if exists set_chats_updated_at on public.chats;
create trigger set_chats_updated_at before update on public.chats
for each row execute function public.set_updated_at();

drop trigger if exists set_push_subscriptions_updated_at on public.push_subscriptions;
create trigger set_push_subscriptions_updated_at before update on public.push_subscriptions
for each row execute function public.set_updated_at();

-- ---------- profile creation on signup ----------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uname text;
  v_name text;
  v_base text;
  v_try int := 0;
begin
  v_uname := nullif(trim(coalesce(new.raw_user_meta_data ->> 'uname', '')), '');
  v_name := nullif(trim(coalesce(new.raw_user_meta_data ->> 'name', '')), '');
  if v_uname is null or v_uname !~ '^[A-Za-z0-9_]{3,32}$' then
    v_base := regexp_replace(split_part(coalesce(new.email, 'user'), '@', 1), '[^A-Za-z0-9_]', '_', 'g');
    if length(v_base) < 3 then v_base := 'user'; end if;
    v_base := left(v_base, 20);
    v_uname := v_base;
    while exists (select 1 from public.profiles p where lower(p.uname) = lower(v_uname)) loop
      v_try := v_try + 1;
      v_uname := left(v_base, 24) || '_' || v_try::text;
    end loop;
  end if;
  if v_name is null then v_name := v_uname; end if;

  insert into public.profiles (id, uname, name, bio, avatar_url, balance)
  values (new.id, v_uname, v_name, '', null, 100)
  on conflict (id) do update
    set uname = excluded.uname,
        name = excluded.name,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- ---------- helper: is chat member ----------
create or replace function public.is_chat_member(p_chat_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.chat_members cm
    where cm.chat_id = p_chat_id and cm.user_id = auth.uid()
  );
$$;

-- ---------- RLS ----------
alter table public.profiles enable row level security;
alter table public.chats enable row level security;
alter table public.chat_members enable row level security;
alter table public.messages enable row level security;
alter table public.donations enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.call_signals enable row level security;

-- profiles
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
for select to authenticated
using (true);

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles
for insert to authenticated
with check (id = auth.uid());

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
for update to authenticated
using (id = auth.uid())
with check (id = auth.uid());

-- chats
drop policy if exists chats_select on public.chats;
create policy chats_select on public.chats
for select to authenticated
using (
  type in ('group','channel')
  or public.is_chat_member(id)
  or owner_id = auth.uid()
);

drop policy if exists chats_insert on public.chats;
create policy chats_insert on public.chats
for insert to authenticated
with check (owner_id = auth.uid());

drop policy if exists chats_update on public.chats;
create policy chats_update on public.chats
for update to authenticated
using (owner_id = auth.uid())
with check (owner_id = auth.uid());

-- chat members
drop policy if exists chat_members_select on public.chat_members;
create policy chat_members_select on public.chat_members
for select to authenticated
using (public.is_chat_member(chat_id) or user_id = auth.uid());

drop policy if exists chat_members_insert on public.chat_members;
create policy chat_members_insert on public.chat_members
for insert to authenticated
with check (
  user_id = auth.uid()
  or exists (
    select 1 from public.chats c
    where c.id = chat_id and c.owner_id = auth.uid()
  )
);

drop policy if exists chat_members_update on public.chat_members;
create policy chat_members_update on public.chat_members
for update to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists chat_members_delete on public.chat_members;
create policy chat_members_delete on public.chat_members
for delete to authenticated
using (
  user_id = auth.uid()
  or exists (
    select 1 from public.chats c
    where c.id = chat_id and c.owner_id = auth.uid()
  )
);

-- messages
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages
for select to authenticated
using (public.is_chat_member(chat_id));

drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages
for insert to authenticated
with check (
  sender_id = auth.uid()
  and public.is_chat_member(chat_id)
);

-- donations
drop policy if exists donations_select on public.donations;
create policy donations_select on public.donations
for select to authenticated
using (from_user_id = auth.uid() or to_user_id = auth.uid());

-- donations insert is done via RPC donate_tokens (security definer)
drop policy if exists donations_insert on public.donations;

-- push subscriptions
drop policy if exists push_subscriptions_select on public.push_subscriptions;
create policy push_subscriptions_select on public.push_subscriptions
for select to authenticated
using (user_id = auth.uid());

drop policy if exists push_subscriptions_insert on public.push_subscriptions;
create policy push_subscriptions_insert on public.push_subscriptions
for insert to authenticated
with check (user_id = auth.uid());

drop policy if exists push_subscriptions_update on public.push_subscriptions;
create policy push_subscriptions_update on public.push_subscriptions
for update to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

drop policy if exists push_subscriptions_delete on public.push_subscriptions;
create policy push_subscriptions_delete on public.push_subscriptions
for delete to authenticated
using (user_id = auth.uid());

-- call signals
drop policy if exists call_signals_select on public.call_signals;
create policy call_signals_select on public.call_signals
for select to authenticated
using (from_user_id = auth.uid() or to_user_id = auth.uid());

drop policy if exists call_signals_insert on public.call_signals;
create policy call_signals_insert on public.call_signals
for insert to authenticated
with check (from_user_id = auth.uid() and public.is_chat_member(chat_id));

drop policy if exists call_signals_delete on public.call_signals;
create policy call_signals_delete on public.call_signals
for delete to authenticated
using (from_user_id = auth.uid() or to_user_id = auth.uid());

-- ---------- realtime publication ----------
do $$
begin
  begin alter publication supabase_realtime add table public.messages; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.chats; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.chat_members; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.call_signals; exception when duplicate_object then null; end;
end $$;

-- ---------- storage buckets (run in SQL editor; storage schema exists in Supabase) ----------
insert into storage.buckets (id, name, public)
values
  ('avatars', 'avatars', true),
  ('media', 'media', true),
  ('voice', 'voice', true),
  ('circles', 'circles', true)
on conflict (id) do nothing;

-- Storage policies (simple public read, authenticated write)
drop policy if exists storage_public_read_vibegram on storage.objects;
create policy storage_public_read_vibegram on storage.objects
for select to public
using (bucket_id in ('avatars','media','voice','circles'));

drop policy if exists storage_auth_write_vibegram on storage.objects;
create policy storage_auth_write_vibegram on storage.objects
for insert to authenticated
with check (bucket_id in ('avatars','media','voice','circles'));

drop policy if exists storage_auth_update_vibegram on storage.objects;
create policy storage_auth_update_vibegram on storage.objects
for update to authenticated
using (bucket_id in ('avatars','media','voice','circles'));

drop policy if exists storage_auth_delete_vibegram on storage.objects;
create policy storage_auth_delete_vibegram on storage.objects
for delete to authenticated
using (bucket_id in ('avatars','media','voice','circles'));


-- ---------- RPC: ensure profile (for existing auth users) ----------
create or replace function public.ensure_profile()
returns public.profiles
language plpgsql
security definer
set search_path = public
as $$
declare
  u auth.users%rowtype;
  p public.profiles%rowtype;
  v_uname text;
  v_name text;
  v_base text;
  v_try int := 0;
begin
  select * into u from auth.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;
  select * into p from public.profiles where id = u.id;
  if found then return p; end if;

  v_uname := nullif(trim(coalesce(u.raw_user_meta_data ->> 'uname', '')), '');
  v_name := nullif(trim(coalesce(u.raw_user_meta_data ->> 'name', '')), '');
  if v_uname is null or v_uname !~ '^[A-Za-z0-9_]{3,32}$' then
    v_base := regexp_replace(split_part(coalesce(u.email, 'user'), '@', 1), '[^A-Za-z0-9_]', '_', 'g');
    if length(v_base) < 3 then v_base := 'user'; end if;
    v_base := left(v_base, 20);
    v_uname := v_base;
    while exists (select 1 from public.profiles pr where lower(pr.uname) = lower(v_uname)) loop
      v_try := v_try + 1;
      v_uname := left(v_base, 24) || '_' || v_try::text;
    end loop;
  end if;
  if v_name is null then v_name := v_uname; end if;
  insert into public.profiles (id, uname, name)
  values (u.id, v_uname, v_name)
  returning * into p;
  return p;
end;
$$;

-- ---------- RPC: create DM or return existing ----------
create or replace function public.get_or_create_dm(other_uname text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  me_id uuid := auth.uid();
  other_id uuid;
  existing_id uuid;
  new_chat_id uuid;
begin
  if me_id is null then raise exception 'not authenticated'; end if;
  select id into other_id from public.profiles where lower(uname) = lower(other_uname);
  if other_id is null then raise exception 'user not found'; end if;
  if other_id = me_id then raise exception 'cannot dm self'; end if;

  select c.id into existing_id
  from public.chats c
  join public.chat_members m1 on m1.chat_id = c.id and m1.user_id = me_id
  join public.chat_members m2 on m2.chat_id = c.id and m2.user_id = other_id
  where c.type = 'dm'
  limit 1;

  if existing_id is not null then return existing_id; end if;

  insert into public.chats (type, owner_id) values ('dm', me_id) returning id into new_chat_id;
  insert into public.chat_members (chat_id, user_id, role) values
    (new_chat_id, me_id, 'owner'),
    (new_chat_id, other_id, 'member');
  return new_chat_id;
end;
$$;

-- ---------- RPC: donate tokens ----------
create or replace function public.donate_tokens(to_uname text, amount integer, p_chat_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  me_id uuid := auth.uid();
  to_id uuid;
  don_id uuid;
begin
  if me_id is null then raise exception 'not authenticated'; end if;
  if amount is null or amount <= 0 then raise exception 'invalid amount'; end if;
  select id into to_id from public.profiles where lower(uname) = lower(to_uname);
  if to_id is null then raise exception 'user not found'; end if;
  if to_id = me_id then raise exception 'cannot donate to self'; end if;

  update public.profiles set balance = balance - amount where id = me_id and balance >= amount;
  if not found then raise exception 'insufficient balance'; end if;
  update public.profiles set balance = balance + amount where id = to_id;

  insert into public.donations (from_user_id, to_user_id, amount, chat_id)
  values (me_id, to_id, amount, p_chat_id)
  returning id into don_id;
  return don_id;
end;
$$;
