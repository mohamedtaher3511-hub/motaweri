package com.motaweri.app.data

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

class MotaweriApiClient(initialBaseUrl: String) {
    @Volatile
    var baseUrl: String = initialBaseUrl.trimEnd('/')

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    private fun getJson(path: String): String {
        val req = Request.Builder()
            .url("$baseUrl$path")
            .get()
            .build()
        client.newCall(req).execute().use { res ->
            val body = res.body?.string() ?: ""
            if (!res.isSuccessful) {
                throw IOException(extractError(body, res.code))
            }
            return body
        }
    }

    private fun postJson(path: String, payload: JSONObject): String {
        val req = Request.Builder()
            .url("$baseUrl$path")
            .post(payload.toString().toRequestBody(jsonMediaType))
            .build()
        client.newCall(req).execute().use { res ->
            val body = res.body?.string() ?: ""
            if (!res.isSuccessful) {
                throw IOException(extractError(body, res.code))
            }
            return body
        }
    }

    private fun extractError(body: String, code: Int): String {
        return try {
            val obj = JSONObject(body)
            obj.optString("error").ifBlank { "HTTP $code" }
        } catch (_: Exception) {
            "HTTP $code"
        }
    }

    fun checkHealth(): JSONObject {
        return JSONObject(getJson("/api/health"))
    }

    fun fetchUsers(): List<UserAccount> {
        val arr = JSONArray(getJson("/api/users"))
        return buildList {
            for (i in 0 until arr.length()) {
                val u = arr.getJSONObject(i)
                val trial = u.optJSONObject("freeTrialUsed")
                add(
                    UserAccount(
                        id = u.getString("id"),
                        name = u.getString("name"),
                        email = u.optString("email", ""),
                        role = parseRole(u.optString("role")),
                        freeTrialUsed = FreeTrialUsage(
                            androidApp = trial?.optBoolean("androidApp", false) ?: false,
                            website = trial?.optBoolean("website", false) ?: false
                        )
                    )
                )
            }
        }
    }

    fun fetchQuotas(): PlatformQuotas {
        val q = JSONObject(getJson("/api/quotas"))
        return PlatformQuotas(
            geminiRequestsToday = q.optInt("geminiRequestsToday", 0),
            geminiDailyLimit = q.optInt("geminiDailyLimit", 1500),
            supabaseStorageMb = q.optDouble("supabaseStorageMb", 0.0),
            supabaseMaxMb = q.optDouble("supabaseMaxMb", 500.0),
            qstashMessagesToday = q.optInt("qstashMessagesToday", 0),
            qstashDailyLimit = q.optInt("qstashDailyLimit", 500),
            githubActionsMinutesUsed = q.optInt("githubActionsMinutesUsed", 0),
            githubActionsMaxMinutes = q.optInt("githubActionsMaxMinutes", 2000)
        )
    }

    fun fetchProjects(userId: String, role: UserRole): List<Project> {
        val arr = JSONArray(getJson("/api/projects?userId=$userId&role=${role.name}"))
        return buildList {
            for (i in 0 until arr.length()) {
                add(parseProject(arr.getJSONObject(i)))
            }
        }
    }

    fun createProject(
        userId: String,
        title: String,
        description: String,
        platform: PlatformType
    ): Project {
        val payload = JSONObject()
            .put("userId", userId)
            .put("title", title)
            .put("description", description)
            .put("platform", platform.name)
        return parseProject(JSONObject(postJson("/api/projects", payload)))
    }

    fun fetchMessages(projectId: String): List<ChatMessage> {
        val arr = JSONArray(getJson("/api/projects/$projectId/messages"))
        return buildList {
            for (i in 0 until arr.length()) {
                add(parseMessage(arr.getJSONObject(i)))
            }
        }
    }

    fun sendMessage(projectId: String, sender: String, text: String, userId: String): ChatMessage {
        val payload = JSONObject()
            .put("sender", sender)
            .put("text", text)
            .put("userId", userId)
        return parseMessage(JSONObject(postJson("/api/projects/$projectId/messages", payload)))
    }

