import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const initial = read("supabase/migrations/20261229000100_initial_core.sql");
const hardening = read("supabase/migrations/20261229000200_queue_security_storage.sql");
const rolePolicy = read("supabase/migrations/20261229000300_project_role_insert_policy.sql");
const projectCreation = read("supabase/migrations/20261229000400_secure_project_creation.sql");
const atomicEnqueue = read("supabase/migrations/20261229000500_atomic_build_enqueue.sql");
const trialRead = read("supabase/migrations/20261229000600_trial_usage_read_rpc.sql");
const workerCallbacks = read("supabase/migrations/20261229000700_worker_callbacks.sql");
const workerClaims = read("supabase/migrations/20261229000800_worker_platform_claims.sql");
const projectSpecs = read("supabase/migrations/20261229000900_project_specs.sql");
const queueControls = read("supabase/migrations/20261229001000_job_pause_resume.sql");
const banjarGeneration = read("supabase/migrations/20261230000100_banjar_generation_queue.sql");
const generationEdge = read("supabase/functions/enqueue-generation/index.ts");
const workspaceRead = read("supabase/functions/workspace-read/index.ts");
const workspaceAction = read("supabase/functions/workspace-action/index.ts");
const generationWorker = read("worker/generationRunner.ts");
const generationWorkflow = read(".github/workflows/supabase-generation-worker.yml");
const enqueue = read("supabase/functions/enqueue-build/index.ts");
const createProject = read("supabase/functions/create-project/index.ts");
const gateway = read("src/server/supabaseGateway.ts");
const supabaseWorker = read("worker/supabaseClient.ts");
const workerMain = read("worker/worker.ts");
const workerWorkflow = read(".github/workflows/supabase-build-worker.yml");
const supabaseUi = read("src/components/SupabaseWorkspace.tsx");
const appEntry = read("src/App.tsx");
const serverApp = read("src/server/app.ts");
const api = read("src/server/app.ts");

function check(name: string, condition: unknown) {
  assert.ok(condition, name);
  process.stdout.write(`PASS ${name}\n`);
}

const pairedDollarQuotes = (source: string) =>
  (source.match(/as \$\$/g) || []).length === (source.match(/^\$\$;$/gm) || []).length;

check("all database functions use paired PostgreSQL dollar quotes",
  [initial, hardening, rolePolicy, projectCreation, atomicEnqueue, trialRead, workerCallbacks, workerClaims, projectSpecs, queueControls, banjarGeneration].every(pairedDollarQuotes));
check("tenant tables have RLS enabled",
  ["motaweri_profiles", "motaweri_projects", "motaweri_jobs", "motaweri_messages", "motaweri_artifacts"]
    .every((table) => initial.includes(`alter table public.${table} enable row level security`)));
check("worker claim is atomic and skips locked jobs",
  initial.includes("for update skip locked") && initial.includes("motaweri_claim_next_job"));
check("raw lease token is hashed before persistence",
  initial.includes("digest(raw_token, 'sha256')") && initial.includes("lease_token_hash"));
check("worker claim RPC filters jobs by supported platforms",
  workerClaims.includes("drop function if exists public.motaweri_claim_next_job(text)")
  && workerClaims.includes("p_platforms text[]")
  && workerClaims.includes("payload->>'platform' = any(p_platforms)")
  && supabaseWorker.includes("p_platforms: capabilities.supportedPlatforms"));
check("worker progress, completion, and failure RPCs validate the active lease",
  workerCallbacks.includes("lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')")
  && workerCallbacks.includes("lease_expires_at > now()")
  && workerCallbacks.includes("status in ('BUILDING','TESTING')"));
check("worker completion requires passing tests and a verified platform artifact",
  workerCallbacks.includes("A passing test report is required to complete a build")
  && workerCallbacks.includes("A verified platform artifact is required to complete a build")
  && workerCallbacks.includes("a.verified = true"));
