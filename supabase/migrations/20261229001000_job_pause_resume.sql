-- Safe queue controls: users can pause/resume queued jobs, but cannot
-- interrupt an active worker lease or alter build progress directly.
create or replace function public.motaweri_set_job_queue_state(
  p_job_id text,
  p_action text
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  current_status text;
  next_status text;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if p_action not in ('pause','resume') then
    raise exception 'Unsupported queue action' using errcode = '22023';
  end if;

  select j.status into current_status
  from public.motaweri_jobs j
  join public.motaweri_projects p on p.id = j.project_id
  where j.id = p_job_id
    and (p.owner_id = auth.uid() or public.motaweri_is_owner())
  for update of j;

  if current_status is null then
    raise exception 'Build job not found' using errcode = 'P0002';
  end if;

  if p_action = 'pause' then
    if current_status <> 'BUILD_QUEUED' then
      raise exception 'Only queued jobs can be paused; active builds cannot be interrupted safely' using errcode = '55000';
    end if;
    next_status := 'PAUSED';
  else
    if current_status <> 'PAUSED' then
      raise exception 'Only paused jobs can be resumed' using errcode = '55000';
    end if;
    next_status := 'BUILD_QUEUED';
  end if;

  update public.motaweri_jobs
  set status = next_status,
      current_step_message = case when next_status = 'PAUSED'
        then 'تم إيقاف المهمة مؤقتاً قبل بدء العامل'
        else 'أُعيدت المهمة إلى قائمة البناء' end
  where id = p_job_id;

  return next_status;
end;
$$;

revoke all on function public.motaweri_set_job_queue_state(text,text) from public, anon;
grant execute on function public.motaweri_set_job_queue_state(text,text) to authenticated;
