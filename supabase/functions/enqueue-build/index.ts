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
  if (!supabaseUrl || !anonKey || !serviceKey) {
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
  const expectedPrefix = `${authData.user.id}/${projectId}/`;
  const archiveName = sourceArchivePath.startsWith(expectedPrefix) ? sourceArchivePath.slice(expectedPrefix.length) : "";
  if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(archiveName)) {
    return json(400, { error: "Source archive path must be inside the caller's private project folder" });
  }
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) return json(400, { error: "A valid SHA-256 is required" });

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: project, error: projectError } = await admin
    .from("motaweri_projects").select("id, owner_id, platform").eq("id", projectId).maybeSingle();
  if (projectError) return json(500, { error: "Could not validate project ownership" });
  if (!project || project.owner_id !== authData.user.id) return json(404, { error: "Project not found" });
  if (project.platform !== platform) return json(400, { error: "Platform does not match the project" });

  // Confirm the private object exists and verify its actual bytes before queueing.
  // The worker must still re-check the digest after downloading the archive.
  const { data: sourceArchive, error: sourceArchiveError } = await admin
    .storage.from("motaweri-private").download(sourceArchivePath);
  if (sourceArchiveError || !sourceArchive) {
    return json(404, { error: "Source archive was not found in private project storage" });
  }
  if (sourceArchive.size > 50 * 1024 * 1024) {
    return json(413, { error: "Source archive exceeds the 50 MB queue upload limit" });
  }
  const actualDigest = await crypto.subtle.digest("SHA-256", await sourceArchive.arrayBuffer());
  const actualSha256 = Array.from(new Uint8Array(actualDigest))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (actualSha256 !== sourceSha256) {
    return json(400, { error: "Source archive SHA-256 does not match its uploaded content" });
  }

  const jobId = crypto.randomUUID();
  const { error: insertError } = await admin.from("motaweri_jobs").insert({
    id: jobId,
    project_id: projectId,
    user_id: authData.user.id,
    status: "BUILD_QUEUED",
    payload: { platform, source_archive_path: sourceArchivePath, source_sha256: sourceSha256 },
  });
  if (insertError) return json(500, { error: "Could not enqueue build job" });

  const { error: projectUpdateError } = await admin
    .from("motaweri_projects").update({ current_job_id: jobId }).eq("id", projectId);
  if (projectUpdateError) {
    await admin.from("motaweri_jobs").delete().eq("id", jobId);
    return json(500, { error: "Could not attach the queued job to its project" });
  }

  // This persists a durable queue item only. The separate worker integration
  // must be deployed before the UI can truthfully show BUILDING or completion.
  return json(202, {
    jobId,
    status: "BUILD_QUEUED",
    message: "Job saved. Background execution is not enabled until the worker is deployed.",
  });
});