check("Supabase worker claims jobs with service credentials and short-lived source URLs",
  supabaseWorker.includes("SUPABASE_SERVICE_ROLE_KEY")
  && supabaseWorker.includes("motaweri_claim_next_job")
  && supabaseWorker.includes("signedStorageUrl(sourcePath, 60 * 60)"));
check("Supabase worker verifies stored artifacts before registering them",
  supabaseWorker.includes("motaweri-private")
  && supabaseWorker.includes("Stored artifact failed SHA-256 read-back verification")
  && supabaseWorker.includes("verified: true"));
check("Supabase worker sends progress, completion, and failure through lease RPCs",
  supabaseWorker.includes("motaweri_update_job_progress")
  && supabaseWorker.includes("motaweri_complete_job")
  && supabaseWorker.includes("motaweri_fail_job"));
check("existing isolated Docker builder can select the Supabase queue backend",
  workerMain.includes("MOTAWERI_WORKER_BACKEND")
  && workerMain.includes("new SupabaseWorkerApiClient(config)"));
check("worker callback RPCs are restricted to service role",
  workerCallbacks.includes("grant execute on function public.motaweri_update_job_progress")
  && workerCallbacks.includes("to service_role")
  && workerCallbacks.includes("revoke all on function public.motaweri_complete_job"));
check("worker claim RPC is service-role only",
  initial.includes("revoke all on function public.motaweri_claim_next_job(text) from public, anon, authenticated")
  && initial.includes("grant execute on function public.motaweri_claim_next_job(text) to service_role"));
check("project inserts derive role from the protected profile",
  rolePolicy.includes("owner_id = auth.uid()")
  && rolePolicy.includes("select p.role")
  && rolePolicy.includes("quote is null")
  && rolePolicy.includes("current_job_id is null"));
check("project creation derives identity and role from Supabase Auth",
  projectCreation.includes("caller_id uuid := auth.uid()")
  && projectCreation.includes("select role into caller_role")
  && projectCreation.includes("assigned_to_role, quote")
  && projectCreation.includes("grant execute on function public.motaweri_create_project(text, text, text) to authenticated"));
check("VIP projects stay unquoted until owner consultation",
  projectCreation.includes("if caller_role = 'VIP_CLIENT' then")
  && projectCreation.includes("project_quote := null;")
  && !projectCreation.includes("'approved', false"));
check("trial usage RPC exposes only the authenticated caller's ledger rows",
  trialRead.includes("where usage.user_id = auth.uid()")
  && trialRead.includes("grant execute on function public.motaweri_get_trial_usage() to authenticated")
  && trialRead.includes("revoke all on function public.motaweri_get_trial_usage() from public, anon"));
check("server reads consumed trials from the protected ledger RPC",
  gateway.includes("/rest/v1/rpc/motaweri_get_trial_usage")
  && gateway.includes('item.platform === "ANDROID"')
  && gateway.includes('item.platform === "WEBSITE"'));
check("free trials are atomically limited to one per user and platform",
  projectCreation.includes("primary key (user_id, platform)")
  && projectCreation.includes("on conflict (user_id, platform) do nothing")
  && projectCreation.includes("Free trial already used")
  && projectCreation.includes("revoke all on public.motaweri_trial_usage from public, anon, authenticated"));
check("build enqueue locks the project and blocks duplicate active jobs",
  atomicEnqueue.includes("for update")
  && atomicEnqueue.includes("current_job_id is not null")
  && atomicEnqueue.includes("existing_status not in ('COMPLETED','FAILED','CANCELLED')"));
check("build enqueue RPC is service-role only",
  atomicEnqueue.includes("revoke all on function public.motaweri_enqueue_build(text,text,uuid,text,jsonb) from public, anon, authenticated")
  && atomicEnqueue.includes("grant execute on function public.motaweri_enqueue_build(text,text,uuid,text,jsonb) to service_role"));
