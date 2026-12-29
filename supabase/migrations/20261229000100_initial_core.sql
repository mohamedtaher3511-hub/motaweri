-- MOTAWERI Supabase foundation: durable project/job state with tenant isolation.
-- Apply with: supabase db push
create extension if not exists pgcrypto;

create or replace function public.motaweri_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.motaweri_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  role text not null default 'REGULAR_CLIENT'
    check (role in ('OWNER','REGULAR_CLIENT','VIP_CLIENT')),
  free_trial_android_used boolean not null default false,
  free_trial_website_used boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A client cannot promote their own role or reset free trials.
create or replace function public.motaweri_protect_profile_privileges()
returns trigger language plpgsql as $$
begin
  if auth.role() <> 'service_role' then
    if new.role is distinct from old.role
      or new.free_trial_android_used is distinct from old.free_trial_android_used
      or new.free_trial_website_used is distinct from old.free_trial_website_used
      or new.id is distinct from old.id then
      raise exception 'Profile privileges can only be changed by the platform owner';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists motaweri_profiles_protect on public.motaweri_profiles;
create trigger motaweri_profiles_protect before update on public.motaweri_profiles
for each row execute function public.motaweri_protect_profile_privileges();

create or replace function public.motaweri_is_owner()
returns boolean language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.motaweri_profiles p
    where p.id = auth.uid() and p.role = 'OWNER'
  );
$$;

