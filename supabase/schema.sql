-- ChronoScript — Supabase PostgreSQL schema
-- Run in the Supabase SQL editor (or `supabase db push`). Idempotent where practical.
-- Security model: every table has user_id + RLS with auth.uid() = user_id for
-- SELECT / INSERT / UPDATE / DELETE. Cross-table references are COMPOSITE foreign keys
-- (id, user_id) so a row can never point at another user's workspace/batch, even if
-- a client sends a forged UUID.


-- ---------------------------------------------------------------- enums
do $$ begin
  create type item_kind     as enum ('task', 'meeting', 'alarm');
  exception when duplicate_object then null; end $$;
do $$ begin
  create type item_priority as enum ('high', 'medium', 'low');
  exception when duplicate_object then null; end $$;
do $$ begin
  create type item_status   as enum ('pending', 'done', 'cancelled');
  exception when duplicate_object then null; end $$;
do $$ begin
  create type meet_mode     as enum ('online', 'offline');
  exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------- helpers
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------------------------------------------------------------- workspaces
create table if not exists public.workspaces (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 80),
  color       text not null default '#6366f1' check (color ~ '^#[0-9a-fA-F]{6}$'),
  team_tags   text[] not null default '{}' check (cardinality(team_tags) <= 20),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  unique (id, user_id),
  unique (user_id, name)
);

-- ---------------------------------------------------------------- batches (SchedLang compiles)
create table if not exists public.batches (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  label       text not null default 'Pasted script' check (char_length(label) <= 120),
  source_hash text,                       -- sha-256 of script, for dedupe warnings
  rolled_back_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (id, user_id)
);

-- ---------------------------------------------------------------- items
create table if not exists public.items (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  workspace_id  uuid not null,
  batch_id      uuid,
  kind          item_kind not null,
  title         text not null check (char_length(title) between 1 and 200),
  notes         text check (char_length(notes) <= 2000),
  priority      item_priority not null default 'medium',
  status        item_status not null default 'pending',

  -- time. start_at: meetings/alarms. due_at: tasks. All UTC.
  start_at      timestamptz,
  due_at        timestamptz,
  duration_min  integer check (duration_min between 1 and 1440),
  effort_min    integer check (effort_min between 1 and 14400),

  -- meetings
  mode          meet_mode,
  meeting_url   text check (meeting_url is null or meeting_url ~* '^https://[^\s]+$'),
  location      text check (char_length(location) <= 300),
  buffer_min    integer check (buffer_min between 0 and 600),
  tz            text check (char_length(tz) <= 64),     -- IANA zone the user meant

  -- alarms
  repeat_rule   text check (repeat_rule in ('daily','weekdays','weekly')),
  repeat_days   smallint[] check (repeat_days <@ array[0,1,2,3,4,5,6]::smallint[]),

  -- reminders: null = use priority default; otherwise explicit offsets (minutes before)
  remind_offsets integer[] check (cardinality(remind_offsets) <= 20),

  -- sync
  client_id     uuid,                                   -- id minted offline, for idempotent upsert
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz,

  unique (id, user_id),
  unique (user_id, client_id),

  foreign key (workspace_id, user_id) references public.workspaces (id, user_id) on delete cascade,
  foreign key (batch_id, user_id)     references public.batches (id, user_id)    on delete set null (batch_id),

  constraint item_time_shape check (
    (kind = 'task'    and due_at   is not null) or
    (kind = 'meeting' and start_at is not null and mode is not null) or
    (kind = 'alarm'   and start_at is not null)
  ),
  constraint meeting_mode_fields check (
    kind <> 'meeting' or
    (mode = 'online'  and meeting_url is not null) or
    (mode = 'offline')
  )
);

create index if not exists items_user_start_idx on public.items (user_id, start_at) where deleted_at is null;
create index if not exists items_user_due_idx   on public.items (user_id, due_at)   where deleted_at is null;
create index if not exists items_workspace_idx  on public.items (workspace_id);
create index if not exists items_batch_idx      on public.items (batch_id) where batch_id is not null;
create index if not exists items_user_updated   on public.items (user_id, updated_at);   -- delta sync