check("enqueue Edge Function uses atomic RPC and restricted CORS",
  enqueue.includes('rpc("motaweri_enqueue_build"')
  && !enqueue.includes('"Access-Control-Allow-Origin": "*"')
  && enqueue.includes("MOTAWERI_ALLOWED_ORIGIN")
  && enqueue.includes("This project already has an active build"));
check("source archive storage is private",
  hardening.includes("'motaweri-private',\n  'motaweri-private',\n  false"));
check("storage policies scope paths to authenticated user",
  (hardening.match(/storage\.foldername\(name\)\)\[1\] = auth\.uid\(\)::text/g) || []).length >= 3);
check("expired worker leases are re-queued or failed at attempt limit",
  hardening.includes("attempts < max_attempts then 'BUILD_QUEUED' else 'FAILED'"));
check("create-project authenticates caller and invokes trusted RPC",
  createProject.includes("auth.getUser()")
  && createProject.includes('client.rpc("motaweri_create_project"')
  && !createProject.includes("SUPABASE_SERVICE_ROLE_KEY"));
check("create-project validates inputs and reports exhausted trials",
  createProject.includes("title.length > 120")
  && createProject.includes("description.length > 10000")
  && createProject.includes('error.code === "23505"'));
check("enqueue verifies stored archive bytes against SHA-256",
  enqueue.includes('.storage.from("motaweri-private").download(sourceArchivePath)')
  && enqueue.includes('crypto.subtle.digest("SHA-256"')
  && enqueue.includes("actualSha256 !== sourceSha256"));
check("server exposes Supabase JWT routes for identity, projects, messages, and builds",
  api.includes("/api/v2/me")
  && api.includes("/api/v2/projects")
  && api.includes("/api/v2/projects/:projectId/messages")
  && api.includes("/api/v2/projects/:projectId/builds"));
check("Supabase gateway authenticates clients with caller JWT and keeps privileged writes server-only",
  gateway.includes("/auth/v1/user")
  && gateway.includes("SUPABASE_ANON_KEY")
  && gateway.includes("SUPABASE_SERVICE_ROLE_KEY")
  && gateway.includes('sender: "BANJAR"')
  && serverApp.includes("createSupabaseBanjarMessage")
  && serverApp.includes("BanjarAgent.generateConsultationQuestions"));
check("enqueue validates bearer identity, ownership, digest, and scoped storage path",
  enqueue.includes("auth.getUser()")
  && enqueue.includes("project.owner_id !== authData.user.id")
  && enqueue.includes("^[a-f0-9]{64}$")
  && enqueue.includes("expectedPrefix"));
check("Supabase workspace loads public auth config from Edge Function for static hosting",
  supabaseUi.includes("fetch(workspaceEndpoint('config'))")
  && workspaceRead.includes('view === "config"')
  && workspaceRead.includes("anonKey")
  && !workspaceRead.includes("SERVICE_ROLE_KEY"));
check("frontend uses Supabase password auth and does not auto-select demo users",
  supabaseUi.includes("/auth/v1/token?grant_type=password")
  && supabaseUi.includes("/auth/v1/signup")
  && supabaseUi.includes("motaweri.supabase.session.v1")
  && appEntry.includes("<SupabaseWorkspace />")
  && appEntry.includes("config?.enabled === true"));
check("Supabase workspace reads identity, projects, specs, messages, jobs, and artifacts through authenticated Edge Function",
  supabaseUi.includes("workspaceEndpoint('identity')")
  && supabaseUi.includes("workspaceEndpoint('projects')")
  && supabaseUi.includes("workspaceEndpoint('spec', selected.id)")
  && supabaseUi.includes("workspaceEndpoint('messages', selected.id)")
  && supabaseUi.includes("workspaceEndpoint('jobs', selected.id)")
  && supabaseUi.includes("workspaceEndpoint('artifacts', selected.id)")
  && supabaseUi.includes("Authorization: `Bearer ${session.access_token}`")
  && supabaseUi.includes("apikey: config?.anonKey"));
