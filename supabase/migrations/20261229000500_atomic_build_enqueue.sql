-- Atomic build enqueue: serialize requests per project and keep the project pointer consistent.
create or replace function public.motaweri_enqueue_build(
  p_job_id text,
  p_project_id text,
  p_user_id uuid,
  p_platform text,
  p_payload jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  target public.motaweri_projects;
  existing_status text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if coalesce(length(trim(p_job_id)), 0) = 0
    or coalesce(length(trim(p_project_id)), 0) = 0
    or p_user_id is null
    or p_platform not in ('ANDROID','WEBSITE') then
    raise exception 'Invalid build enqueue request' using errcode = '22023';
  end if;

  select * into target
  from public.motaweri_projects
  where id = p_project_id
  for update;

  if not found or target.owner_id <> p_user_id then
    raise exception 'Project not found' using errcode = 'P0002';
  end if;
  if target.platform <> p_platform then
    raise exception 'Platform does not match project' using errcode = '22023';
  end if;

  if target.current_job_id is not null then
    select status into existing_status
    from public.motaweri_jobs
    where id = target.current_job_id;
    if existing_status is not null
      and existing_status not in ('COMPLETED','FAILED','CANCELLED') then
      raise exception 'Project already has an active build' using errcode = '23505';
    end if;
  end if;

  insert into public.motaweri_jobs(
    id, project_id, user_id, status, payload
  ) values (
    p_job_id, p_project_id, p_user_id, 'BUILD_QUEUED', coalesce(p_payload, '{}'::jsonb)
  );

  update public.motaweri_projects
  set current_job_id = p_job_id
  where id = p_project_id;

  return p_job_id;
end;
$$;

revoke all on function public.motaweri_enqueue_build(text,text,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.motaweri_enqueue_build(text,text,uuid,text,jsonb) to service_role;
