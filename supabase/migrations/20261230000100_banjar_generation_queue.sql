-- Durable, tenant-scoped BANJAR source-generation queue.
-- Generation is distinct from the existing isolated compile/build queue.
create table if not exists public.motaweri_generation_tasks (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.motaweri_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'GENERATION_QUEUED'
    check (status in ('GENERATION_QUEUED','GENERATING','SOURCE_READY','FAILED','CANCELLED')),
  payload jsonb not null default '{}'::jsonb,
  source_archive_path text,
  source_sha256 text,
  source_size_bytes bigint check (source_size_bytes is null or source_size_bytes >= 0),
  generation_metadata jsonb not null default '{}'::jsonb,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  worker_name text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint motaweri_generation_source_consistency check (
    (status = 'SOURCE_READY') =
    (source_archive_path is not null and source_sha256 is not null and source_size_bytes is not null)
  )
);

create index if not exists motaweri_generation_queue
  on public.motaweri_generation_tasks(status, created_at)
  where status in ('GENERATION_QUEUED','GENERATING');

create index if not exists motaweri_generation_project_created
  on public.motaweri_generation_tasks(project_id, created_at desc);

drop trigger if exists motaweri_generation_updated on public.motaweri_generation_tasks;
create trigger motaweri_generation_updated before update on public.motaweri_generation_tasks
for each row execute function public.motaweri_touch_updated_at();

alter table public.motaweri_generation_tasks enable row level security;
drop policy if exists motaweri_generation_read_own on public.motaweri_generation_tasks;
create policy motaweri_generation_read_own on public.motaweri_generation_tasks
for select to authenticated using (
  user_id = auth.uid() or public.motaweri_is_owner()
);
revoke all on public.motaweri_generation_tasks from public, anon, authenticated;
grant select on public.motaweri_generation_tasks to authenticated;
grant select, insert, update, delete on public.motaweri_generation_tasks to service_role;

-- Authenticated enqueue derives the user, PRD, project platform and VIP approval
-- from trusted database rows; callers cannot supply privileged task payload fields.
create or replace function public.motaweri_enqueue_generation(p_project_id text)
returns uuid
language plpgsql security definer
set search_path = public
as $$
declare
  caller_id uuid := auth.uid();
  target public.motaweri_projects;
  approved_spec public.motaweri_project_specs;
  existing_task public.motaweri_generation_tasks;
  task_id uuid;
begin
  if caller_id is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  select * into target
  from public.motaweri_projects
  where id = p_project_id and owner_id = caller_id
  for update;

  if not found then
    raise exception 'Project not found' using errcode = 'P0002';
  end if;

  if target.assigned_to_role = 'VIP_CLIENT'
    and coalesce(target.quote->>'approved', 'false') <> 'true' then
    raise exception 'Owner-issued VIP quote approval is required before source generation' using errcode = '42501';
  end if;

  select * into approved_spec
  from public.motaweri_project_specs
  where project_id = p_project_id and user_id = caller_id and status = 'APPROVED';

  if not found then
    raise exception 'BANJAR PRD approval is required before source generation' using errcode = '55000';
  end if;

  select * into existing_task
  from public.motaweri_generation_tasks
  where project_id = p_project_id
    and status in ('GENERATION_QUEUED','GENERATING','SOURCE_READY')
  order by created_at desc
  limit 1
  for update;

  if found then
    -- Return the existing durable task so the Edge Function can retry a lost
    -- GitHub dispatch without creating duplicate generation work.
    if existing_task.status = 'SOURCE_READY'
      or existing_task.status = 'GENERATION_QUEUED'
      or (existing_task.status = 'GENERATING'
        and (existing_task.lease_expires_at is null or existing_task.lease_expires_at <= now())) then
      return existing_task.id;
    end if;
    raise exception 'Project already has an active generation task' using errcode = '23505';
  end if;

  task_id := gen_random_uuid();
  insert into public.motaweri_generation_tasks(id, project_id, user_id, payload)
  values (
    task_id,
    p_project_id,
    caller_id,
    jsonb_build_object(
      'platform', target.platform,
      'spec', approved_spec.spec,
      'answers', approved_spec.answers
    )
  );
  return task_id;
end;
$$;