check("workspace Edge Function config is public at gateway but enforces user JWT for private views",
  read("supabase/config.toml").includes("[functions.workspace-read]")
  && read("supabase/config.toml").includes("verify_jwt = false")
  && workspaceRead.includes('authorization.startsWith("Bearer ")')
  && workspaceRead.includes("auth.getUser()"));
check("Supabase workspace exposes and polls tenant-scoped BANJAR generation status",
  workspaceRead.includes('view === "generation"')
  && workspaceRead.includes('motaweri_generation_tasks')
  && supabaseUi.includes("workspaceEndpoint('generation', selected.id)")
  && supabaseUi.includes("حالة توليد BANJAR"));
check("frontend creates projects and queues BANJAR generation through Supabase Edge Functions",
  supabaseUi.includes("'/functions/v1/create-project'")
  && supabaseUi.includes("`/functions/v1/enqueue-generation`")
  && supabaseUi.includes("JSON.stringify({ projectId: selected.id })"));
check("enqueue dispatches a GitHub worker and retries transient API failures without losing the durable job",
  enqueue.includes("MOTAWERI_GITHUB_TOKEN")
  && enqueue.includes("MOTAWERI_GITHUB_REPOSITORY")
  && enqueue.includes("motaweri-build-queued")
  && enqueue.includes("workerDispatched")
  && enqueue.includes("attempt < 3")
  && enqueue.includes("dispatchResponse.status !== 429 && dispatchResponse.status < 500")
  && enqueue.includes("workerDispatchStatus"));
check("one-shot GitHub worker workflow uses Supabase secrets and the existing Docker stack",
  workerWorkflow.includes("repository_dispatch:")
  && workerWorkflow.includes("SUPABASE_SERVICE_ROLE_KEY")
  && workerWorkflow.includes("docker compose")
  && workerWorkflow.includes("docker-compose.worker-actions.yml"));
check("worker can exit after the durable queue becomes idle",
  workerMain.includes("MOTAWERI_WORKER_EXIT_WHEN_IDLE")
  && workerMain.includes("Queue is idle; exiting worker run."));


check("PRD table is tenant-scoped and clients cannot write or approve specs directly",
  projectSpecs.includes("create table if not exists public.motaweri_project_specs")
  && projectSpecs.includes("user_id = auth.uid() or public.motaweri_is_owner()")
  && projectSpecs.includes("revoke all on public.motaweri_project_specs from public, anon, authenticated")
  && projectSpecs.includes("grant select on public.motaweri_project_specs to authenticated"));
check("BANJAR PRD generation and approval use trusted server persistence",
  gateway.includes("saveSupabaseProjectSpec")
  && gateway.includes("approveSupabaseProjectSpec")
  && serverApp.includes("BanjarAgent.generateSpec")
  && serverApp.includes("PRD_READY")
  && serverApp.includes("PRD_APPROVED"));
check("build enqueue rejects projects without an approved PRD",
  enqueue.includes('.from("motaweri_project_specs")')
  && enqueue.includes('approvedSpec.status !== "APPROVED"')
  && enqueue.includes("BANJAR PRD approval is required"));
check("Supabase workspace supports PRD review and explicit approval through Edge Functions",
  supabaseUi.includes("action: 'generate-prd'")
  && supabaseUi.includes("action: 'approve-prd'")
  && supabaseUi.includes("إنشاء وثيقة PRD")
  && supabaseUi.includes("اعتماد وثيقة PRD")
  && supabaseUi.includes("projectSpec.status === 'APPROVED'"));


check("approved PRD source generation is queued and executed by the ephemeral BANJAR worker",
  serverApp.includes("/functions/v1/enqueue-generation")
  && generationEdge.includes("motaweri_enqueue_generation")
  && generationWorker.includes("BanjarAgent.generateFiles")
  && generationWorker.includes("motaweri_complete_generation")
  && generationWorker.includes("motaweri_enqueue_build_from_generation"));
