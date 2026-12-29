-- Security hardening and private source/artifact storage for the Supabase queue.
-- This migration is safe to re-apply.

drop policy if exists motaweri_projects_insert on public.motaweri_projects;
create policy motaweri_projects_insert on public.motaweri_projects
for insert to authenticated
with check (
  owner_id = auth.uid()
  and assigned_to_role = 'REGULAR_CLIENT'
  and current_job_id is null
  and quote is null
  and versions = '[]'::jsonb
);

-- Jobs are created and updated only by trusted server-side functions/workers.
revoke insert, update, delete on public.motaweri_jobs from authenticated;
revoke insert, update, delete on public.motaweri_artifacts from authenticated;
revoke update, delete on public.motaweri_messages from authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'motaweri-private',
  'motaweri-private',
  false,
  524288000,
  array['application/gzip','application/octet-stream','application/zip']
)
on conflict (id) do update set public = false;

drop policy if exists motaweri_private_read_own on storage.objects;
create policy motaweri_private_read_own on storage.objects
for select to authenticated
using (
  bucket_id = 'motaweri-private'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists motaweri_private_upload_own on storage.objects;
create policy motaweri_private_upload_own on storage.objects
for insert to authenticated
with check (
  bucket_id = 'motaweri-private'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists motaweri_private_update_own on storage.objects;
create policy motaweri_private_update_own on storage.objects
for update to authenticated
using (
  bucket_id = 'motaweri-private'
  and (storage.foldername(name))[1] = auth.uid()::text
)
with check (
  bucket_id = 'motaweri-private'
  and (storage.foldername(name))[1] = auth.uid()::text
);

-- A scheduled trusted worker may call this to return expired leases to the queue.
create or replace function public.motaweri_requeue_expired_jobs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  changed_count integer;
begin
  if auth.role() <> 'service_role' then
    raise exception 'service role required';
  end if;

  update public.motaweri_jobs
  set status = case when attempts < max_attempts then 'BUILD_QUEUED' else 'FAILED' end,
      lease_token_hash = null,
      lease_expires_at = null,
      worker_name = null,
      last_error = 'Worker lease expired before completion'
  where status in ('BUILDING','TESTING')
    and lease_expires_at is not null
    and lease_expires_at <= now();

  get diagnostics changed_count = row_count;
  return changed_count;
end;
$$;

revoke all on function public.motaweri_requeue_expired_jobs() from public, anon, authenticated;
grant execute on function public.motaweri_requeue_expired_jobs() to service_role;
