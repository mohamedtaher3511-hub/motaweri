import { createClient } from "npm:@supabase/supabase-js@2";

const allowedOrigin = Deno.env.get("MOTAWERI_ALLOWED_ORIGIN") || "";
const projectSpecSchema = {
  type: "OBJECT",
  properties: {
    appName: { type: "STRING" }, packageName: { type: "STRING" },
    targetPlatform: { type: "STRING", enum: ["ANDROID", "WEBSITE"] },
    minAndroidVersion: { type: "STRING" }, targetAndroidVersion: { type: "STRING" },
    minSdkLevel: { type: "INTEGER" }, targetSdkLevel: { type: "INTEGER" },
    summary: { type: "STRING" }, features: { type: "ARRAY", items: { type: "STRING" } },
    architecture: { type: "STRING" }, uiScreens: { type: "ARRAY", items: { type: "STRING" } },
    dependencies: { type: "ARRAY", items: { type: "STRING" } },
    securityNote: { type: "STRING" }, playProtectNote: { type: "STRING" },
    estimatedBuildMinutes: { type: "INTEGER" },
  },
  required: ["appName", "packageName", "targetPlatform", "summary", "features", "architecture", "uiScreens"],
};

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
function text(value: unknown, max = 1000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return json(405, { error: "Method not allowed" }, origin);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !anonKey || !serviceKey) return json(503, { error: "Workspace action service is not configured" }, origin);

  const authorization = req.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return json(401, { error: "Authentication required" }, origin);
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser();
  if (authError || !authData.user) return json(401, { error: "Invalid session" }, origin);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let input: Record<string, unknown>;
  try {
    const raw = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(400, { error: "Invalid request body" }, origin);
    input = raw as Record<string, unknown>;
  } catch { return json(400, { error: "Invalid JSON" }, origin); }

  const action = text(input.action, 40);
  const projectId = text(input.projectId, 160);
  if (!projectId) return json(400, { error: "A valid projectId is required" }, origin);

  const { data: project, error: projectError } = await userClient
    .from("motaweri_projects").select("id,owner_id,title,description,platform,assigned_to_role,quote")
    .eq("id", projectId).maybeSingle();
  if (projectError || !project) return json(404, { error: "Project not found" }, origin);

  const { data: profile, error: profileError } = await userClient
    .from("motaweri_profiles").select("role").eq("id", authData.user.id).maybeSingle();
  if (profileError || !profile) return json(403, { error: "Account profile is not provisioned" }, origin);

  const saveMessage = async (sender: "USER" | "BANJAR" | "OWNER" | "SYSTEM", body: string, metadata: Record<string, unknown> = {}) => {
    const { data, error } = await admin.from("motaweri_messages").insert({
      id: `msg_${crypto.randomUUID()}`, project_id: projectId, sender, body, metadata,
    }).select("id,project_id,sender,body,metadata,created_at").single();
    if (error || !data) throw new Error("Could not save project message");
    return { id: data.id, projectId: data.project_id, sender: data.sender, text: data.body, timestamp: data.created_at, metadata: data.metadata || {} };
  };

  if (action === "job-state") {
    const jobId = text(input.jobId, 160);
    const state = text(input.state, 10);
    if (!jobId || !["pause", "resume"].includes(state)) return json(400, { error: "A valid jobId and pause/resume state are required" }, origin);
    const { data: status, error } = await userClient.rpc("motaweri_set_job_queue_state", { p_job_id: jobId, p_action: state });
    if (error) {
      const code = error.code === "P0002" ? 404 : error.code === "55000" ? 409 : 403;
      return json(code, { error: error.message }, origin);
    }
    return json(200, { jobId, status }, origin);
  }

  if (action === "artifact-download") {
    const artifactId = text(input.artifactId, 160);
    if (!artifactId) return json(400, { error: "A valid artifactId is required" }, origin);
    const { data: artifact, error } = await userClient.from("motaweri_artifacts")
      .select("id,storage_path,file_name,verified").eq("id", artifactId).eq("project_id", projectId).maybeSingle();
    if (error || !artifact) return json(404, { error: "Artifact not found" }, origin);
    if (!artifact.verified) return json(409, { error: "Artifact has not passed verification" }, origin);
    const { data: signed, error: signedError } = await admin.storage.from("motaweri-private").createSignedUrl(artifact.storage_path, 300);
    if (signedError || !signed?.signedUrl) return json(502, { error: "Could not create a private artifact download link" }, origin);
    return json(200, { url: signed.signedUrl, expiresInSeconds: 300, fileName: artifact.file_name }, origin);
  }

  if (action === "send-message") {
    const body = text(input.text, 4000);
    if (!body) return json(400, { error: "Message text is required" }, origin);
    const geminiKey = Deno.env.get("GEMINI_API_KEY") || "";
    if (!geminiKey || geminiKey === "MY_GEMINI_API_KEY") return json(503, { error: "BANJAR AI is not configured: add GEMINI_API_KEY to Supabase Edge Function secrets" }, origin);
    const model = Deno.env.get("BANJAR_GEMINI_MODEL") || "gemini-2.5-flash";
    const consultationSchema = {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" }, question: { type: "STRING" },
          category: { type: "STRING", enum: ["features", "design", "architecture", "monetization"] },
          options: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["id", "question", "category", "options"],
      },
    };
    let consultation: Array<{ id: string; question: string; category: string; options: string[] }>;
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: "You are BANJAR, the software architect for MOTAWERI. Ask three precise Arabic consultation questions tailored to the project and user message. Return only JSON." }] },
          contents: [{ role: "user", parts: [{ text: `Project: ${project.title}. Description: ${project.description}. Platform: ${project.platform}. Client message: ${body}` }] }],
          generationConfig: { responseMimeType: "application/json", responseSchema: consultationSchema, temperature: 0.3 },
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return json(response.status === 429 ? 429 : 502, { error: "BANJAR AI consultation failed; check model access and API quota" }, origin);
      const raw = payload?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "";
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 6
        || parsed.some((q: any) => typeof q.question !== "string" || !Array.isArray(q.options) || q.options.length < 2)) {
        throw new Error("Invalid consultation response");
      }
      consultation = parsed;
    } catch {
      return json(502, { error: "BANJAR could not create valid consultation questions; retry after checking AI configuration." }, origin);
    }
    const message = await saveMessage(profile.role === "OWNER" ? "OWNER" : "USER", body);
    const banjar = await saveMessage("BANJAR",
      `أنا بَنْجَر. لن أبدأ البناء قبل اكتمال المتطلبات واعتماد وثيقة PRD. أجب عن أسئلة الاستشارة التالية:\n\n${consultation.map((q, i) => `${i + 1}. ${q.question}\n• ${q.options.join("\n• ")}`).join("\n\n")}`,
      { type: "CONSULTATION_QUESTIONS", origin: "gemini", model, questions: consultation });
    return json(201, { message, banjar }, origin);
  }

  if (action === "issue-vip-quote") {
    if (profile.role !== "OWNER" || project.assigned_to_role !== "VIP_CLIENT") return json(403, { error: "Only the owner can issue a quote for a VIP project" }, origin);
    const amountUsd = Number(input.amountUsd);
    const featuresSummary = text(input.featuresSummary, 1000);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 100000 || featuresSummary.length < 10) {
      return json(400, { error: "A valid quote amount and scope summary are required" }, origin);
    }
    const quote = { amountUsd, approved: false, featuresSummary };
    const { data: updated, error } = await admin.from("motaweri_projects").update({ quote }).eq("id", projectId).eq("assigned_to_role", "VIP_CLIENT").select("*").single();
    if (error || !updated) return json(502, { error: "Could not save VIP quote" }, origin);
    const message = await saveMessage("OWNER", `أصدر المالك عرض سعر للمشروع بقيمة ${amountUsd}. راجع نطاق العمل ووافق عليه قبل بدء التنفيذ.`);
    return json(200, { project: updated, message }, origin);
  }

  if (action === "approve-vip-quote") {
    if (profile.role !== "VIP_CLIENT" || project.owner_id !== authData.user.id || project.assigned_to_role !== "VIP_CLIENT") return json(403, { error: "Only the VIP project owner can approve this quote" }, origin);
    const quote = project.quote as { amountUsd?: number; approved?: boolean; featuresSummary?: string } | null;
    if (!quote || !Number.isFinite(quote.amountUsd) || Number(quote.amountUsd) <= 0) return json(409, { error: "The owner has not issued a quote yet" }, origin);
    if (quote.approved) return json(409, { error: "This quote has already been approved" }, origin);
    const { data: updated, error } = await admin.from("motaweri_projects").update({ quote: { ...quote, approved: true } }).eq("id", projectId).eq("owner_id", authData.user.id).select("*").single();
    if (error || !updated) return json(502, { error: "Could not approve VIP quote" }, origin);
    const message = await saveMessage("USER", `وافقت على عرض السعر (${quote.amountUsd}) ونطاق العمل المحدد. يمكن الآن استكمال وثيقة PRD.`);
    return json(200, { project: updated, message }, origin);
  }

  if (action === "generate-prd") {
    if (project.assigned_to_role === "VIP_CLIENT") {
      const quote = project.quote as { approved?: boolean } | null;
      if (!quote?.approved) return json(403, { error: "VIP quote approval is required before PRD generation" }, origin);
    }
    const rawAnswers = input.answers;
    if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) return json(400, { error: "Consultation answers must be an object" }, origin);
    const entries = Object.entries(rawAnswers as Record<string, unknown>);
    if (entries.length > 30 || entries.some(([key, value]) => !key.trim() || key.length > 100 || typeof value !== "string" || value.length > 1000)) {
      return json(400, { error: "Consultation answers exceed the allowed limits" }, origin);
    }
    const geminiKey = Deno.env.get("GEMINI_API_KEY") || "";
    if (!geminiKey || geminiKey === "MY_GEMINI_API_KEY") return json(503, { error: "BANJAR AI is not configured: add GEMINI_API_KEY to Supabase Edge Function secrets" }, origin);
    const model = Deno.env.get("BANJAR_GEMINI_MODEL") || "gemini-2.5-flash";
    const prompt = `Project idea: ${project.title}. Description: ${project.description}. Platform: ${project.platform}. Consultation answers: ${JSON.stringify(rawAnswers)}. Create a detailed practical PRD. Use API 21 minimum for Android where applicable. Return valid JSON matching the schema.`;
    let spec: Record<string, unknown>;
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: "You are BANJAR, a senior software architect. Return only structured JSON. Never invent integrations or credentials." }] },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", responseSchema: projectSpecSchema, temperature: 0.2 },
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return json(response.status === 429 ? 429 : 502, { error: "BANJAR AI request failed; check model access and API quota" }, origin);
      const raw = payload?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "";
      spec = JSON.parse(raw);
      if (!spec.appName || !spec.summary || !Array.isArray(spec.features) || !Array.isArray(spec.uiScreens)) throw new Error("Invalid PRD schema");
      spec.generationOrigin = "gemini";
      spec.generationModel = model;
    } catch {
      return json(502, { error: "BANJAR could not produce a valid PRD. No fallback PRD was saved; retry after checking the AI configuration." }, origin);
    }
    const { data: saved, error: saveError } = await admin.from("motaweri_project_specs").upsert({
      project_id: projectId, user_id: authData.user.id, answers: rawAnswers, spec, status: "PRD_READY", approved_at: null,
    }, { onConflict: "project_id" }).select("project_id,spec,status,approved_at").single();
    if (saveError || !saved) return json(502, { error: "Could not persist BANJAR PRD" }, origin);
    const message = await saveMessage("BANJAR",
      `وثيقة PRD جاهزة للمراجعة. لم يبدأ البناء بعد.\nاسم المشروع: ${String(spec.appName)}\nالملخص: ${String(spec.summary)}\nالمميزات: ${(spec.features as string[]).join("، ")}\nالمعمارية: ${String(spec.architecture)}\nالشاشات: ${(spec.uiScreens as string[]).join("، ")}\nالمصدر: Gemini (${model})`,
      { type: "PRD_READY", generationOrigin: "gemini", generationModel: model });
    return json(201, { spec: saved, message }, origin);
  }

  if (action === "approve-prd") {
    const { data: existing, error: readError } = await userClient.from("motaweri_project_specs")
      .select("project_id,status,spec").eq("project_id", projectId).maybeSingle();
    if (readError || !existing) return json(404, { error: "Generate a PRD before approving it" }, origin);
    if (existing.status !== "PRD_READY") return json(409, { error: "PRD is not awaiting approval" }, origin);
    const { data: approved, error } = await admin.from("motaweri_project_specs").update({
      status: "APPROVED", approved_at: new Date().toISOString(),
    }).eq("project_id", projectId).eq("status", "PRD_READY").select("project_id,spec,status,approved_at").single();
    if (error || !approved) return json(409, { error: "PRD approval could not be saved" }, origin);
    const message = await saveMessage("BANJAR", "تم اعتماد وثيقة PRD. أصبح المشروع مؤهلاً لإرسال ملفات المصدر إلى عامل البناء؛ لم يبدأ البناء تلقائياً.", {
      type: "PRD_APPROVED", approvedAt: approved.approved_at,
    });
    return json(200, { spec: approved, message }, origin);
  }

  return json(400, { error: "Unsupported workspace action" }, origin);
});