check("frontend exposes source generation only after PRD approval",
  supabaseUi.includes("`/functions/v1/enqueue-generation`")
  && supabaseUi.includes("توليد ملفات المشروع وبدء البناء")
  && supabaseUi.includes("projectSpec?.status !== 'APPROVED'"));


check("project job progress endpoint is tenant-authenticated and reads the RLS-protected queue",
  serverApp.includes("/api/v2/projects/:projectId/jobs")
  && gateway.includes("listSupabaseProjectJobs")
  && gateway.includes("/rest/v1/motaweri_jobs?"));
check("workspace polls and renders durable job progress through the authenticated read function",
  supabaseUi.includes("workspaceEndpoint('jobs', selected.id)")
  && supabaseUi.includes("setInterval(() => void loadJobs(), 5000)")
  && supabaseUi.includes("jobs[0].progress_percent"));


check("artifact downloads require tenant visibility and verified artifact metadata",
  serverApp.includes("/api/v2/projects/:projectId/artifacts")
  && serverApp.includes("!artifact.verified")
  && serverApp.includes("createSupabaseArtifactSignedUrl")
  && gateway.includes("listSupabaseProjectArtifacts"));
check("private artifact links expire after five minutes and stay server-signed",
  gateway.includes("/storage/v1/object/sign/motaweri-private/")
  && gateway.includes("expiresIn: 300")
  && gateway.includes("SUPABASE_SERVICE_ROLE_KEY"));
check("workspace lists verified artifacts and downloads them through the authenticated Edge Function",
  supabaseUi.includes("workspaceEndpoint('artifacts', selected.id)")
  && supabaseUi.includes("action: 'artifact-download'")
  && supabaseUi.includes("artifact.verified")
  && supabaseUi.includes("ملفات التسليم والتحقق"));


check("queue pause and resume are authenticated and limited to safe queued states",
  queueControls.includes("auth.uid() is null")
  && queueControls.includes("current_status <> 'BUILD_QUEUED'")
  && queueControls.includes("current_status <> 'PAUSED'")
  && queueControls.includes("grant execute on function public.motaweri_set_job_queue_state(text,text) to authenticated"));
check("workspace exposes pause/resume only for queued or paused jobs",
  serverApp.includes("/jobs/:jobId/:action")
  && gateway.includes("motaweri_set_job_queue_state")
  && supabaseUi.includes("changeJobState('pause')")
  && supabaseUi.includes("changeJobState('resume')"));

check("VIP quote issuance is restricted to owner and targets VIP projects",
  serverApp.includes("/api/v2/projects/:projectId/quote")
  && serverApp.includes("identity.role !== 'OWNER'")
  && serverApp.includes("project.assigned_to_role !== 'VIP_CLIENT'")
  && serverApp.includes("setSupabaseProjectQuote"));
check("VIP quote approval is restricted to the authenticated VIP project owner",
  serverApp.includes("/api/v2/projects/:projectId/quote/approve")
  && serverApp.includes("identity.role !== 'VIP_CLIENT'")
  && serverApp.includes("project.owner_id !== identity.id")
  && serverApp.includes("approved: true"));
check("VIP quote writes use the server-only Supabase service-role gateway",
  gateway.includes("setSupabaseProjectQuote")
  && gateway.includes("supabaseAdminRequest")
  && gateway.includes('assigned_to_role: "eq.VIP_CLIENT"')
  && !supabaseUi.includes("SUPABASE_SERVICE_ROLE_KEY"));
check("Supabase workspace displays VIP quote and exposes owner issue/client approval actions",
  supabaseUi.includes("issueVipQuote")
  && supabaseUi.includes("approveVipQuote")
  && supabaseUi.includes("الموافقة على عرض السعر")
  && supabaseUi.includes("إرسال عرض السعر للعميل"));