    fun startConsultation(projectId: String): String {
        val payload = JSONObject().put("projectId", projectId)
        val res = JSONObject(postJson("/api/agent/start-consultation", payload))
        return res.optString("jobId")
    }

    fun submitConsultation(jobId: String, answers: Map<String, String>) {
        val ansObj = JSONObject()
        answers.forEach { (k, v) -> ansObj.put(k, v) }
        val payload = JSONObject()
            .put("jobId", jobId)
            .put("answers", ansObj)
        postJson("/api/agent/submit-consultation", payload)
    }

    fun approveSpecAndBuild(jobId: String) {
        val payload = JSONObject().put("jobId", jobId)
        postJson("/api/agent/approve-spec-and-build", payload)
    }

    fun fetchJob(jobId: String): ProjectJob {
        return parseJob(JSONObject(getJson("/api/agent/jobs/$jobId")))
    }

    fun togglePauseJob(jobId: String): ProjectJob {
        return parseJob(JSONObject(postJson("/api/agent/jobs/$jobId/toggle-pause", JSONObject())))
    }

    fun requestAab(jobId: String) {
        postJson("/api/agent/jobs/$jobId/request-aab", JSONObject())
    }

    fun approveQuote(projectId: String): Project {
        return parseProject(JSONObject(postJson("/api/projects/$projectId/approve-quote", JSONObject())))
    }

    private fun parseProject(p: JSONObject): Project {
        val quoteObj = p.optJSONObject("quote")
        val quote = quoteObj?.let {
            ProjectQuote(
                amountUsd = it.optDouble("amountUsd", 0.0),
                approved = it.optBoolean("approved", false),
                featuresSummary = it.optString("featuresSummary", "")
            )
        }
        return Project(
            id = p.getString("id"),
            title = p.getString("title"),
            description = p.optString("description", ""),
            platform = if (p.optString("platform") == "WEB") PlatformType.WEB else PlatformType.ANDROID,
            ownerId = p.optString("ownerId", ""),
            assignedToRole = parseRole(p.optString("assignedToRole")),
            currentJobId = p.optString("currentJobId", "").takeIf { it.isNotBlank() && it != "null" },
            quote = quote,
            createdAt = p.optString("createdAt", ""),
            updatedAt = p.optString("updatedAt", "")
        )
    }

    private fun parseMessage(m: JSONObject): ChatMessage {
        val meta = m.optJSONObject("metadata")
        val data = meta?.optJSONObject("data")
        val questions = parseQuestions(data?.optJSONArray("questions"))
        val spec = data?.optJSONObject("spec")?.let(::parseSpec)
        return ChatMessage(
            id = m.getString("id"),
            projectId = m.optString("projectId", ""),
            sender = m.optString("sender", "BANJAR"),
            text = m.optString("text", ""),
            timestamp = m.optString("timestamp", ""),
            metadataType = meta?.optString("type")?.takeIf { it.isNotBlank() },
            metadataJobId = data?.optString("jobId")?.takeIf { it.isNotBlank() },
            metadataQuestions = questions,
            metadataSpec = spec,
            metadataApkUrl = data?.optString("apkUrl")?.takeIf { it.isNotBlank() && it != "null" },
            metadataAabUrl = data?.optString("aabUrl")?.takeIf { it.isNotBlank() && it != "null" },
            metadataWebUrl = data?.optString("webUrl")?.takeIf { it.isNotBlank() && it != "null" },
            metadataSha256 = data?.optString("sha256")?.takeIf { it.isNotBlank() && it != "null" },
            metadataSizeMb = if (data != null && data.has("apkSizeMb")) data.optDouble("apkSizeMb") else null
        )
    }

