import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return json(401, { error: "Authentication required" });

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const githubToken = Deno.env.get("MOTAWERI_GITHUB_DISPATCH_TOKEN");
  const githubOwner = Deno.env.get("MOTAWERI_GITHUB_OWNER");
  const githubRepo = Deno.env.get("MOTAWERI_GITHUB_REPO");
  const githubWorkflow = Deno.env.get("MOTAWERI_GITHUB_WORKFLOW") || "supabase-background-worker.yml";
  const githubRef = Deno.env.get("MOTAWERI_GITHUB_REF") || "feat/supabase-background-queue";
  if (!supabaseUrl || !anonKey || !serviceKey || !githubToken || !githubOwner || !githubRepo) {
    return json(503, { error: "Background build service is not configured" });
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" });

  let input: { projectId?: unknown; platform?: unknown; sourceArchivePath?: unknown; sourceSha256?: unknown };
  try { input = await req.json(); } catch { return json(400, { error: "Invalid JSON" }); }
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  const platform = input.platform;
  const sourceArchivePath = typeof input.sourceArchivePath === "string" ? input.sourceArchivePath.trim() : "";
  const sourceSha256 = typeof input.sourceSha256 === "string" ? input.sourceSha256.trim().toLowerCase() : "";
  if (!projectId || !["ANDROID", "WEBSITE"].includes(String(platform))) {
    return json(400, { error: "projectId and a supported platform are required" });
  }
  if (!new RegExp("^" + authData.user.id + "/" + projectId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/[A-Za-z0-9._-]+\\.tar\\.gz$").test(sourceArchivePath)) {
    return json(400, { error: "Source archive path must be inside the caller's private project folder" });
  }
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) return json(400, { error: "A valid SHA-256 is required" });

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: project, error: projectError } = await admin
    .from("motaweri_projects").select("id, owner_id, platform").eq("id", projectId).maybeSingle();
  if (projectError) return json(500, { error: "Could not validate project ownership" });
  if (!project || project.owner_id !== authData.user.id) return json(404, { error: "Project not found" });
  if (project.platform !== platform) return json(400, { error: "Platform does not match the project" });

  const jobId = crypto.randomUUID();
  const { error: insertError } = await admin.from("motaweri_jobs").insert({
    id: jobId,
    project_id: projectId,
    user_id: authData.user.id,
    status: "BUILD_QUEUED",
    payload: { platform, source_archive_path: sourceArchivePath, source_sha256: sourceSha256 },
  });
  if (insertError) return json(500, { error: "Could not enqueue build job" });

  const dispatchUrl = `https://api.github.com/repos/${githubOwner}/${githubRepo}/actions/workflows/${githubWorkflow}/dispatches`;
  const dispatch = await fetch(dispatchUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: githubRef, inputs: { job_id: jobId } }),
  });
  if (!dispatch.ok) {
    await admin.from("motaweri_jobs").update({
      status: "FAILED",
      last_error: "GitHub Actions dispatch failed; no build was started.",
    }).eq("id", jobId);
    return json(502, { error: "Build job was saved but GitHub Actions did not accept the run" });
  }

  return json(202, { jobId, status: "BUILD_QUEUED", message: "Build request accepted by GitHub Actions" });
});