check("VIP source generation requires explicit owner quote approval before queueing",
  serverApp.includes("/functions/v1/enqueue-generation")
  && banjarGeneration.includes("target.assigned_to_role = 'VIP_CLIENT'")
  && banjarGeneration.includes("coalesce(target.quote->>'approved', 'false') <> 'true'")
  && enqueue.includes("project.quote.approved !== true")
  && enqueue.includes("Owner-issued VIP quote approval is required before a build can be queued"));
process.stdout.write("Supabase migration and API checks completed.\n");


check("BANJAR generation queue has tenant isolation and no client write privileges",
  banjarGeneration.includes("create table if not exists public.motaweri_generation_tasks")
  && banjarGeneration.includes("alter table public.motaweri_generation_tasks enable row level security")
  && banjarGeneration.includes("user_id = auth.uid() or public.motaweri_is_owner()")
  && banjarGeneration.includes("revoke all on public.motaweri_generation_tasks from public, anon, authenticated")
  && banjarGeneration.includes("grant select on public.motaweri_generation_tasks to authenticated"));
check("BANJAR generation enqueue derives ownership, approved PRD, and VIP quote from trusted rows",
  banjarGeneration.includes("caller_id uuid := auth.uid()")
  && banjarGeneration.includes("target.assigned_to_role = 'VIP_CLIENT'")
  && banjarGeneration.includes("status = 'APPROVED'")
  && banjarGeneration.includes("motaweri_enqueue_generation")
  && banjarGeneration.includes("or existing_task.status = 'GENERATION_QUEUED'"));
check("BANJAR generation claims are atomic and store only hashed lease tokens",
  banjarGeneration.includes("for update skip locked")
  && banjarGeneration.includes("digest(raw_token, 'sha256')")
  && banjarGeneration.includes("motaweri_claim_generation_task"));
check("BANJAR generation worker renews its lease while AI generation and archive verification run",
  generationWorker.includes("motaweri_renew_generation_lease")
  && generationWorker.includes("setInterval")
  && generationWorker.includes("clearInterval"));
check("BANJAR generation heartbeat and completion reject expired or invalid leases",
  banjarGeneration.includes("motaweri_renew_generation_lease")
  && banjarGeneration.includes("motaweri_complete_generation")
  && banjarGeneration.includes("task_row.lease_expires_at is null")
  && banjarGeneration.includes("task_row.lease_expires_at <= now()")
  && banjarGeneration.includes("lease_token_hash = encode(digest(p_lease_token, 'sha256'), 'hex')"));
check("BANJAR source completion validates private user/project/task path, SHA-256, and archive size",
  banjarGeneration.includes("expected_prefix := task_row.user_id::text || '/' || task_row.project_id || '/' || task_row.id::text || '/'")
  && banjarGeneration.includes("p_sha256 !~ '^[a-f0-9]{64}$'")
  && banjarGeneration.includes("p_size_bytes > 52428800"));
check("BANJAR generation failures retry only within the configured attempt limit",
  banjarGeneration.includes("p_retryable and task_row.attempts < task_row.max_attempts")
  && banjarGeneration.includes("grant execute on function public.motaweri_fail_generation(uuid,text,text,boolean) to service_role"));
check("BANJAR expired generation leases recover and exhausted attempts become terminal",
  banjarGeneration.includes("lease_expires_at is null or lease_expires_at <= now()")
  && banjarGeneration.includes("when attempts < max_attempts then 'GENERATION_QUEUED' else 'FAILED'"));
check("VIP generation requires explicit boolean quote approval",
  banjarGeneration.includes("coalesce(target.quote->>'approved', 'false') <> 'true'"));
check("BANJAR-to-build handoff is idempotent and uses the existing atomic build queue",
  banjarGeneration.includes("motaweri_enqueue_build_from_generation")
  && banjarGeneration.includes("if task_row.build_job_id is not null then")
  && banjarGeneration.includes("public.motaweri_enqueue_build("));


