-- Durable BANJAR PRD lifecycle. Clients may read their own spec but cannot
-- write or approve it by editing database rows; trusted API routes do that.
create table if not exists public.motaweri_project_specs (
  project_id text primary key references public.motaweri_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  answers jsonb not null default '{}'::jsonb,
  spec jsonb not null,
  status text not null default 'PRD_READY'
    check (status in ('PRD_READY','APPROVED')),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint motaweri_project_specs_approval_consistency
    check ((status = 'APPROVED') = (approved_at is not null))
);

alter table public.motaweri_project_specs enable row level security;
drop policy if exists motaweri_project_specs_read_own on public.motaweri_project_specs;
create policy motaweri_project_specs_read_own on public.motaweri_project_specs
for select to authenticated using (
  user_id = auth.uid() or public.motaweri_is_owner()
);
revoke all on public.motaweri_project_specs from public, anon, authenticated;
grant select on public.motaweri_project_specs to authenticated;
grant select, insert, update, delete on public.motaweri_project_specs to service_role;