-- Claim is atomic and leases are stored only as SHA-256 hashes.
create or replace function public.motaweri_claim_generation_task(p_worker_name text)
returns table(task public.motaweri_generation_tasks, lease_token text)
language plpgsql security definer
set search_path = public
as $$
declare
  claimed public.motaweri_generation_tasks;
  raw_token text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  -- Recover expired leases before selecting new work. Exhausted tasks become terminal.
  update public.motaweri_generation_tasks
  set status = case when attempts < max_attempts then 'GENERATION_QUEUED' else 'FAILED' end,
      lease_token_hash = null,
      lease_expires_at = null,
      last_error = coalesce(last_error, 'Generation worker lease expired')
  where status = 'GENERATING' and (lease_expires_at is null or lease_expires_at <= now());

  select * into claimed
  from public.motaweri_generation_tasks
  where status = 'GENERATION_QUEUED' and attempts < max_attempts
  order by created_at
  for update skip locked
  limit 1;

  if not found then return; end if;

  raw_token := encode(gen_random_bytes(32), 'hex');
  update public.motaweri_generation_tasks
  set status = 'GENERATING',
      attempts = attempts + 1,
      worker_name = left(coalesce(p_worker_name, 'github-actions-banjar'), 80),
      lease_token_hash = encode(digest(raw_token, 'sha256'), 'hex'),
      lease_expires_at = now() + interval '30 minutes',
      last_error = null
  where id = claimed.id
  returning * into claimed;

  task := claimed;
  lease_token := raw_token;
  return next;
end;
$$;

create or replace function public.motaweri_renew_generation_lease(p_task_id uuid, p_lease_token text)
returns boolean language plpgsql security definer
set search_path = public
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  update public.motaweri_generation_tasks
  set lease_expires_at = now() + interval '30 minutes'
  where id = p_task_id
    and status = 'GENERATING'
    and lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')
    and lease_expires_at > now();
  return found;
end;
$$;

create or replace function public.motaweri_complete_generation(
  p_task_id uuid,
  p_lease_token text,
  p_archive_path text,
  p_sha256 text,
  p_size_bytes bigint,
  p_metadata jsonb default '{}'::jsonb
)
returns boolean language plpgsql security definer
set search_path = public
as $$
declare
  task_row public.motaweri_generation_tasks;
  expected_prefix text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  select * into task_row from public.motaweri_generation_tasks
  where id = p_task_id for update;
  if not found then return false; end if;

  expected_prefix := task_row.user_id::text || '/' || task_row.project_id || '/' || task_row.id::text || '/';
  if task_row.status <> 'GENERATING'
    or task_row.lease_expires_at is null or task_row.lease_expires_at <= now()
    or task_row.lease_token_hash <> encode(digest(p_lease_token, 'sha256'), 'hex') then
    return false;
  end if;
  if p_archive_path is null
    or p_archive_path <> expected_prefix || 'source.tar.gz'
    or p_sha256 is null
    or p_sha256 !~ '^[a-f0-9]{64}
    or p_size_bytes > 52428800 then
    raise exception 'Invalid generated source archive metadata' using errcode = '22023';
  end if;

  update public.motaweri_generation_tasks
  set status = 'SOURCE_READY',
      source_archive_path = p_archive_path,
      source_sha256 = p_sha256,
      source_size_bytes = p_size_bytes,
      generation_metadata = coalesce(p_metadata, '{}'::jsonb),
      lease_token_hash = null,
      lease_expires_at = null,
      last_error = null
  where id = p_task_id;
  return true;
end;
$$;

create or replace function public.motaweri_fail_generation(
  p_task_id uuid,
  p_lease_token text,
  p_error text,
  p_retryable boolean default true
)
returns text language plpgsql security definer
set search_path = public
as $$
declare
  task_row public.motaweri_generation_tasks;
  next_status text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  select * into task_row from public.motaweri_generation_tasks
  where id = p_task_id for update;
  if not found then return 'NOT_FOUND'; end if;
  if task_row.status <> 'GENERATING'
    or task_row.lease_expires_at is null or task_row.lease_expires_at <= now()
    or task_row.lease_token_hash <> encode(digest(p_lease_token, 'sha256'), 'hex') then
    return 'LEASE_LOST';
  end if;

  next_status := case
    when p_retryable and task_row.attempts < task_row.max_attempts then 'GENERATION_QUEUED'
    else 'FAILED'
  end;
  update public.motaweri_generation_tasks
  set status = next_status,
      last_error = left(coalesce(p_error, 'BANJAR generation failed'), 2000),
      lease_token_hash = null,
      lease_expires_at = null
  where id = p_task_id;
  return next_status;