create table if not exists public.motaweri_projects (
  id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  description text not null default '',
  platform text not null check (platform in ('ANDROID','WEBSITE')),
  assigned_to_role text not null default 'REGULAR_CLIENT'
    check (assigned_to_role in ('OWNER','REGULAR_CLIENT','VIP_CLIENT')),
  current_job_id text,
  quote jsonb,
  versions jsonb not null default '[]'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.motaweri_protect_project_privileges()
returns trigger language plpgsql as $$
begin
  if auth.role() <> 'service_role' then
    if new.owner_id is distinct from old.owner_id
      or new.assigned_to_role is distinct from old.assigned_to_role
      or new.quote is distinct from old.quote
      or new.versions is distinct from old.versions
      or new.current_job_id is distinct from old.current_job_id then
      raise exception 'Project ownership, billing, and delivery state are owner-managed';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists motaweri_projects_protect on public.motaweri_projects;
create trigger motaweri_projects_protect before update on public.motaweri_projects
for each row execute function public.motaweri_protect_project_privileges();

create table if not exists public.motaweri_jobs (
  id text primary key,
  project_id text not null references public.motaweri_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'BUILD_QUEUED',
  progress_percent integer not null default 0 check (progress_percent between 0 and 100),
  current_step_message text not null default '',
  payload jsonb not null default '{}'::jsonb,
  checkpoints jsonb not null default '[]'::jsonb,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  worker_name text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.motaweri_projects
  drop constraint if exists motaweri_projects_current_job_fk;
alter table public.motaweri_projects
  add constraint motaweri_projects_current_job_fk
  foreign key (current_job_id) references public.motaweri_jobs(id)
  on delete set null deferrable initially deferred;

create index if not exists motaweri_projects_owner_updated
  on public.motaweri_projects(owner_id, updated_at desc);
create index if not exists motaweri_jobs_queue
  on public.motaweri_jobs(status, created_at)
  where status in ('BUILD_QUEUED','PAUSED');
create index if not exists motaweri_jobs_project_created
  on public.motaweri_jobs(project_id, created_at desc);

create table if not exists public.motaweri_messages (
  id text primary key,
  project_id text not null references public.motaweri_projects(id) on delete cascade,
  sender text not null check (sender in ('USER','BANJAR','OWNER','SYSTEM')),
  body text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists motaweri_messages_project_created
  on public.motaweri_messages(project_id, created_at);

create table if not exists public.motaweri_artifacts (
  id text primary key,
  project_id text not null references public.motaweri_projects(id) on delete cascade,
  job_id text references public.motaweri_jobs(id) on delete set null,
  kind text not null check (kind in ('SOURCE_ARCHIVE','APK','AAB','WEBSITE_DIST','BUILD_REPORT')),
  storage_path text not null,
  file_name text not null,
  size_bytes bigint not null default 0 check (size_bytes >= 0),
  sha256 text not null,
  verified boolean not null default false,
  signed boolean,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

drop trigger if exists motaweri_projects_updated on public.motaweri_projects;
create trigger motaweri_projects_updated before update on public.motaweri_projects
for each row execute function public.motaweri_touch_updated_at();
drop trigger if exists motaweri_jobs_updated on public.motaweri_jobs;
create trigger motaweri_jobs_updated before update on public.motaweri_jobs
for each row execute function public.motaweri_touch_updated_at();

-- Create a profile on signup. The initial role is always a regular client.
create or replace function public.motaweri_handle_new_user()
returns trigger language plpgsql security definer
set search_path = public
as $$
begin
  insert into public.motaweri_profiles(id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists motaweri_auth_user_created on auth.users;
create trigger motaweri_auth_user_created after insert on auth.users
for each row execute function public.motaweri_handle_new_user();

alter table public.motaweri_profiles enable row level security;
alter table public.motaweri_projects enable row level security;
alter table public.motaweri_jobs enable row level security;
alter table public.motaweri_messages enable row level security;
alter table public.motaweri_artifacts enable row level security;

drop policy if exists motaweri_profiles_read on public.motaweri_profiles;
create policy motaweri_profiles_read on public.motaweri_profiles
for select to authenticated using (id = auth.uid() or public.motaweri_is_owner());

drop policy if exists motaweri_profiles_update_self on public.motaweri_profiles;
create policy motaweri_profiles_update_self on public.motaweri_profiles
for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists motaweri_projects_read on public.motaweri_projects;
create policy motaweri_projects_read on public.motaweri_projects
for select to authenticated using (owner_id = auth.uid() or public.motaweri_is_owner());

drop policy if exists motaweri_projects_insert on public.motaweri_projects;
create policy motaweri_projects_insert on public.motaweri_projects
for insert to authenticated with check (owner_id = auth.uid());

drop policy if exists motaweri_projects_update on public.motaweri_projects;
create policy motaweri_projects_update on public.motaweri_projects
for update to authenticated using (owner_id = auth.uid() or public.motaweri_is_owner())
with check (owner_id = auth.uid() or public.motaweri_is_owner());

drop policy if exists motaweri_projects_delete on public.motaweri_projects;
create policy motaweri_projects_delete on public.motaweri_projects
for delete to authenticated using (owner_id = auth.uid() or public.motaweri_is_owner());

drop policy if exists motaweri_jobs_read on public.motaweri_jobs;
create policy motaweri_jobs_read on public.motaweri_jobs
for select to authenticated using (
  user_id = auth.uid() or public.motaweri_is_owner()
);
drop policy if exists motaweri_jobs_insert on public.motaweri_jobs;
create policy motaweri_jobs_insert on public.motaweri_jobs
for insert to authenticated with check (
  user_id = auth.uid()
  and exists (select 1 from public.motaweri_projects p
    where p.id = project_id and p.owner_id = auth.uid())
);
drop policy if exists motaweri_messages_read on public.motaweri_messages;
create policy motaweri_messages_read on public.motaweri_messages
for select to authenticated using (
  public.motaweri_is_owner() or exists (
    select 1 from public.motaweri_projects p
    where p.id = project_id and p.owner_id = auth.uid()
  )
);
drop policy if exists motaweri_messages_insert on public.motaweri_messages;
create policy motaweri_messages_insert on public.motaweri_messages
for insert to authenticated with check (
  (sender = 'OWNER' and public.motaweri_is_owner()) or
  (sender = 'USER' and exists (
    select 1 from public.motaweri_projects p
    where p.id = project_id and p.owner_id = auth.uid()
  ))
);

drop policy if exists motaweri_artifacts_read on public.motaweri_artifacts;
create policy motaweri_artifacts_read on public.motaweri_artifacts
for select to authenticated using (
  public.motaweri_is_owner() or exists (
    select 1 from public.motaweri_projects p
    where p.id = project_id and p.owner_id = auth.uid()
  )
);

-- Worker claim is atomic: concurrent workers cannot claim the same queued job.
create or replace function public.motaweri_claim_next_job(p_worker_name text)
returns table(job public.motaweri_jobs, lease_token text)
language plpgsql security definer
set search_path = public
as $$
declare
  claimed public.motaweri_jobs;
  raw_token text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required';
  end if;

  select * into claimed
  from public.motaweri_jobs
  where status = 'BUILD_QUEUED' and attempts < max_attempts
  order by created_at
  for update skip locked
  limit 1;

  if not found then return; end if;

  raw_token := encode(gen_random_bytes(32), 'hex');
  update public.motaweri_jobs
  set status = 'BUILDING',
      attempts = attempts + 1,
      worker_name = left(coalesce(p_worker_name, 'github-actions'), 80),
      lease_token_hash = encode(digest(raw_token, 'sha256'), 'hex'),
      lease_expires_at = now() + interval '30 minutes',
      current_step_message = 'تم استلام المهمة بواسطة عامل البناء'
  where id = claimed.id
  returning * into claimed;

  job := claimed;
  lease_token := raw_token;
  return next;
end;
$$;

create or replace function public.motaweri_renew_job_lease(p_job_id text, p_lease_token text)
returns boolean language plpgsql security definer
set search_path = public
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required';
  end if;
  update public.motaweri_jobs
  set lease_expires_at = now() + interval '30 minutes'
  where id = p_job_id
    and lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')
    and lease_expires_at > now()
    and status in ('BUILDING','TESTING');
  return found;
end;
$$;

revoke all on function public.motaweri_claim_next_job(text) from public, anon, authenticated;
grant execute on function public.motaweri_claim_next_job(text) to service_role;
revoke all on function public.motaweri_renew_job_lease(text,text) from public, anon, authenticated;
grant execute on function public.motaweri_renew_job_lease(text,text) to service_role;

-- No client-side writes to worker lease fields or artifact metadata: workers use service_role only.
grant select, insert, update, delete on public.motaweri_projects to authenticated;
grant select on public.motaweri_jobs to authenticated;
grant select, insert on public.motaweri_messages to authenticated;
grant select on public.motaweri_artifacts to authenticated;
grant select, update on public.motaweri_profiles to authenticated;
