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
  if (!supabaseUrl || !anonKey || !serviceKey) return json(503, { error: "BANJAR generation service is not configured" }, origin);

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" }, origin);

  let input: { projectId?: unknown };
  try { input = await req.json(); } catch { return json(400, { error: "Invalid JSON" }, origin); }
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (!projectId || projectId.length > 160) return json(400, { error: "A valid projectId is required" }, origin);

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: taskId, error: enqueueError } = await userClient.rpc("motaweri_enqueue_generation", {
    p_project_id: projectId,
  });
  if (enqueueError) {
    if (enqueueError.code === "23505") return json(409, { error: "A BANJAR generation task is already active for this project" }, origin);
    if (enqueueError.code === "P0002") return json(404, { error: "Project not found" }, origin);
    if (enqueueError.code === "42501") return json(403, { error: "VIP quote approval is required" }, origin);
    if (enqueueError.code === "55000") return json(409, { error: "Approve the BANJAR PRD before generating source files" }, origin);
    return json(500, { error: "Could not queue BANJAR source generation" }, origin);
  }
  if (typeof taskId !== "string") return json(500, { error: "Supabase returned an invalid generation task id" }, origin);

  const githubToken = Deno.env.get("MOTAWERI_GITHUB_TOKEN") || "";
  const repository = Deno.env.get("MOTAWERI_GITHUB_REPOSITORY") || "";
  let dispatched = false;
  let dispatchStatus = 0;
  if (githubToken && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(`https://api.github.com/repos/${repository}/dispatches`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${githubToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ event_type: "motaweri-generation-queued", client_payload: { taskId } }),
        });
        dispatchStatus = response.status;
        if (response.status === 204) { dispatched = true; break; }
        if (response.status !== 429 && response.status < 500) break;
      } catch { dispatchStatus = 0; }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }

  return json(202, {
    taskId,
    status: "GENERATION_QUEUED",
    workerDispatched: dispatched,
    workerDispatchStatus: dispatchStatus,
    message: dispatched
      ? "BANJAR source generation queued and ephemeral GitHub worker dispatched."
      : "Generation task is durably queued; GitHub worker dispatch is not configured or unavailable.",
  }, origin);
});