end;
$$;

alter table public.motaweri_generation_tasks
  add column if not exists build_job_id text references public.motaweri_jobs(id) on delete set null;

-- Idempotently hand a verified source archive to the existing isolated build queue.
create or replace function public.motaweri_enqueue_build_from_generation(p_task_id uuid)
returns text language plpgsql security definer
set search_path = public
as $
declare
  task_row public.motaweri_generation_tasks;
  target public.motaweri_projects;
  existing_build_status text;
  new_job_id text;
  result_job_id text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  select * into task_row
  from public.motaweri_generation_tasks
  where id = p_task_id
  for update;
  if not found or task_row.status <> 'SOURCE_READY'
    or task_row.source_archive_path is null
    or task_row.source_sha256 is null then
    raise exception 'Verified BANJAR source is not ready' using errcode = '55000';
  end if;
  select * into target
  from public.motaweri_projects
  where id = task_row.project_id
  for update;
  if not found or target.owner_id <> task_row.user_id
    or target.platform <> task_row.payload->>'platform' then
    raise exception 'Project ownership or platform changed before build handoff' using errcode = 'P0002';
  end if;
  if target.assigned_to_role = 'VIP_CLIENT'
    and coalesce(target.quote->>'approved', 'false') <> 'true' then
    raise exception 'VIP quote approval is required before build handoff' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.motaweri_project_specs s
    where s.project_id = task_row.project_id
      and s.user_id = task_row.user_id
      and s.status = 'APPROVED'
  ) then
    raise exception 'Approved BANJAR PRD is required' using errcode = '55000';
  end if;

  if task_row.build_job_id is not null then
    select status into existing_build_status
    from public.motaweri_jobs where id = task_row.build_job_id;
    if existing_build_status is not null
      and existing_build_status not in ('FAILED','CANCELLED') then
      return task_row.build_job_id;
    end if;
  end if;

  new_job_id := gen_random_uuid()::text;
  result_job_id := public.motaweri_enqueue_build(
    new_job_id,
    task_row.project_id,
    task_row.user_id,
    task_row.payload->>'platform',
    jsonb_build_object(
      'platform', task_row.payload->>'platform',
      'source_archive_path', task_row.source_archive_path,
      'source_sha256', task_row.source_sha256
    )
  );
  update public.motaweri_generation_tasks
  set build_job_id = result_job_id
  where id = p_task_id;
  return result_job_id;
end;
$;

