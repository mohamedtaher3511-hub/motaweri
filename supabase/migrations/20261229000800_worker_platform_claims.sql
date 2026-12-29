-- Restrict queue claims to platforms actually supported by the requesting worker.
drop function if exists public.motaweri_claim_next_job(text);

create or replace function public.motaweri_claim_next_job(
  p_worker_name text,
  p_platforms text[] default array['ANDROID','WEBSITE']::text[]
)
returns table(job public.motaweri_jobs, lease_token text)
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed public.motaweri_jobs;
  raw_token text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required';
  end if;
  if p_platforms is null or cardinality(p_platforms) = 0
    or exists (select 1 from unnest(p_platforms) platform where platform not in ('ANDROID','WEBSITE')) then
    raise exception 'A valid worker platform capability list is required' using errcode = '22023';
  end if;

  select * into claimed
  from public.motaweri_jobs
  where status = 'BUILD_QUEUED'
    and attempts < max_attempts
    and payload->>'platform' = any(p_platforms)
  order by created_at
  for update skip locked
  limit 1;

  if not found then return; end if;

  raw_token := encode(gen_random_bytes(32), 'hex');
  update public.motaweri_jobs
  set status = 'BUILDING',
      attempts = attempts + 1,
      worker_name = left(coalesce(p_worker_name, 'supabase-worker'), 80),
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

revoke all on function public.motaweri_claim_next_job(text,text[]) from public, anon, authenticated;
grant execute on function public.motaweri_claim_next_job(text,text[]) to service_role;