-- ---------------------------------------------------------------- fixed schedule anchors
create table if not exists public.anchors (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  label       text not null check (char_length(label) between 1 and 80),
  kind        text not null default 'other' check (kind in ('class','commute','gym','sleep','other')),
  weekdays    smallint[] not null check (cardinality(weekdays) between 1 and 7
                                         and weekdays <@ array[0,1,2,3,4,5,6]::smallint[]),
  start_min   smallint not null check (start_min between 0 and 1439),   -- minutes from local midnight
  end_min     smallint not null check (end_min between 1 and 1440),     -- overnight anchors (e.g. sleep) are stored as two rows split at midnight
  tz          text not null default 'UTC' check (char_length(tz) <= 64),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  check (end_min > start_min)
);
create index if not exists anchors_user_idx on public.anchors (user_id) where deleted_at is null;

-- ---------------------------------------------------------------- saved script macros
create table if not exists public.macros (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 80),
  source      text not null check (char_length(source) <= 50000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  unique (user_id, name)
);

-- ---------------------------------------------------------------- user settings
create table if not exists public.user_settings (
  user_id         uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  home_tz         text not null default 'UTC' check (char_length(home_tz) <= 64),
  biometric_lock  boolean not null default false,
  work_day_start  smallint not null default 540  check (work_day_start between 0 and 1439),  -- 09:00
  work_day_end    smallint not null default 1260 check (work_day_end between 1 and 1440),    -- 21:00
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------- updated_at triggers
do $$
declare t text;
begin
  foreach t in array array['workspaces','items','anchors','macros','user_settings'] loop
    execute format('drop trigger if exists trg_touch on public.%I', t);
    execute format('create trigger trg_touch before update on public.%I
                    for each row execute function public.touch_updated_at()', t);
  end loop;
end $$;

-- ---------------------------------------------------------------- RLS
-- (select auth.uid()) is wrapped so Postgres evaluates it once per statement, not per row.
do $$
declare t text;
begin
  foreach t in array array['workspaces','batches','items','anchors','macros','user_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force  row level security', t);

    execute format('drop policy if exists "%1$s_select" on public.%1$I', t);
    execute format('drop policy if exists "%1$s_insert" on public.%1$I', t);
    execute format('drop policy if exists "%1$s_update" on public.%1$I', t);
    execute format('drop policy if exists "%1$s_delete" on public.%1$I', t);

    execute format('create policy "%1$s_select" on public.%1$I for select to authenticated
                    using ((select auth.uid()) = user_id)', t);
    execute format('create policy "%1$s_insert" on public.%1$I for insert to authenticated
                    with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "%1$s_update" on public.%1$I for update to authenticated
                    using ((select auth.uid()) = user_id)
                    with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "%1$s_delete" on public.%1$I for delete to authenticated
                    using ((select auth.uid()) = user_id)', t);
  end loop;
end $$;

-- Anonymous (not-logged-in) role gets nothing.
revoke all on public.workspaces, public.batches, public.items,
              public.anchors, public.macros, public.user_settings from anon;
grant select, insert, update, delete on public.workspaces, public.batches, public.items,
              public.anchors, public.macros, public.user_settings to authenticated;

-- ---------------------------------------------------------------- batch rollback (atomic, one tap)
-- SECURITY INVOKER: runs under the caller's RLS, so it can only touch the caller's rows.
create or replace function public.rollback_batch(p_batch_id uuid)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare n integer;
begin
  update public.items
     set deleted_at = now(), status = 'cancelled'
   where batch_id = p_batch_id and deleted_at is null;
  get diagnostics n = row_count;

  update public.batches set rolled_back_at = now() where id = p_batch_id;
  return n;
end $$;

revoke all on function public.rollback_batch(uuid) from public, anon;
grant execute on function public.rollback_batch(uuid) to authenticated;

-- ---------------------------------------------------------------- self-check (run manually)
-- select tablename, rowsecurity, forcerowsecurity from pg_tables t
--   join pg_class c on c.relname = t.tablename
--  where schemaname = 'public';
-- select tablename, count(*) from pg_policies where schemaname='public' group by 1;  -- expect 4 each
