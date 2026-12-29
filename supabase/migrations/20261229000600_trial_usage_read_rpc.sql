-- Expose only the caller's consumed free-trial platforms without granting
-- direct access to the private trial ledger.
create or replace function public.motaweri_get_trial_usage()
returns table(platform text)
language sql
stable
security definer
set search_path = public
as $$
  select usage.platform
  from public.motaweri_trial_usage usage
  where usage.user_id = auth.uid();
$$;

revoke all on function public.motaweri_get_trial_usage() from public, anon;
grant execute on function public.motaweri_get_trial_usage() to authenticated;
