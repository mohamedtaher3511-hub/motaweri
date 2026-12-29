import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const initial = fs.readFileSync(path.join(root, "supabase/migrations/20261229000100_initial_core.sql"), "utf8");
const hardening = fs.readFileSync(path.join(root, "supabase/migrations/20261229000200_queue_security_storage.sql"), "utf8");
const rolePolicy = fs.readFileSync(path.join(root, "supabase/migrations/20261229000300_project_role_insert_policy.sql"), "utf8");
const projectCreation = fs.readFileSync(path.join(root, "supabase/migrations/20261229000400_secure_project_creation.sql"), "utf8");
const atomicEnqueue = fs.readFileSync(path.join(root, "supabase/migrations/20261229000500_atomic_build_enqueue.sql"), "utf8");
const enqueue = fs.readFileSync(path.join(root, "supabase/functions/enqueue-build/index.ts"), "utf8");
const createProject = fs.readFileSync(path.join(root, "supabase/functions/create-project/index.ts"), "utf8");
const gateway = fs.readFileSync(path.join(root, "src/server/supabaseGateway.ts"), "utf8");
const api = fs.readFileSync(path.join(root, "src/server/app.ts"), "utf8");

function check(name: string, condition: unknown) {
  assert.ok(condition, name);
  process.stdout.write(`PASS ${name}\n`);
}

check("all database functions use paired PostgreSQL dollar quotes",
  (initial.match(/as \$\$/g) || []).length === (initial.match(/^\$\$;$/gm) || []).length
  && (hardening.match(/as \$\$/g) || []).length === (hardening.match(/^\$\$;$/gm) || []).length
  && (rolePolicy.match(/as \$\$/g) || []).length === (rolePolicy.match(/^\$\$;$/gm) || []).length
  && (projectCreation.match(/as \$\$/g) || []).length === (projectCreation.match(/^\$\$;$/gm) || []).length
  && (atomicEnqueue.match(/as \$\$/g) || []).length === (atomicEnqueue.match(/^\$\$;$/gm) || []).length);
check("tenant tables have RLS enabled",
  ["motaweri_profiles", "motaweri_projects", "motaweri_jobs", "motaweri_messages", "motaweri_artifacts"]
    .every((table) => new RegExp(`alter table public\\.${table} enable row level security`, "i").test(initial)));
check("worker claim is atomic and skips locked jobs",
  /for update skip locked/i.test(initial) && /motaweri_claim_next_job/.test(initial));
check("raw lease token is hashed before persistence",
  /digest\(raw_token, 'sha256'\)/i.test(initial) && /lease_token_hash/.test(initial));
check("worker RPCs are not executable by client roles",
  /revoke all on function public\.motaweri_claim_next_job\(text\) from public, anon, authenticated/i.test(initial)
  && /grant execute on function public\.motaweri_claim_next_job\(text\) to service_role/i.test(initial));
