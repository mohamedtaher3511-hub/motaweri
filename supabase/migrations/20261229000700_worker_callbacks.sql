-- Lease-checked worker callbacks for durable progress, completion, and retry.
create or replace function public.motaweri_update_job_progress(
  p_job_id text,
  p_lease_token text,
  p_status text,
  p_progress integer,
  p_message text,
  p_logs jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  safe_logs jsonb := case when jsonb_typeof(p_logs) = 'array' then p_logs else '[]'::jsonb end;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_status not in ('BUILDING','TESTING') or p_progress not between 0 and 100 then
    raise exception 'Invalid worker progress update' using errcode = '22023';
  end if;

  update public.motaweri_jobs
  set status = p_status,
      progress_percent = p_progress,
      current_step_message = left(coalesce(p_message, ''), 500),
      checkpoints = checkpoints || jsonb_build_array(jsonb_build_object(
        'at', now(),
        'status', p_status,
        'progress', p_progress,
        'message', left(coalesce(p_message, ''), 500),
        'logs', safe_logs
      ))
  where id = p_job_id
    and lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')
    and lease_expires_at > now()
    and status in ('BUILDING','TESTING');
  return found;
end;
$$;

create or replace function public.motaweri_complete_job(
  p_job_id text,
  p_lease_token text,
  p_test_report jsonb,
  p_logs jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if coalesce((p_test_report->>'passed')::boolean, false) is not true then
    raise exception 'A passing test report is required to complete a build' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.motaweri_artifacts a
    where a.job_id = p_job_id
      and a.verified = true
      and a.kind in ('APK','WEBSITE_DIST')
  ) then
    raise exception 'A verified platform artifact is required to complete a build' using errcode = '22023';
  end if;

  update public.motaweri_jobs
  set status = 'COMPLETED',
      progress_percent = 100,
      current_step_message = 'Build and verification completed',
      checkpoints = checkpoints || jsonb_build_array(jsonb_build_object(
        'at', now(), 'status', 'COMPLETED', 'logs',
        case when jsonb_typeof(p_logs) = 'array' then p_logs else '[]'::jsonb end
      )),
      payload = payload || jsonb_build_object('test_report', p_test_report),
      lease_token_hash = null,
      lease_expires_at = null,
      worker_name = null,
      last_error = null
  where id = p_job_id
    and lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')
    and lease_expires_at > now()
    and status in ('BUILDING','TESTING');
  return found;
end;
$$;

create or replace function public.motaweri_fail_job(
  p_job_id text,
  p_lease_token text,
  p_error text,
  p_retryable boolean,
  p_logs jsonb default '[]'::jsonb
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  final_status text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  update public.motaweri_jobs
  set status = case when p_retryable and attempts < max_attempts
    then 'BUILD_QUEUED' else 'FAILED' end,
      current_step_message = case when p_retryable and attempts < max_attempts
        then 'Build failed; queued for retry' else 'Build failed' end,
      last_error = left(coalesce(p_error, 'Build failed'), 1500),
      checkpoints = checkpoints || jsonb_build_array(jsonb_build_object(
        'at', now(), 'status', 'FAILED',
        'error', left(coalesce(p_error, 'Build failed'), 1500),
        'logs', case when jsonb_typeof(p_logs) = 'array' then p_logs else '[]'::jsonb end
      )),
      lease_token_hash = null,
      lease_expires_at = null,
      worker_name = null
  where id = p_job_id
    and lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')
    and lease_expires_at > now()
    and status in ('BUILDING','TESTING')
  returning status into final_status;

  return final_status;
end;
$$;

revoke all on function public.motaweri_update_job_progress(text,text,text,integer,text,jsonb) from public, anon, authenticated;
revoke all on function public.motaweri_complete_job(text,text,jsonb,jsonb) from public, anon, authenticated;
revoke all on function public.motaweri_fail_job(text,text,text,boolean,jsonb) from public, anon, authenticated;
grant execute on function public.motaweri_update_job_progress(text,text,text,integer,text,jsonb) to service_role;
grant execute on function public.motaweri_complete_job(text,text,jsonb,jsonb) to service_role;
grant execute on function public.motaweri_fail_job(text,text,text,boolean,jsonb) to service_role;
