import { createClient } from "npm:@supabase/supabase-js@2";

const allowedOrigin = Deno.env.get("MOTAWERI_ALLOWED_ORIGIN") || "";
function corsHeaders(origin: string | null) {
  const permitted = allowedOrigin && origin === allowedOrigin ? origin : "null";
  return {
    "Access-Control-Allow-Origin": permitted,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(status: number, body: Record<string, unknown>, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return json(405, { error: "Method not allowed" }, origin);

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return json(401, { error: "Authentication required" }, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceKey) {
    return json(503, { error: "Background build service is not configured" }, origin);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" }, origin);

  let input: { projectId?: unknown; platform?: unknown; sourceArchivePath?: unknown; sourceSha256?: unknown };
  try { input = await req.json(); } catch { return json(400, { error: "Invalid JSON" }, origin); }
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  const platform = input.platform;
  const sourceArchivePath = typeof input.sourceArchivePath === "string" ? input.sourceArchivePath.trim() : "";
  const sourceSha256 = typeof input.sourceSha256 === "string" ? input.sourceSha256.trim().toLowerCase() : "";
  if (!projectId || !["ANDROID", "WEBSITE"].includes(String(platform))) {
    return json(400, { error: "projectId and a supported platform are required" }, origin);
  }
  const expectedPrefix = `${authData.user.id}/${projectId}/`;
  const archiveName = sourceArchivePath.startsWith(expectedPrefix) ? sourceArchivePath.slice(expectedPrefix.length) : "";
  if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(archiveName)) {
    return json(400, { error: "Source archive path must be inside the caller's private project folder" }, origin);
  }
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) return json(400, { error: "A valid SHA-256 is required" }, origin);

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: project, error: projectError } = await admin
    .from("motaweri_projects").select("id, owner_id, platform, assigned_to_role, quote").eq("id", projectId).maybeSingle();
  if (projectError) return json(500, { error: "Could not validate project ownership" }, origin);
  if (!project || project.owner_id !== authData.user.id) return json(404, { error: "Project not found" }, origin);
  if (project.platform !== platform) return json(400, { error: "Platform does not match the project" }, origin);
  if (project.assigned_to_role === "VIP_CLIENT" && (!project.quote || project.quote.approved !== true)) {
    return json(409, { error: "Owner-issued VIP quote approval is required before a build can be queued" }, origin);
  }

  // A project cannot enter the build queue until the client has explicitly
  // approved a persisted BANJAR PRD. This is enforced server-side, not by UI.
  const { data: approvedSpec, error: specError } = await admin
    .from("motaweri_project_specs")
    .select("status")
    .eq("project_id", projectId)
    .maybeSingle();
  if (specError) return json(500, { error: "Could not validate PRD approval" }, origin);
  if (!approvedSpec || approvedSpec.status !== "APPROVED") {
    return json(409, { error: "BANJAR PRD approval is required before a build can be queued" }, origin);
  }

  // Confirm the private object exists and verify its actual bytes before queueing.
  // The worker must still re-check the digest after downloading the archive.
  const { data: sourceArchive, error: sourceArchiveError } = await admin
    .storage.from("motaweri-private").download(sourceArchivePath);
  if (sourceArchiveError || !sourceArchive) {
    return json(404, { error: "Source archive was not found in private project storage" }, origin);
  }
  if (sourceArchive.size > 50 * 1024 * 1024) {
    return json(413, { error: "Source archive exceeds the 50 MB queue upload limit" }, origin);
  }
  const actualDigest = await crypto.subtle.digest("SHA-256", await sourceArchive.arrayBuffer());
  const actualSha256 = Array.from(new Uint8Array(actualDigest))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (actualSha256 !== sourceSha256) {
    return json(400, { error: "Source archive SHA-256 does not match its uploaded content" }, origin);
  }

  const jobId = crypto.randomUUID();
  const { data: queuedId, error: enqueueError } = await admin.rpc("motaweri_enqueue_build", {
    p_job_id: jobId,
    p_project_id: projectId,
    p_user_id: authData.user.id,
    p_platform: platform,
    p_payload: {
      platform,
      source_archive_path: sourceArchivePath,
      source_sha256: sourceSha256,
    },
  });
  if (enqueueError) {
    if (enqueueError.code === "23505") {
      return json(409, { error: "This project already has an active build" }, origin);
    }
    if (enqueueError.code === "P0002") return json(404, { error: "Project not found" }, origin);
    return json(500, { error: "Could not enqueue build job" }, origin);
  }
  if (queuedId !== jobId) return json(500, { error: "Build queue returned an invalid job reference" }, origin);

  // Dispatch a short-lived GitHub-hosted worker run. If dispatch is not configured
  // or GitHub is temporarily unavailable, keep the durable job queued for retry.
  const githubToken = Deno.env.get("MOTAWERI_GITHUB_TOKEN") || "";
  const githubRepository = Deno.env.get("MOTAWERI_GITHUB_REPOSITORY") || "";
  let workerDispatched = false;
  let workerDispatchStatus = 0;
  if (githubToken && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(githubRepository)) {
    // Retry transient GitHub API failures. The durable job remains queued even
    // when dispatch cannot be confirmed, so a later manual/automated run can claim it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const dispatchResponse = await fetch(`https://api.github.com/repos/${githubRepository}/dispatches`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${githubToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            event_type: "motaweri-build-queued",
            client_payload: { jobId },
          }),
        });
        workerDispatchStatus = dispatchResponse.status;
        if (dispatchResponse.status === 204) {
          workerDispatched = true;
          break;
        }
        // Do not retry permanent authorization/configuration errors.
        if (dispatchResponse.status !== 429 && dispatchResponse.status < 500) break;
      } catch {
        workerDispatchStatus = 0;
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }

  return json(202, {
    jobId,
    status: "BUILD_QUEUED",
    workerDispatched,
    workerDispatchStatus,
    message: workerDispatched
      ? "Build queued and background worker workflow dispatched."
      : "Build queued, but worker dispatch is not configured or unavailable.",
  }, origin);
});
