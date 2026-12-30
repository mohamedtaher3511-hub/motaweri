import { createClient } from "npm:@supabase/supabase-js@2";

const allowedOrigin = Deno.env.get("MOTAWERI_ALLOWED_ORIGIN") || "";
function corsHeaders(origin: string | null) {
  const permitted = allowedOrigin && origin === allowedOrigin ? origin : "null";
  return {
    "Access-Control-Allow-Origin": permitted,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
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
  if (req.method !== "GET") return json(405, { error: "Method not allowed" }, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!supabaseUrl || !anonKey) return json(503, { error: "Workspace service is not configured" }, origin);

  const url = new URL(req.url);
  const view = url.searchParams.get("view") || "";
  const projectId = url.searchParams.get("projectId") || "";
  if (!["config", "identity", "projects", "spec", "messages", "jobs", "generation", "artifacts"].includes(view)) {
    return json(400, { error: "Unsupported workspace view" }, origin);
  }

  // Public client configuration contains only the publishable/anon key.
  if (view === "config") return json(200, { enabled: true, url: supabaseUrl, anonKey }, origin);

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return json(401, { error: "Authentication required" }, origin);
  const client = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await client.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" }, origin);

  if (view === "identity") {
    const [{ data: profile, error: profileError }, { data: usage, error: usageError }] = await Promise.all([
      client.from("motaweri_profiles").select("id,display_name,role").eq("id", authData.user.id).maybeSingle(),
      client.rpc("motaweri_get_trial_usage"),
    ]);
    if (profileError || usageError || !profile) return json(403, { error: "Account profile is not provisioned" }, origin);
    const used = Array.isArray(usage) ? usage : [];
    return json(200, {
      id: profile.id,
      email: authData.user.email || "",
      name: profile.display_name || authData.user.user_metadata?.name || "",
      role: profile.role,
      freeTrialUsed: {
        androidApp: used.some((item: { platform?: string }) => item.platform === "ANDROID"),
        website: used.some((item: { platform?: string }) => item.platform === "WEBSITE"),
      },
    }, origin);
  }

  if (view === "projects") {
    const { data, error } = await client.from("motaweri_projects").select("*").order("updated_at", { ascending: false });
    if (error) return json(500, { error: "Could not load projects" }, origin);
    return json(200, data || [], origin);
  }

  if (!projectId || projectId.length > 160) return json(400, { error: "A valid projectId is required" }, origin);

  if (view === "spec") {
    const { data, error } = await client.from("motaweri_project_specs").select("project_id,spec,status,approved_at").eq("project_id", projectId).maybeSingle();
    if (error) return json(500, { error: "Could not load project PRD" }, origin);
    return json(200, data, origin);
  }
  if (view === "messages") {
    const { data, error } = await client.from("motaweri_messages").select("id,project_id,sender,body,metadata,created_at").eq("project_id", projectId).order("created_at", { ascending: true });
    if (error) return json(500, { error: "Could not load project messages" }, origin);
    return json(200, data || [], origin);
  }
  if (view === "jobs") {
    const { data, error } = await client.from("motaweri_jobs").select("id,status,progress_percent,current_step_message,last_error,created_at,updated_at").eq("project_id", projectId).order("created_at", { ascending: false }).limit(10);
    if (error) return json(500, { error: "Could not load project jobs" }, origin);
    return json(200, data || [], origin);
  }
  if (view === "generation") {
    const { data, error } = await client.from("motaweri_generation_tasks")
      .select("id,status,attempts,max_attempts,last_error,build_job_id,created_at,updated_at")
      .eq("project_id", projectId).order("created_at", { ascending: false }).limit(1);
    if (error) return json(500, { error: "Could not load BANJAR generation status" }, origin);
    return json(200, data?.[0] || null, origin);
  }
  const { data, error } = await client.from("motaweri_artifacts").select("id,project_id,job_id,kind,file_name,size_bytes,sha256,verified,signed,created_at").eq("project_id", projectId).order("created_at", { ascending: false });
  if (error) return json(500, { error: "Could not load project artifacts" }, origin);
  return json(200, data || [], origin);
});
