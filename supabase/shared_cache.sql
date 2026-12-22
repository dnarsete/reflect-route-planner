-- Reflect Route Planner: shared memory of public listings
--
-- Run once in the Supabase dashboard: SQL Editor > New query > paste all
-- of this > Run. Safe to run again (it changes nothing the second time).
--
-- What goes in: public directory answers (Allē), page text read off
-- public websites, and map positions of public addresses and ZIP codes.
-- Never anyone's saved accounts: those stay in the candidates table.
--
-- Signed-in reps can read and save rows. The app ignores rows older than
-- their kind allows (a day for listings and pages, 180 days for map
-- positions), so a stale row is simply read again and overwritten.

create table if not exists public.shared_cache (
  key      text primary key,
  value    jsonb not null,
  saved_at timestamptz not null default now()
);

create index if not exists shared_cache_saved_at on public.shared_cache (saved_at);

alter table public.shared_cache enable row level security;

drop policy if exists "signed-in reps read shared memory" on public.shared_cache;
create policy "signed-in reps read shared memory"
  on public.shared_cache for select
  to authenticated
  using (true);

drop policy if exists "signed-in reps add to shared memory" on public.shared_cache;
create policy "signed-in reps add to shared memory"
  on public.shared_cache for insert
  to authenticated
  with check (length(key) <= 2000);

drop policy if exists "signed-in reps refresh shared memory" on public.shared_cache;
create policy "signed-in reps refresh shared memory"
  on public.shared_cache for update
  to authenticated
  using (true)
  with check (length(key) <= 2000);

-- Optional tidy-up, any time: removes rows nobody has refreshed in 200 days.
-- delete from public.shared_cache where saved_at < now() - interval '200 days';
