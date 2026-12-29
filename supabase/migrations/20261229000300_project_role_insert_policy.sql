-- Allow Supabase-authenticated users to create projects only under their
-- server-controlled profile role. This supports OWNER/VIP accounts without
-- letting a client choose or elevate its own role.
drop policy if exists motaweri_projects_insert on public.motaweri_projects;

create policy motaweri_projects_insert on public.motaweri_projects
for insert to authenticated
with check (
  owner_id = auth.uid()
  and assigned_to_role = (
    select p.role
    from public.motaweri_profiles p
    where p.id = auth.uid()
  )
  and current_job_id is null
  and quote is null
  and versions = '[]'::jsonb
);

-- Keep the client role source authoritative and fail closed when no profile exists.