check("BANJAR generation Edge Function authenticates the user and queues through the trusted RPC",
  generationEdge.includes('auth.getUser()')
  && generationEdge.includes('motaweri_enqueue_generation')
  && generationEdge.includes('motaweri-generation-queued')
  && !generationEdge.includes('SUPABASE_SERVICE_ROLE_KEY", authorization'));
check("BANJAR worker uses the real agent, requires configured AI, and validates generated source paths",
  generationWorker.includes("BanjarAgent.generateFiles")
  && generationWorker.includes("provider.status.configured")
  && generationWorker.includes("allowFallback: false")
  && generationWorker.includes("safePath")
  && generationWorker.includes("motaweri_complete_generation"));
check("BANJAR worker verifies stored source bytes before queueing isolated compilation",
  generationWorker.includes("motaweri_enqueue_build")
  && generationWorker.includes("storedDigest !== digest")
  && generationWorker.includes("motaweri-build-queued"));
check("BANJAR generation workflow requires server-only Gemini and Supabase secrets",
  generationWorkflow.includes("secrets.GEMINI_API_KEY")
  && generationWorkflow.includes("secrets.SUPABASE_SERVICE_ROLE_KEY")
  && generationWorkflow.includes("npx tsx worker/generationRunner.ts"));
check("workspace read Edge Function authenticates users and exposes only RLS-scoped read views",
  workspaceRead.includes("auth.getUser()")
  && workspaceRead.includes("motaweri_profiles")
  && workspaceRead.includes("motaweri_projects")
  && workspaceRead.includes("motaweri_messages")
  && workspaceRead.includes("motaweri_project_specs")
  && workspaceRead.includes("motaweri_jobs")
  && workspaceRead.includes("motaweri_artifacts")
  && !workspaceRead.includes("SUPABASE_SERVICE_ROLE_KEY")
  && !workspaceRead.includes('"Access-Control-Allow-Origin": "*"'));
check("workspace config exposes only Supabase URL and public anon key",
  workspaceRead.includes('view === "config"')
  && workspaceRead.includes("anonKey")
  && !workspaceRead.includes("SERVICE_ROLE"));
check("Supabase deployment publishes workspace read Edge Function",
  read(".github/workflows/deploy-supabase.yml").includes("supabase functions deploy workspace-read")
  && read(".github/workflows/ci.yml").includes("supabase/functions/workspace-read/index.ts"));
check("Supabase deployment publishes the generation Edge Function and validates Gemini configuration",
  read(".github/workflows/deploy-supabase.yml").includes("supabase functions deploy enqueue-generation")
  && read(".github/workflows/deploy-supabase.yml").includes("GEMINI_API_KEY"));

check("Supabase API proxies generation to the durable Edge Function instead of running AI inline",
  serverApp.includes("/functions/v1/enqueue-generation")
  && !serverApp.slice(serverApp.indexOf("/api/v2/projects/:projectId/source/build"), serverApp.indexOf("/api/v2/projects/:projectId/builds")).includes("BanjarAgent.generateFiles"));
process.stdout.write("BANJAR generation queue checks completed.\n");

const deployScript = read("scripts/deploy-supabase.sh");
check("manual Supabase deployment configures workspace-read and all required Edge Function secrets",
  deployScript.includes("supabase functions deploy workspace-read")
  && deployScript.includes("SUPABASE_ANON_KEY=$SUPABASE_ANON_KEY")
  && deployScript.includes("SUPABASE_SERVICE_ROLE_KEY=$SUPABASE_SERVICE_ROLE_KEY")
  && deployScript.includes("MOTAWERI_ALLOWED_ORIGIN=$MOTAWERI_ALLOWED_ORIGIN")
  && deployScript.includes("GEMINI_API_KEY")
  && deployScript.includes("gh secret set GEMINI_API_KEY"));