revoke all on function public.motaweri_enqueue_generation(text) from public, anon;
grant execute on function public.motaweri_enqueue_generation(text) to authenticated;
revoke all on function public.motaweri_claim_generation_task(text) from public, anon, authenticated;
grant execute on function public.motaweri_claim_generation_task(text) to service_role;
revoke all on function public.motaweri_renew_generation_lease(uuid,text) from public, anon, authenticated;
grant execute on function public.motaweri_renew_generation_lease(uuid,text) to service_role;
revoke all on function public.motaweri_complete_generation(uuid,text,text,text,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.motaweri_complete_generation(uuid,text,text,text,bigint,jsonb) to service_role;
revoke all on function public.motaweri_fail_generation(uuid,text,text,boolean) from public, anon, authenticated;
grant execute on function public.motaweri_fail_generation(uuid,text,text,boolean) to service_role;

revoke all on function public.motaweri_enqueue_build_from_generation(uuid) from public, anon, authenticated;
grant execute on function public.motaweri_enqueue_build_from_generation(uuid) to service_role;

    or p_size_bytes is null
    or p_size_bytes <= 0
    or p_size_bytes > 52428800 then
    raise exception 'Invalid generated source archive metadata' using errcode = '22023';
  end if;

  update public.motaweri_generation_tasks
  set status = 'SOURCE_READY',
      source_archive_path = p_archive_path,
      source_sha256 = p_sha256,
      source_size_bytes = p_size_bytes,
      generation_metadata = coalesce(p_metadata, '{}'::jsonb),
      lease_token_hash = null,
      lease_expires_at = null,
      last_error = null
  where id = p_task_id;
  return true;
end;
$$;

create or replace function public.motaweri_fail_generation(
  p_task_id uuid,
  p_lease_token text,
  p_error text,
  p_retryable boolean default true
)
returns text language plpgsql security definer
set search_path = public
as $$
declare
  task_row public.motaweri_generation_tasks;
  next_status text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  select * into task_row from public.motaweri_generation_tasks
  where id = p_task_id for update;
  if not found then return 'NOT_FOUND'; end if;
  if task_row.status <> 'GENERATING'
    or task_row.lease_expires_at is null or task_row.lease_expires_at <= now()
    or task_row.lease_token_hash <> encode(digest(p_lease_token, 'sha256'), 'hex') then
    return 'LEASE_LOST';
  end if;

  next_status := case
    when p_retryable and task_row.attempts < task_row.max_attempts then 'GENERATION_QUEUED'
    else 'FAILED'
  end;
  update public.motaweri_generation_tasks
  set status = next_status,
      last_error = left(coalesce(p_error, 'BANJAR generation failed'), 2000),
      lease_token_hash = null,
      lease_expires_at = null
  where id = p_task_id;
  return next_status;
end;
$$;

alter table public.motaweri_generation_tasks
  add column if not exists build_job_id text references public.motaweri_jobs(id) on delete set null;

-- Idempotently hand a verified source archive to the existing isolated build queue.
create or replace function public.motaweri_enqueue_build_from_generation(p_task_id uuid)
returns text language plpgsql security definer
set search_path = public
as $
declare
  task_row public.motaweri_generation_tasks;
  new_job_id text;
  result_job_id text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  select * into task_row
  from public.motaweri_generation_tasks
  where id = p_task_id
  for update;
  if not found or task_row.status <> 'SOURCE_READY'
    or task_row.source_archive_path is null
    or task_row.source_sha256 is null then
    raise exception 'Verified BANJAR source is not ready' using errcode = '55000';
  end if;
  if task_row.build_job_id is not null then
    return task_row.build_job_id;
  end if;
  if not exists (
    select 1 from public.motaweri_project_specs s
    where s.project_id = task_row.project_id
      and s.user_id = task_row.user_id
      and s.status = 'APPROVED'
  ) then
    raise exception 'Approved BANJAR PRD is required' using errcode = '55000';
  end if;

  new_job_id := gen_random_uuid()::text;
  result_job_id := public.motaweri_enqueue_build(
    new_job_id,
    task_row.project_id,
    task_row.user_id,
    task_row.payload->>'platform',
    jsonb_build_object(
      'platform', task_row.payload->>'platform',
      'source_archive_path', task_row.source_archive_path,
      'source_sha256', task_row.source_sha256
    )
  );
  update public.motaweri_generation_tasks
  set build_job_id = result_job_id
  where id = p_task_id;
  return result_job_id;
end;
$;

revoke all on function public.motaweri_enqueue_generation(text) from public, anon;
grant execute on function public.motaweri_enqueue_generation(text) to authenticated;
revoke all on function public.motaweri_claim_generation_task(text) from public, anon, authenticated;
grant execute on function public.motaweri_claim_generation_task(text) to service_role;
revoke all on function public.motaweri_renew_generation_lease(uuid,text) from public, anon, authenticated;
grant execute on function public.motaweri_renew_generation_lease(uuid,text) to service_role;
revoke all on function public.motaweri_complete_generation(uuid,text,text,text,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.motaweri_complete_generation(uuid,text,text,text,bigint,jsonb) to service_role;
revoke all on function public.motaweri_fail_generation(uuid,text,text,boolean) from public, anon, authenticated;
grant execute on function public.motaweri_fail_generation(uuid,text,text,boolean) to service_role;

revoke all on function public.motaweri_enqueue_build_from_generation(uuid) from public, anon, authenticated;
grant execute on function public.motaweri_enqueue_build_from_generation(uuid) to service_role;
