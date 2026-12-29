export type SupabaseRole = "OWNER" | "REGULAR_CLIENT" | "VIP_CLIENT";

export interface SupabaseIdentity {
  id: string;
  email: string;
  name: string;
  role: SupabaseRole;
  freeTrialUsed: { androidApp: boolean; website: boolean };
}

export interface SupabaseProjectRow {
  id: string;
  owner_id: string;
  title: string;
  description: string;
  platform: "ANDROID" | "WEBSITE";
  assigned_to_role: SupabaseRole;
  current_job_id: string | null;
  quote: { amountUsd: number; approved: boolean; featuresSummary: string } | null;
  versions: unknown[];
  created_at: string;
  updated_at: string;
}

export interface SupabaseMessageRow {
  id: string;
  project_id: string;
  sender: "USER" | "BANJAR" | "OWNER" | "SYSTEM";
  body: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export class SupabaseGatewayError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "SupabaseGatewayError";
  }
}

function getConfig() {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const anonKey = process.env.SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) {
    throw new SupabaseGatewayError(503, "Supabase authentication is not configured");
  }
  return { url, anonKey };
}

async function requestJson<T>(
  url: string,
  anonKey: string,
  token: string,
  route: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${url}${route}`, {
    ...init,
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const raw = await response.text();
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!response.ok) {
    const message = typeof data?.message === "string" ? data.message
      : typeof data?.msg === "string" ? data.msg : "Supabase request failed";
    throw new SupabaseGatewayError(response.status, message);
  }
  return data as T;
}

export async function authenticateSupabaseToken(token: string): Promise<SupabaseIdentity> {
  const { url, anonKey } = getConfig();
  const authUser = await requestJson<{ id: string; email?: string; user_metadata?: Record<string, unknown> }>(
    url, anonKey, token, "/auth/v1/user",
  );
  if (!authUser?.id) throw new SupabaseGatewayError(401, "Invalid Supabase session");

  const query = new URLSearchParams({
    select: "id,display_name,role",
    id: `eq.${authUser.id}`,
  });
  const profiles = await requestJson<Array<{
    id: string;
    display_name: string;
    role: string;
  }>>(url, anonKey, token, `/rest/v1/motaweri_profiles?${query.toString()}`);
  const profile = profiles[0];
  if (!profile || !["OWNER", "REGULAR_CLIENT", "VIP_CLIENT"].includes(profile.role)) {
    throw new SupabaseGatewayError(403, "Supabase account profile is not provisioned");
  }

  const usedPlatforms = await requestJson<Array<{ platform: "ANDROID" | "WEBSITE" }>>(
    url,
    anonKey,
    token,
    "/rest/v1/rpc/motaweri_get_trial_usage",
    { method: "POST", body: "{}" },
  );

  return {
    id: profile.id,
    email: authUser.email || "",
    name: profile.display_name || String(authUser.user_metadata?.name || ""),
    role: profile.role as SupabaseRole,
    freeTrialUsed: {
      androidApp: usedPlatforms.some((item) => item.platform === "ANDROID"),
      website: usedPlatforms.some((item) => item.platform === "WEBSITE"),
    },
  };
}

export async function listSupabaseProjects(token: string): Promise<SupabaseProjectRow[]> {
  const { url, anonKey } = getConfig();
  const query = new URLSearchParams({ select: "*", order: "updated_at.desc" });
  return requestJson(url, anonKey, token, `/rest/v1/motaweri_projects?${query.toString()}`);
}

export async function createSupabaseProject(
  token: string,
  input: { title: string; description: string; platform: "ANDROID" | "WEBSITE" },
): Promise<SupabaseProjectRow> {
  const { url, anonKey } = getConfig();
  const result = await requestJson<{ project: SupabaseProjectRow }>(
    url, anonKey, token, "/functions/v1/create-project",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!result?.project?.id) throw new SupabaseGatewayError(502, "Project creation returned no project");
  return result.project;
}

export async function listSupabaseMessages(token: string, projectId: string): Promise<SupabaseMessageRow[]> {
  const { url, anonKey } = getConfig();
  const query = new URLSearchParams({
    select: "*",
    project_id: `eq.${projectId}`,
    order: "created_at.asc",
  });
  return requestJson(url, anonKey, token, `/rest/v1/motaweri_messages?${query.toString()}`);
}

export async function enqueueSupabaseBuild(
  token: string,
  input: {
    projectId: string;
    platform: "ANDROID" | "WEBSITE";
    sourceArchivePath: string;
    sourceSha256: string;
  },
): Promise<{ jobId: string; status: string; message: string }> {
  const { url, anonKey } = getConfig();
  return requestJson(
    url, anonKey, token, "/functions/v1/enqueue-build",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function createSupabaseMessage(
  token: string,
  identity: SupabaseIdentity,
  projectId: string,
  body: string,
): Promise<SupabaseMessageRow> {
  const { url, anonKey } = getConfig();
  const rows = await requestJson<SupabaseMessageRow[]>(
    url, anonKey, token, "/rest/v1/motaweri_messages?select=*",
    {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        id: `msg_${crypto.randomUUID()}`,
        project_id: projectId,
        sender: identity.role === "OWNER" ? "OWNER" : "USER",
        body,
      }),
    },
  );
  if (!rows?.[0]) throw new SupabaseGatewayError(502, "Message creation returned no message");
  return rows[0];
}


/**
 * Server-only BANJAR message writer. The service-role key is never returned
 * to the browser and is used only after the caller's Supabase JWT and project
 * ownership have been verified by the API route.
 */
export async function createSupabaseBanjarMessage(
  projectId: string,
  body: string,
  metadata: Record<string, unknown>,
): Promise<SupabaseMessageRow> {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new SupabaseGatewayError(503, "BANJAR server persistence is not configured (SUPABASE_SERVICE_ROLE_KEY required)");
  }
  const response = await fetch(`${url}/rest/v1/motaweri_messages?select=*`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify({
      id: `msg_${crypto.randomUUID()}`,
      project_id: projectId,
      sender: "BANJAR",
      body,
      metadata,
    }),
  });
  const raw = await response.text();
  let rows: SupabaseMessageRow[] = [];
  try { rows = raw ? JSON.parse(raw) as SupabaseMessageRow[] : []; } catch { rows = []; }
  if (!response.ok) {
    throw new SupabaseGatewayError(response.status, "Could not persist BANJAR response");
  }
  if (!rows[0]) throw new SupabaseGatewayError(502, "BANJAR response was not returned by Supabase");
  return rows[0];
}


export interface SupabaseProjectSpecRow {
  project_id: string;
  user_id: string;
  answers: Record<string, string>;
  spec: Record<string, unknown>;
  status: "PRD_READY" | "APPROVED";
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

async function supabaseAdminRequest<T>(route: string, init: RequestInit = {}): Promise<T> {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new SupabaseGatewayError(503, "Trusted Supabase server access is not configured");
  }
  const response = await fetch(`${url}${route}`, {
    ...init,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const raw = await response.text();
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!response.ok) {
    throw new SupabaseGatewayError(response.status, "Trusted Supabase operation failed");
  }
  return data as T;
}

export async function getSupabaseProjectSpec(projectId: string): Promise<SupabaseProjectSpecRow | null> {
  const query = new URLSearchParams({
    select: "*",
    project_id: `eq.${projectId}`,
    limit: "1",
  });
  const rows = await supabaseAdminRequest<SupabaseProjectSpecRow[]>(
    `/rest/v1/motaweri_project_specs?${query.toString()}`,
  );
  return rows[0] || null;
}

export async function saveSupabaseProjectSpec(input: {
  projectId: string;
  userId: string;
  answers: Record<string, string>;
  spec: Record<string, unknown>;
}): Promise<SupabaseProjectSpecRow> {
  const query = new URLSearchParams({ on_conflict: "project_id", select: "*" });
  const rows = await supabaseAdminRequest<SupabaseProjectSpecRow[]>(
    `/rest/v1/motaweri_project_specs?${query.toString()}`,
    {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({
        project_id: input.projectId,
        user_id: input.userId,
        answers: input.answers,
        spec: input.spec,
        status: "PRD_READY",
        approved_at: null,
      }),
    },
  );
  if (!rows[0]) throw new SupabaseGatewayError(502, "BANJAR PRD was not persisted");
  return rows[0];
}

export async function approveSupabaseProjectSpec(projectId: string): Promise<SupabaseProjectSpecRow> {
  const query = new URLSearchParams({
    project_id: `eq.${projectId}`,
    status: "eq.PRD_READY",
    select: "*",
  });
  const rows = await supabaseAdminRequest<SupabaseProjectSpecRow[]>(
    `/rest/v1/motaweri_project_specs?${query.toString()}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "APPROVED", approved_at: new Date().toISOString() }),
    },
  );
  if (!rows[0]) throw new SupabaseGatewayError(409, "Generate a PRD before approving it");
  return rows[0];
}


