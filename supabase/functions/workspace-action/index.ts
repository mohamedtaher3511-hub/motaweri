import { createClient } from "npm:@supabase/supabase-js@2";

const allowedOrigin = Deno.env.get("MOTAWERI_ALLOWED_ORIGIN") || "";
function corsHeaders(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": allowedOrigin && origin === allowedOrigin ? origin : "null",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(status: number, body: unknown, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return json(405, { error: "Method not allowed" }, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !anonKey || !serviceKey) {
    return json(503, { error: "Workspace action service is not configured" }, origin);
  }

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return json(401, { error: "Authentication required" }, origin);
  }
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" }, origin);

  let input: {
    action?: unknown;
    state?: unknown;
    projectId?: unknown;
    jobId?: unknown;
    artifactId?: unknown;
  };
  try { input = await req.json(); } catch { return json(400, { error: "Invalid JSON" }, origin); }
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (!projectId || projectId.length > 160) return json(400, { error: "A valid projectId is required" }, origin);

  const { data: project, error: projectError } = await userClient
    .from("motaweri_projects").select("id").eq("id", projectId).maybeSingle();
  if (projectError || !project) return json(404, { error: "Project not found" }, origin);

  if (input.action === "job-state") {
    const jobId = typeof input.jobId === "string" ? input.jobId.trim() : "";
    const action = input.action === "job-state" ? input["state"] : undefined;
    if (!jobId || jobId.length > 160 || !["pause", "resume"].includes(String(action))) {
      return json(400, { error: "A valid jobId and pause/resume state are required" }, origin);
    }
    const { data: status, error } = await userClient.rpc("motaweri_set_job_queue_state", {
      p_job_id: jobId,
      p_action: action,
    });
    if (error) {
      const code = error.code === "P0002" ? 404 : error.code === "55000" ? 409 : 403;
      return json(code, { error: error.message }, origin);
    }
    return json(200, { jobId, status }, origin);
  }

  if (input.action === "artifact-download") {
    const artifactId = typeof input.artifactId === "string" ? input.artifactId.trim() : "";
    if (!artifactId || artifactId.length > 160) return json(400, { error: "A valid artifactId is required" }, origin);
    const { data: artifact, error: artifactError } = await userClient
      .from("motaweri_artifacts")
      .select("id,storage_path,file_name,verified")
      .eq("id", artifactId)
      .eq("project_id", projectId)
      .maybeSingle();
    if (artifactError || !artifact) return json(404, { error: "Artifact not found" }, origin);
    if (!artifact.verified) return json(409, { error: "Artifact has not passed verification" }, origin);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: signed, error: signedError } = await admin.storage
      .from("motaweri-private").createSignedUrl(artifact.storage_path, 300);
    if (signedError || !signed?.signedUrl) return json(502, { error: "Could not create a private artifact download link" }, origin);
    return json(200, {
      url: signed.signedUrl,
      expiresInSeconds: 300,
      fileName: artifact.file_name,
    }, origin);
  }

  return json(400, { error: "Unsupported workspace action" }, origin);
});
