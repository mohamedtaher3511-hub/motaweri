# MOTAWERI — Supabase background mode

## Status

This branch contains the Supabase schema and security migrations, authenticated project/build Edge Functions, a GitHub-hosted queue worker workflow, and a Supabase-authenticated workspace. The workspace can create projects and persist chat; chat now invokes BANJAR's consultation-question generator and stores its response through a server-only service-role writer. This is a partial integration, not a production launch: the migrations have not been applied to a live Supabase project in this task, the answer-to-PRD/approval and source-upload flow is incomplete, and legacy identity/data migration remains outstanding. The legacy file-backed API remains alongside the Supabase `/api/v2` routes.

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

It enables row-level security, defaults new signups to `REGULAR_CLIENT`, protects role/trial and project ownership/billing fields from client edits, and adds an atomic worker-claim RPC. Migration `20261229000400_secure_project_creation.sql` adds `motaweri_create_project`, which derives the role from the authenticated profile, leaves VIP quotes empty until the owner completes consultation, and atomically enforces one free Android project and one free website per regular client. The `create-project` Edge Function validates the Supabase JWT and calls this RPC without exposing the service-role key. Migration `20261229000600_trial_usage_read_rpc.sql` exposes only the signed-in user's consumed trial platforms, without granting direct reads of the private trial ledger. Migration `20261229000700_worker_callbacks.sql` adds service-role-only, lease-checked progress, completion, and failure RPCs; completion is rejected unless tests pass and a verified APK or website artifact exists. Migration `20261229000800_worker_platform_claims.sql` restricts each worker's claims to the Android/website platforms its Docker capabilities report. Migration `20261229000500_atomic_build_enqueue.sql` adds a service-role-only RPC that locks each project while queueing, preventing duplicate concurrent active builds. The enqueue Edge Function now uses this RPC and restricts browser CORS to `MOTAWERI_ALLOWED_ORIGIN`. Set `MOTAWERI_ALLOWED_ORIGIN` to the exact deployed frontend origin for browser CORS.

## Supabase frontend authentication

When both `SUPABASE_URL` and `SUPABASE_ANON_KEY` are configured on the API server, the app serves the Supabase workspace instead of silently selecting a legacy demo account. The browser obtains only the public URL and anon key from `/api/v2/auth/config`, signs users in through Supabase Auth, and sends the resulting access token to the server's `/api/v2` identity, project, and message endpoints. New accounts receive the database trigger's default `REGULAR_CLIENT` profile; users cannot select or promote their own role. The OWNER role must be provisioned by a trusted administrator outside the signup flow.

The Supabase workspace supports signup/sign-in, project listing and creation, and persisted project messages. Project chat now invokes BANJAR's consultation-question generator on the server and stores the reply as a BANJAR message using `SUPABASE_SERVICE_ROLE_KEY`; the key is never returned by `/api/v2/auth/config` or sent to the browser. If this server secret is absent, chat returns an explicit 503 before saving the user's message. The consultation response records whether it came from a configured AI provider or the clearly labelled fallback template. This is consultation only: answer-to-PRD generation, client PRD approval, source archive upload, and automatic build enqueue are not yet connected to this workspace. Legacy accounts and old file-backed projects are not migrated; keep legacy data intact until a verified account-linking procedure is implemented.

## Supabase worker runtime

The existing isolated Docker builder can now use the Supabase queue backend. Start it in an environment that has Docker and the Android/website builder images available:

```sh
MOTAWERI_WORKER_BACKEND=supabase \
SUPABASE_URL=https://YOUR_PROJECT.supabase.co \
SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVER_ONLY_SERVICE_ROLE_KEY \
npm run worker
```

Keep `SUPABASE_SERVICE_ROLE_KEY` only in the worker's server-side secret environment. Never put it in Vite variables, browser code, an APK, or a client-visible configuration file. The worker can claim only platforms reported by its Docker capability detection. It verifies source archive hashes, uploads artifacts to the private bucket, reads them back to verify SHA-256, and uses lease-checked database RPCs for progress and completion.

The queue survives app closure and network disconnection because its state is in Postgres. The enqueue Edge Function can dispatch the new `.github/workflows/supabase-build-worker.yml` workflow through GitHub's `repository_dispatch` API. Configure the Supabase Edge Function secrets `MOTAWERI_GITHUB_TOKEN` (a token with repository Contents: write permission), `MOTAWERI_GITHUB_REPOSITORY` (`owner/repo`), and `MOTAWERI_ALLOWED_ORIGIN` (the exact frontend origin). Configure the GitHub Actions repository secrets `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`. The service-role key is used only inside the ephemeral worker stack and must never be exposed to clients.

The hosted worker runs until the durable queue is idle or the GitHub Actions job reaches its six-hour limit. It can continue after the MOTAWERI app closes or the user's device disconnects, but it is not an always-on machine. Availability and cost depend on the repository's GitHub Actions quota and runner eligibility; no paid cloud host is required by this workflow, but usage beyond included limits is not guaranteed to be free.

## Required integration work before launch

- Migrate identity first: the current Express app uses custom `UserAccount` IDs and `SESSION_SECRET` tokens, while Supabase tables require `auth.users` UUIDs and Supabase JWTs. Define and test an explicit account-link/migration path before routing existing users to Supabase; do not silently create duplicate accounts or reset owner/VIP roles.
- Replace the Express JSON-file store with a typed Supabase repository adapter while preserving the existing API contracts.
- Move source archives and build outputs to a private Storage bucket; issue short-lived signed download links only after ownership checks.
- Add authenticated endpoints for consultation answers, PRD generation and approval, pause/resume, progress, artifact registration, and owner-only role/quote management. The source-archive upload UI and automatic build enqueue are still pending.
- Add a GitHub Actions `workflow_dispatch` worker that claims jobs, validates lease tokens, builds Android/web artifacts in the existing isolated Docker builders, and writes progress/results.
- Add integration tests against a real Supabase project for RLS (client A cannot read client B), owner/VIP permissions, one-time trial enforcement under concurrent requests, lease expiry/retry, artifact hashes, and disconnect/reconnect behavior. The current `test:supabase` suite is static source validation, not a live database test.
- Keep Gemini and GitHub credentials server-side. Never put Supabase service-role keys, Gemini keys, or GitHub tokens in the browser bundle or APK.

## Free-tier and runtime limits

Supabase free resources and GitHub Actions minutes/storage have quotas and can change. GitHub-hosted runners execute a job after the app closes, but they are not a permanent 24/7 worker. Large Android builds may exceed available runner time/resources or free quotas. The app must show queued/running/paused/failed states honestly and must never claim a build is running unless a workflow run is confirmed.

## Secrets and configuration

Do not commit secrets. Configure them only in the corresponding provider's secret manager after the integration is implemented:
- MOTAWERI API server secrets: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` (the service-role key is required for trusted BANJAR message persistence and must remain server-side only).
- Supabase Edge Function secrets: GitHub dispatch credential and repository identifier.
- GitHub Actions repository secrets: Supabase project URL, anon key, and service-role key (worker-only, server-side).
- Supabase Edge Function secrets: Gemini API key, if code generation is performed in Edge Functions.

The public Supabase anon/publishable key may be used by the client only with correct RLS. The service-role key is never public.