export async function setSupabaseProjectQuote(
  projectId: string,
  quote: { amountUsd: number; approved: boolean; featuresSummary: string },
): Promise<SupabaseProjectRow> {
  const query = new URLSearchParams({ id: `eq.${projectId}`, assigned_to_role: "eq.VIP_CLIENT", select: "*" });
  const rows = await supabaseAdminRequest<SupabaseProjectRow[]>(
    `/rest/v1/motaweri_projects?${query.toString()}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ quote }),
    },
  );
  if (!rows[0]) throw new SupabaseGatewayError(404, "VIP project was not found");
  return rows[0];
}

export interface SupabaseProjectJobRow {
  id: string;
  status: string;
  progress_percent: number;
  current_step_message: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export async function listSupabaseProjectJobs(
  token: string,
  projectId: string,
): Promise<SupabaseProjectJobRow[]> {
  const { url, anonKey } = getConfig();
  const query = new URLSearchParams({
    select: "id,status,progress_percent,current_step_message,last_error,created_at,updated_at",
    project_id: `eq.${projectId}`,
    order: "created_at.desc",
    limit: "10",
  });
  return requestJson(
    url, anonKey, token, `/rest/v1/motaweri_jobs?${query.toString()}`,
  );
}


export interface SupabaseArtifactRow {
  id: string;
  project_id: string;
  job_id: string | null;
  kind: "SOURCE_ARCHIVE" | "APK" | "AAB" | "WEBSITE_DIST" | "BUILD_REPORT";
  storage_path: string;
  file_name: string;
  size_bytes: number;
  sha256: string;
  verified: boolean;
  signed: boolean | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export async function listSupabaseProjectArtifacts(
  token: string,
  projectId: string,
): Promise<SupabaseArtifactRow[]> {
  const { url, anonKey } = getConfig();
  const query = new URLSearchParams({
    select: "id,project_id,job_id,kind,storage_path,file_name,size_bytes,sha256,verified,signed,metadata,created_at",
    project_id: `eq.${projectId}`,
    order: "created_at.desc",
  });
  return requestJson(
    url, anonKey, token, `/rest/v1/motaweri_artifacts?${query.toString()}`,
  );
}

export async function createSupabaseArtifactSignedUrl(storagePath: string): Promise<string> {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    throw new SupabaseGatewayError(503, "Private artifact downloads are not configured");
  }
  const encodedPath = storagePath.split("/").map(encodeURIComponent).join("/");
  const result = await supabaseAdminRequest<{ signedURL?: string }>(
    `/storage/v1/object/sign/motaweri-private/${encodedPath}`,
    { method: "POST", body: JSON.stringify({ expiresIn: 300 }) },
  );
  if (!result?.signedURL) throw new SupabaseGatewayError(502, "Could not create a private artifact download link");
  if (/^https?:\/\//i.test(result.signedURL)) return result.signedURL;
  if (result.signedURL.startsWith("/storage/v1/")) return `${url}${result.signedURL}`;
  return `${url}/storage/v1${result.signedURL.startsWith("/") ? "" : "/"}${result.signedURL}`;
}


export async function setSupabaseJobQueueState(
  token: string,
  jobId: string,
  action: "pause" | "resume",
): Promise<string> {
  const { url, anonKey } = getConfig();
  return requestJson(
    url, anonKey, token, "/rest/v1/rpc/motaweri_set_job_queue_state",
    { method: "POST", body: JSON.stringify({ p_job_id: jobId, p_action: action }) },
  );
}