    private fun parseJob(j: JSONObject): ProjectJob {
        val consultObj = j.optJSONObject("consultation")
        val checkpointsArr = j.optJSONArray("checkpoints")
        val checkpoints = buildList {
            if (checkpointsArr != null) {
                for (i in 0 until checkpointsArr.length()) {
                    val c = checkpointsArr.getJSONObject(i)
                    add(
                        JobCheckpoint(
                            timestamp = c.optString("timestamp", ""),
                            step = c.optString("step", ""),
                            savedState = c.optString("savedState", "")
                        )
                    )
                }
            }
        }
        val filesArr = j.optJSONArray("files")
        val files = buildList {
            if (filesArr != null) {
                for (i in 0 until filesArr.length()) {
                    val f = filesArr.getJSONObject(i)
                    add(GeneratedFile(f.optString("path", ""), f.optString("language", "")))
                }
            }
        }
        val testObj = j.optJSONObject("testReport")
        val testReport = testObj?.let {
            TestReport(
                unitTestsPassed = it.optInt("unitTestsPassed", 0),
                unitTestsTotal = it.optInt("unitTestsTotal", 0),
                lintErrors = it.optInt("lintErrors", 0),
                securityAuditPassed = it.optBoolean("securityAuditPassed", false),
                apkSizeMb = it.optDouble("apkSizeMb", 0.0),
                sha256 = it.optString("sha256", "")
            )
        }
        return ProjectJob(
            id = j.getString("id"),
            projectId = j.getString("projectId"),
            userId = j.optString("userId", ""),
            userRole = parseRole(j.optString("userRole")),
            status = parseJobStatus(j.optString("status")),
            progressPercent = j.optInt("progressPercent", 0),
            currentStepMessage = j.optString("currentStepMessage", ""),
            estimatedSecondsRemaining = j.optInt("estimatedSecondsRemaining", 0),
            survivesDisconnection = j.optBoolean("survivesDisconnection", true),
            checkpoints = checkpoints,
            consultation = ConsultationState(
                completed = consultObj?.optBoolean("completed", false) ?: false,
                questions = parseQuestions(consultObj?.optJSONArray("questions"))
            ),
            spec = j.optJSONObject("spec")?.let(::parseSpec),
            files = files,
            testReport = testReport,
            apkDownloadUrl = j.optString("apkDownloadUrl", "").takeIf { it.isNotBlank() && it != "null" },
            aabDownloadUrl = j.optString("aabDownloadUrl", "").takeIf { it.isNotBlank() && it != "null" },
            webPreviewUrl = j.optString("webPreviewUrl", "").takeIf { it.isNotBlank() && it != "null" },
            failureReason = j.optString("failureReason", "").takeIf { it.isNotBlank() && it != "null" }
        )
    }

    private fun parseQuestions(arr: JSONArray?): List<ConsultationQuestion> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val q = arr.getJSONObject(i)
                val optsArr = q.optJSONArray("options")
                val opts = buildList {
                    if (optsArr != null) {
                        for (k in 0 until optsArr.length()) add(optsArr.getString(k))
                    }
                }
                add(
                    ConsultationQuestion(
                        id = q.getString("id"),
                        question = q.getString("question"),
                        options = opts,
                        selectedOption = q.optString("selectedOption", "").takeIf { it.isNotBlank() && it != "null" }
                    )
                )
            }
        }
    }

    private fun parseSpec(s: JSONObject): PrdSpec {
        val featArr = s.optJSONArray("features")
        val features = buildList {
            if (featArr != null) {
                for (i in 0 until featArr.length()) {
                    val f = featArr.getJSONObject(i)
                    add(PrdFeature(f.optString("name", ""), f.optString("description", "")))
                }
            }
        }
        return PrdSpec(
            appName = s.optString("appName", ""),
            summary = s.optString("summary", ""),
            architectureNotes = s.optString("architectureNotes", ""),
            features = features,
            screensCount = s.optInt("screensCount", features.size)
        )
    }

    private fun parseRole(raw: String): UserRole = when (raw) {
        "OWNER" -> UserRole.OWNER
        "VIP_CLIENT" -> UserRole.VIP_CLIENT
        else -> UserRole.REGULAR_CLIENT
    }

    private fun parseJobStatus(raw: String): JobStatus = try {
        JobStatus.valueOf(raw)
    } catch (_: Exception) {
        JobStatus.CONSULTATION
    }
}
