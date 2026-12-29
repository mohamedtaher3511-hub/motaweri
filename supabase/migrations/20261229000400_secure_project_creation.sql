-- Trusted project creation: enforce free-trial limits atomically and derive
-- privilege/billing fields from the authenticated profile, never request data.
create table if not exists public.motaweri_trial_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ANDROID','WEBSITE')),
  project_id text not null unique references public.motaweri_projects(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, platform)
);

alter table public.motaweri_trial_usage enable row level security;
revoke all on public.motaweri_trial_usage from public, anon, authenticated;

create or replace function public.motaweri_create_project(
  p_title text,
  p_description text,
  p_platform text
)
returns public.motaweri_projects
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_id uuid := auth.uid();
  caller_role text;
  new_project public.motaweri_projects;
  new_project_id text;
  project_quote jsonb;
begin
  if caller_id is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if length(trim(coalesce(p_title, ''))) not between 1 and 120
    or length(trim(coalesce(p_description, ''))) not between 1 and 10000 then
    raise exception 'A valid title and description are required' using errcode = '22023';
  end if;
  if p_platform is null or p_platform not in ('ANDROID', 'WEBSITE') then
    raise exception 'Unsupported project platform' using errcode = '22023';
  end if;

  select role into caller_role
  from public.motaweri_profiles
  where id = caller_id;
  if caller_role is null then
    raise exception 'Account profile is not provisioned' using errcode = 'P0002';
  end if;

  new_project_id := 'proj_' || replace(gen_random_uuid()::text, '-', '');
  if caller_role = 'VIP_CLIENT' then
    project_quote := jsonb_build_object(
      'amountUsd', case when p_platform = 'ANDROID' then 150 else 80 end,
      'approved', false,
      'featuresSummary', 'Custom development; owner approval required'
    );
  else
    project_quote := jsonb_build_object(
      'amountUsd', 0,
      'approved', true,
      'featuresSummary', case when caller_role = 'OWNER'
        then 'Owner project' else 'Free trial project' end
    );
  end if;

  insert into public.motaweri_projects(
    id, owner_id, title, description, platform, assigned_to_role, quote
  ) values (
    new_project_id, caller_id, trim(p_title), trim(p_description),
    p_platform, caller_role, project_quote
  ) returning * into new_project;

  if caller_role = 'REGULAR_CLIENT' then
    insert into public.motaweri_trial_usage(user_id, platform, project_id)
    values (caller_id, p_platform, new_project_id)
    on conflict (user_id, platform) do nothing;
    if not found then
      raise exception 'Free trial already used for this platform' using errcode = '23505';
    end if;
  end if;

  return new_project;
end;
$$;

revoke all on function public.motaweri_create_project(text, text, text) from public, anon;
grant execute on function public.motaweri_create_project(text, text, text) to authenticated;