check("workspace action Edge Function authenticates project access and keeps privileged storage signing server-side",
  workspaceAction.includes('auth.getUser()')
  && workspaceAction.includes('.from("motaweri_projects")')
  && workspaceAction.includes('motaweri_set_job_queue_state')
  && workspaceAction.includes('.from("motaweri_artifacts")')
  && workspaceAction.includes('createSignedUrl(artifact.storage_path, 300)')
  && workspaceAction.includes('artifact.verified')
  && !workspaceAction.includes('"Access-Control-Allow-Origin": "*"'));
check("workspace UI routes pause/resume and verified artifact downloads through Supabase Edge Function",
  supabaseUi.includes("action: 'job-state'")
  && supabaseUi.includes("action: 'artifact-download'")
  && supabaseUi.includes("'/functions/v1/workspace-action'")
  && !supabaseUi.includes("/jobs/")
  && !supabaseUi.includes("/download"));
check("workspace action function is type-checked and deployed by both Supabase deployment paths",
  read(".github/workflows/ci.yml").includes("supabase/functions/workspace-action/index.ts")
  && read(".github/workflows/deploy-supabase.yml").includes("supabase functions deploy workspace-action")
  && read("scripts/deploy-supabase.sh").includes("supabase functions deploy workspace-action"));

check("workspace Edge Function handles chat, VIP quotes, and PRD lifecycle with verified JWT project access",
  workspaceAction.includes('auth.getUser()')
  && workspaceAction.includes('.from("motaweri_projects")')
  && workspaceAction.includes('action === "send-message"')
  && workspaceAction.includes('action === "issue-vip-quote"')
  && workspaceAction.includes('action === "approve-vip-quote"')
  && workspaceAction.includes('action === "generate-prd"')
  && workspaceAction.includes('action === "approve-prd"'));
check("BANJAR PRD generation uses server-side Gemini and refuses to save fabricated fallback output",
  workspaceAction.includes("GEMINI_API_KEY")
  && workspaceAction.includes("generateContent")
  && workspaceAction.includes('spec.generationOrigin = "gemini"')
  && workspaceAction.includes("No fallback PRD was saved")
  && workspaceAction.includes('status: "PRD_READY"'));
check("workspace UI routes chat, VIP quote, PRD generation and approval through Supabase",
  supabaseUi.includes("action: 'send-message'")
  && supabaseUi.includes("action: 'issue-vip-quote'")
  && supabaseUi.includes("action: 'approve-vip-quote'")
  && supabaseUi.includes("action: 'generate-prd'")
  && supabaseUi.includes("action: 'approve-prd'")
  && !supabaseUi.includes("/api/v2/projects/"));
check("Gemini secret is configured for Supabase Edge Functions by both deployment helpers",
  read(".github/workflows/deploy-supabase.yml").includes('"GEMINI_API_KEY=$GEMINI_API_KEY"')
  && read("scripts/deploy-supabase.sh").includes('"GEMINI_API_KEY=$GEMINI_API_KEY"'));

check("BANJAR consultation questions are generated from the project and user message using Gemini",
  workspaceAction.includes('action === "send-message"')
  && workspaceAction.includes("consultationSchema")
  && workspaceAction.includes("Client message:")
  && workspaceAction.includes('origin: "gemini"')
  && workspaceAction.includes("GEMINI_API_KEY"));

check("workspace action Edge Function validates caller JWT itself after CORS preflight",
  read("supabase/config.toml").includes("[functions.workspace-action]")
  && read("supabase/config.toml").includes("verify_jwt = false")
  && workspaceAction.includes("auth.getUser()"));

check("manual Supabase deployment requires the database password and passes it non-interactively",
  read("scripts/deploy-supabase.sh").includes("SUPABASE_DB_PASSWORD")
  && read("scripts/deploy-supabase.sh").includes('supabase link --project-ref "$SUPABASE_PROJECT_REF" --password "$SUPABASE_DB_PASSWORD"')
  && read("scripts/deploy-supabase.sh").includes('supabase db push --linked --password "$SUPABASE_DB_PASSWORD"'));
