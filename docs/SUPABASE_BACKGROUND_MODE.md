# MOTAWERI — Supabase background mode

## Status

This branch adds the first database foundation only. It does **not** yet switch the running application to Supabase, dispatch GitHub Actions, or make BANJAR production-ready. The existing Express/file-backed server remains the active implementation until the adapter and worker integration are completed and tested.

## Target flow

1. Supabase Auth identifies the client.
2. Supabase Postgres stores profiles, projects, chat messages, build jobs, checkpoints, and artifact metadata.
3. A trusted Edge Function validates project ownership and creates a queued job.
4. The Edge Function dispatches a GitHub Actions workflow using a server-side GitHub token.
5. The workflow claims one job atomically, downloads its source archive from private Supabase Storage, runs the existing isolated builder, and uploads verified artifacts.
6. The workflow records progress and completion in Postgres. Closing the MOTAWERI app does not cancel the workflow.
7. Failed/expired jobs are re-queued up to the configured attempt limit; terminal failures remain visible to the user.

## Database foundation

Apply migrations with the Supabase CLI:

```sh
supabase link --project-ref YOUR_PROJECT_REF
supabase db push
```

The initial migration creates tenant-scoped tables: `motaweri_profiles`, `motaweri_projects`, `motaweri_jobs`, `motaweri_messages`, and `motaweri_artifacts`.

It enables row-level security, defaults new signups to `REGULAR_CLIENT`, protects role/trial and project ownership/billing fields from client edits, and adds an atomic worker-claim RPC. Worker-only operations must use the Supabase service role from trusted server/Edge Function/GitHub Actions environments.

## Required integration work before launch

- Replace the Express JSON-file store with a typed Supabase repository adapter while preserving the existing API contracts.
- Move source archives and build outputs to a private Storage bucket; issue short-lived signed download links only after ownership checks.
- Add authenticated Edge Functions for job enqueue, pause/resume, progress, artifact registration, and owner-only role/quote management.
- Add a GitHub Actions `workflow_dispatch` worker that claims jobs, validates lease tokens, builds Android/web artifacts in the existing isolated Docker builders, and writes progress/results.
- Add integration tests for RLS (client A cannot read client B), owner/VIP permissions, lease expiry/retry, artifact hashes, and disconnect/reconnect behavior.
- Keep Gemini and GitHub credentials server-side. Never put Supabase service-role keys, Gemini keys, or GitHub tokens in the browser bundle or APK.

## Free-tier and runtime limits

Supabase free resources and GitHub Actions minutes/storage have quotas and can change. GitHub-hosted runners execute a job after the app closes, but they are not a permanent 24/7 worker. Large Android builds may exceed available runner time/resources or free quotas. The app must show queued/running/paused/failed states honestly and must never claim a build is running unless a workflow run is confirmed.

## Secrets and configuration

Do not commit secrets. Configure them only in the corresponding provider's secret manager after the integration is implemented:
- Supabase Edge Function secrets: GitHub dispatch credential and repository identifier.
- GitHub Actions repository secrets: Supabase project URL and service-role key (server-side only).
- Supabase Edge Function secrets: Gemini API key, if code generation is performed in Edge Functions.

The public Supabase anon/publishable key may be used by the client only with correct RLS. The service-role key is never public.
