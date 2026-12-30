# BANJAR generation on the Supabase-backed background queue

## Goal

Move the long-running source-generation stage out of the Express request process while keeping
Supabase as the durable system of record and GitHub Actions as the ephemeral compute runner.
The existing build worker remains responsible only for compiling a verified source archive.

## Current verified behavior

- `BanjarAgent.generateFiles()` calls the configured AI provider, validates relative paths,
  rejects detected secrets, and supplements missing structural files from an explicit fallback.
- `BanjarAgent.runAutonomousJob()` currently persists files and creates a tar.gz through the
  filesystem-backed `Store` and `BuildEngine`.
- `motaweri_project_specs` stores the approved PRD and consultation answers.
- `enqueue-build` accepts only a private Storage archive, verifies its SHA-256, checks project
  ownership, VIP quote approval, and approved PRD, then inserts a durable build job and dispatches
  `motaweri-build-queued`.
- `supabase-build-worker.yml` starts the existing isolated Docker build stack. It does not generate
  source files.

## Required two-stage job contract

1. An authenticated user requests generation for a project. The server verifies project ownership,
   platform consistency, PRD approval, and VIP quote approval.
2. A durable generation task is inserted idempotently. Its state is independent from build-job state:
   `GENERATION_QUEUED -> GENERATING -> SOURCE_READY` or `FAILED`, with bounded retries and a
   lease token stored as a hash.
3. GitHub Actions receives a `motaweri-generation-queued` repository dispatch and starts a
   short-lived generation runner. The runner reads only the task it has atomically claimed.
4. The runner invokes the existing BANJAR source-generation/validation logic in a Node environment.
   The Gemini key is read only from a GitHub Actions secret for source generation and is never
   placed in generated files, logs, browser configuration, or task payloads.
5. The runner packages validated files, computes SHA-256 from the exact archive bytes, and uploads
   the archive to the private `motaweri-private` bucket under
   `<user-id>/<project-id>/<generation-id>/source.tar.gz`.
6. The runner records source metadata and marks the generation task `SOURCE_READY`. Only then may
   the trusted server enqueue the existing build job with the archive path and digest.
7. The existing build worker downloads the private archive, verifies the digest again, extracts it
   safely, and runs the Android or website build. Build completion remains contingent on verified
   artifacts and test reports.

## Security and correctness invariants

- Browser clients never receive the service-role key, Gemini key, GitHub token, or worker lease token.
- Client requests cannot set owner role, VIP quote approval, PRD approval, task status, archive path,
  or artifact verification fields.
- Service-role operations are server-side only. RLS continues to isolate profiles, projects,
  messages, jobs, specs, and artifacts by owner.
- Generation and build are separate states. A successful source-generation task is not a successful
  APK/AAB build or website deployment.
- No fake download URL is returned. Download links are short-lived signed URLs for verified objects.
- Generation retries must be idempotent and must not overwrite an existing verified source archive.
- Dispatch failure leaves a durable queued task that can be retried; it must not silently mark work
  as running or completed.
- The owner pause/resume control must be enforced by trusted state transitions, not only UI state.

## Implementation sequence

1. Add the generation-task schema, RLS/grants, atomic claim/heartbeat/complete/fail RPCs, and tests.
2. Add an authenticated Edge Function to enqueue generation after server-side project, PRD, and
   VIP checks, then dispatch the generation workflow.
3. Add a Node generation runner that reuses BANJAR's existing schemas, provider adapter, path
   validation, secret scan, fallback metadata, and source checks without importing the filesystem
   singleton store as a source of truth.
4. Upload and verify the source archive in private Storage, then create the existing build queue
   entry through a trusted server-side operation.
5. Add CI coverage for RLS boundaries, duplicate requests, expired leases, dispatch retries,
   archive digest mismatch, unsafe paths, secret rejection, and the complete generation-to-build
   handoff.
6. The Supabase workspace frontend now uses Edge Functions for chat consultation, VIP quote
   issue/approval, PRD generation/approval, source-generation enqueue, queue controls, and private
   artifact downloads. The older Express API routes remain for compatibility but are no longer
   called by `SupabaseWorkspace`.

## Explicit non-goals

- Do not replace the isolated Docker build worker.
- Do not claim that GitHub Actions is an always-on server; it is an on-demand runner subject to
  account quotas and platform limits.
- Do not deploy or change the Supabase project as part of CI.
- Do not merge this branch into `main` without owner approval.

## Supabase workspace actions

- `workspace-read` exposes public browser configuration and tenant-scoped reads after validating
  the caller's Supabase JWT.
- `workspace-action` validates the caller JWT and project visibility before any action. It handles
  consultation messages, owner-issued VIP quotes, VIP quote approval, PRD generation/approval,
  queued-job pause/resume, and short-lived signed links for verified artifacts.
- Gemini requests for consultation and PRD generation use the server-side `GEMINI_API_KEY`
  Supabase Edge Function secret. No API key is returned to the browser. PRD generation fails
  explicitly rather than saving a fabricated fallback if Gemini is unavailable or returns invalid
  structured data.
- The frontend no longer calls the legacy `/api/v2/projects/*` Express routes for these actions.
- The manual and GitHub Actions Supabase deployment paths configure the Gemini Edge Function
  secret. Production deployment still requires a real allowed website origin and the user's
  explicit approval.