check("project inserts derive role from the protected server-managed profile",
  /assigned_to_role = \(\s*select p\.role\s*from public\.motaweri_profiles p\s*where p\.id = auth\.uid\(\)/i.test(rolePolicy)
  && /owner_id = auth\.uid\(\)/i.test(rolePolicy)
  && /quote is null/i.test(rolePolicy)
  && /current_job_id is null/i.test(rolePolicy));
check("project creation is authenticated and derives role and quote from profile",
  /caller_id uuid := auth\.uid\(\)/i.test(projectCreation)
  && /select role into caller_role/i.test(projectCreation)
  && /assigned_to_role, quote/i.test(projectCreation)
  && /grant execute on function public\.motaweri_create_project\(text, text, text\) to authenticated/i.test(projectCreation));
check("VIP projects remain unquoted until the owner completes consultation",
  projectCreation.includes("if caller_role = 'VIP_CLIENT' then")
  && projectCreation.includes("project_quote := null;")
  && !projectCreation.includes("'approved', false"));
check("build enqueue is serialized per project and service-role only",
  /for update/i.test(atomicEnqueue)
  && /current_job_id is not null/i.test(atomicEnqueue)
  && /existing_status not in \\('COMPLETED','FAILED','CANCELLED'\\)/i.test(atomicEnqueue)
  && /grant execute on function public\\.motaweri_enqueue_build\\(text,text,uuid,text,jsonb\\) to service_role/i.test(atomicEnqueue));
check("enqueue edge function uses atomic RPC and origin-restricted CORS",
  /rpc\\("motaweri_enqueue_build"/.test(enqueue)
  && !/Access-Control-Allow-Origin": "\*"/.test(enqueue)
  && /MOTAWERI_ALLOWED_ORIGIN/.test(enqueue)
  && /json\\(409, \\{ error: "This project already has an active build" \}, origin\\)/.test(enqueue));
check("free trials are atomically limited to one per user and platform",
  /primary key \(user_id, platform\)/i.test(projectCreation)
  && /on conflict \(user_id, platform\) do nothing/i.test(projectCreation)
  && /if not found then\s+raise exception 'Free trial already used/i.test(projectCreation)
  && /revoke all on public\.motaweri_trial_usage from public, anon, authenticated/i.test(projectCreation));
check("source and artifact storage bucket is private",
  /values \(\s*'motaweri-private',\s*'motaweri-private',\s*false/is.test(hardening));
check("storage object policies scope paths to authenticated user",
  (hardening.match(/storage\.foldername\(name\)\)\[1\] = auth\.uid\(\)::text/gi) || []).length >= 3);
check("expired worker leases are re-queued or failed at attempt limit",
  /attempts < max_attempts then 'BUILD_QUEUED' else 'FAILED'/i.test(hardening));
check("create-project function authenticates the caller and uses the trusted database RPC",
  /auth\.getUser\(\)/.test(createProject)
  && /client\.rpc\("motaweri_create_project"/.test(createProject)
  && !/SUPABASE_SERVICE_ROLE_KEY/.test(createProject));
check("create-project validates input and handles exhausted free trials",
  /title\.length > 120/.test(createProject)
  && /description\.length > 10000/.test(createProject)
  && /error\.code === "23505"/.test(createProject));
check("enqueue verifies private source archive existence and actual SHA-256",
  /storage\.from\("motaweri-private"\)\.download\(sourceArchivePath\)/.test(enqueue)
  && /crypto\.subtle\.digest\("SHA-256"/.test(enqueue)
  && /actualSha256 !== sourceSha256/.test(enqueue));
check("queued job is linked back to its project and rolled back on update failure",
  /update\(\{ current_job_id: jobId \}\)/.test(enqueue)
  && /motaweri_jobs"\)\.delete\(\)\.eq\("id", jobId\)/.test(enqueue));
check("server exposes Supabase JWT routes for identity, projects, messages, and builds",
  /\/api\/v2\/me/.test(api)
  && /\/api\/v2\/projects/.test(api)
  && /\/api\/v2\/projects\/:projectId\/messages/.test(api)
  && /\/api\/v2\/projects\/:projectId\/builds/.test(api));
check("server Supabase gateway uses the caller JWT and public anon key only",
  /auth\/v1\/user/.test(gateway)
  && /SUPABASE_ANON_KEY/.test(gateway)
  && !/SUPABASE_SERVICE_ROLE_KEY/.test(gateway)
  && /Authorization:/.test(gateway) && /Bearer/.test(gateway) && /token/.test(gateway));
check("enqueue function verifies bearer identity and project ownership",
  /auth\.getUser\(\)/.test(enqueue) && /project\.owner_id !== authData\.user\.id/.test(enqueue));
check("enqueue validates archive SHA-256 and scoped storage path",
  /\^\[a-f0-9\]\{64\}\$/.test(enqueue) && /expectedPrefix/.test(enqueue));
check("enqueue does not claim background execution before worker deployment",
  /Background execution is not enabled until the worker is deployed/.test(enqueue));
