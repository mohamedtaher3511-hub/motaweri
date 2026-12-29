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
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") return json(405, { error: "Method not allowed" }, origin);

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return json(401, { error: "Authentication required" }, origin);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!supabaseUrl || !anonKey) {
    return json(503, { error: "Project service is not configured" }, origin);
  }

  const client = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await client.auth.getUser();
  if (authError || !authData.user) {
    return json(401, { error: "Invalid session" }, origin);
  }

  let input: { title?: unknown; description?: unknown; platform?: unknown };
  try {
    input = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" }, origin);
  }

  const title = typeof input.title === "string" ? input.title.trim() : "";
  const description = typeof input.description === "string" ? input.description.trim() : "";
  const platform = input.platform;
  if (!title || title.length > 120 || !description || description.length > 10000
    || !["ANDROID", "WEBSITE"].includes(String(platform))) {
    return json(400, { error: "Valid title, description, and platform are required" }, origin);
  }

  const { data: project, error } = await client.rpc("motaweri_create_project", {
    p_title: title,
    p_description: description,
    p_platform: platform,
  });
  if (error) {
    if (error.code === "23505") {
      return json(409, { error: "Free trial already used for this platform" }, origin);
    }
    if (error.code === "28000") return json(401, { error: "Authentication required" }, origin);
    if (error.code === "P0002") return json(403, { error: "Account profile is not provisioned" }, origin);
    return json(400, { error: "Project could not be created" }, origin);
  }

  return json(201, { project }, origin);
});
