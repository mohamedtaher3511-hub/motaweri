package com.motaweri.app.data

import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit

enum class ApiErrorType {
    INVALID_URL,
    NETWORK_ERROR,
    AUTH_GATE_HTML,
    HTML_RESPONSE,
    EMPTY_RESPONSE,
    INVALID_JSON,
    PASSCODE_REQUIRED,
    HTTP_UNAUTHORIZED,
    HTTP_NOT_FOUND,
    HTTP_SERVER_ERROR,
    HTTP_ERROR
}

class ApiClientException(
    val errorType: ApiErrorType,
    val httpStatus: Int? = null,
    val responseContentType: String? = null,
    override val message: String,
    val diagnosticSummary: String = ""
) : IOException(message)

data class AuthSession(
    val token: String,
    val user: UserAccount,
    val expiresInSeconds: Long = 0
)

class MotaweriApiClient(
    initialBaseUrl: String,
    private val logSink: (String) -> Unit = { msg ->
        try {
            Log.w("MotaweriApiClient", msg)
        } catch (_: Throwable) {
        }
    }
) {
    @Volatile
    var baseUrl: String = normalizeBaseUrl(initialBaseUrl)
        set(value) {
            field = normalizeBaseUrl(value)
        }

    @Volatile
    var authToken: String? = null

    @Volatile
    var currentUserId: String? = null

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    fun clearSession() {
        authToken = null
        currentUserId = null
    }

    private fun normalizeBaseUrl(raw: String): String {
        return raw.trim().trimEnd('/')
    }

    private fun validateAndBuildUrl(path: String): String {
        val cleaned = normalizeBaseUrl(baseUrl)
        if (!cleaned.startsWith("https://") && !cleaned.startsWith("http://")) {
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_URL,
                message = "Invalid Backend URL: must start with https:// or http://",
                diagnosticSummary = "scheme_missing"
            )
        }
        val parsed = try {
            URI(cleaned)
        } catch (e: Exception) {
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_URL,
                message = "Invalid Backend URL format",
                diagnosticSummary = e.javaClass.simpleName
            )
        }
        if (parsed.host.isNullOrBlank()) {
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_URL,
                message = "Invalid Backend URL: missing host",
                diagnosticSummary = "host_missing"
            )
        }
        val safePath = if (path.startsWith("/")) path else "/$path"
        return "$cleaned$safePath"
    }

    private fun buildRequest(method: String, path: String, payload: JSONObject? = null): Request {
        val url = validateAndBuildUrl(path)
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
        authToken?.takeIf { it.isNotBlank() }?.let { token ->
            builder.header("Authorization", "Bearer $token")
        }
        if (method == "POST") {
            val bodyStr = (payload ?: JSONObject()).toString()
            builder.post(bodyStr.toRequestBody(jsonMediaType))
        } else {
            builder.get()
        }
        return builder.build()
    }

    private fun executeJsonPayload(method: String, path: String, payload: JSONObject? = null): String {
        val safeLogPath = path.substringBefore('?')
        val req = buildRequest(method, path, payload)

        val response = try {
            client.newCall(req).execute()
        } catch (e: IOException) {
            val diag = "$method $safeLogPath -> NETWORK_ERROR (${e.javaClass.simpleName})"
            logSink(diag)
            throw ApiClientException(
                errorType = ApiErrorType.NETWORK_ERROR,
                message = "Unable to reach server (${e.javaClass.simpleName}). Check internet or server URL.",
                diagnosticSummary = diag
            )
        }

        response.use { res ->
            val status = res.code
            val contentType = (res.header("Content-Type") ?: "").lowercase()
            val priorCode = res.priorResponse?.code
            val finalPath = res.request.url.encodedPath
            val body = res.body?.string() ?: ""
            val trimmed = body.trimStart()
            val lowerPrefix = trimmed.take(32).lowercase()

            val looksLikeHtml = contentType.contains("text/html") ||
                contentType.contains("application/xhtml") ||
                lowerPrefix.startsWith("<!doctype") ||
                lowerPrefix.startsWith("<html")

            val looksLikeAuthGate = looksLikeHtml && (
                finalPath.contains("__cookie_check") ||
                    body.contains("_aistudio-iframe.js") ||
                    body.contains("<title>Cookie check</title>") ||
                    priorCode in listOf(302, 303, 307)
                )

            if (looksLikeAuthGate) {
                val diag = "$method $safeLogPath -> HTTP $status (prior=${priorCode ?: "-"}), CT=$contentType, AUTH_GATE_HTML"
                logSink(diag)
                throw ApiClientException(
                    errorType = ApiErrorType.AUTH_GATE_HTML,
                    httpStatus = priorCode ?: status,
                    responseContentType = contentType.ifBlank { "text/html" },
                    message = "Server returned AI Studio browser auth gate HTML instead of API JSON (HTTP ${priorCode ?: status}). Use a public backend URL without interactive browser cookie login.",
                    diagnosticSummary = diag
                )
            }

            if (!res.isSuccessful) {
                val jsonErrObj = if (!looksLikeHtml && isJsonContentTypeOrPrefix(contentType, trimmed)) {
                    tryParseJsonObject(trimmed)
                } else {
                    null
                }
                val requiresPasscode = jsonErrObj?.optBoolean("requiresPasscode", false) == true
                val apiError = jsonErrObj?.optString("error")?.takeIf { it.isNotBlank() }

                val errorType = when {
                    requiresPasscode -> ApiErrorType.PASSCODE_REQUIRED
                    status == 401 || status == 403 -> ApiErrorType.HTTP_UNAUTHORIZED
                    status == 404 -> ApiErrorType.HTTP_NOT_FOUND
                    status in 500..599 -> ApiErrorType.HTTP_SERVER_ERROR
                    else -> ApiErrorType.HTTP_ERROR
                }
                val msg = when {
                    !apiError.isNullOrBlank() -> "HTTP $status: $apiError"
                    looksLikeHtml -> "HTTP $status: Server returned an HTML error page instead of API JSON"
                    trimmed.isBlank() -> "HTTP $status: Empty error response from server"
                    else -> "HTTP $status"
                }
                val diag = "$method $safeLogPath -> HTTP $status, CT=$contentType, $errorType"
                logSink(diag)
                throw ApiClientException(
                    errorType = errorType,
                    httpStatus = status,
                    responseContentType = contentType.ifBlank { null },
                    message = msg,
                    diagnosticSummary = diag
                )
            }

            if (trimmed.isBlank()) {
                val diag = "$method $safeLogPath -> HTTP $status, CT=$contentType, EMPTY_RESPONSE"
                logSink(diag)
                throw ApiClientException(
                    errorType = ApiErrorType.EMPTY_RESPONSE,
                    httpStatus = status,
                    responseContentType = contentType.ifBlank { null },
                    message = "Server returned an empty response body (HTTP $status)",
                    diagnosticSummary = diag
                )
            }

            if (looksLikeHtml) {
                val diag = "$method $safeLogPath -> HTTP $status, CT=$contentType, HTML_RESPONSE"
                logSink(diag)
                throw ApiClientException(
                    errorType = ApiErrorType.HTML_RESPONSE,
                    httpStatus = status,
                    responseContentType = contentType.ifBlank { "text/html" },
                    message = "Server returned an HTML page instead of JSON (HTTP $status)",
                    diagnosticSummary = diag
                )
            }

            if (contentType.isNotBlank() && !isJsonMediaType(contentType)) {
                val diag = "$method $safeLogPath -> HTTP $status, unexpected CT=$contentType"
                logSink(diag)
                throw ApiClientException(
                    errorType = ApiErrorType.INVALID_JSON,
                    httpStatus = status,
                    responseContentType = contentType,
                    message = "Unexpected response Content-Type '$contentType' (expected application/json)",
                    diagnosticSummary = diag
                )
            }

            return trimmed
        }
    }

    private fun isJsonMediaType(contentType: String): Boolean {
        return contentType.contains("application/json") || contentType.contains("+json")
    }

    private fun isJsonContentTypeOrPrefix(contentType: String, trimmed: String): Boolean {
        if (isJsonMediaType(contentType)) return true
        return trimmed.startsWith("{") || trimmed.startsWith("[")
    }

    private fun tryParseJsonObject(trimmed: String): JSONObject? {
        if (!trimmed.startsWith("{")) return null
        return try {
            JSONObject(trimmed)
        } catch (_: JSONException) {
            null
        }
    }

    private fun parseJsonObject(raw: String, path: String): JSONObject {
        if (!raw.startsWith("{")) {
            val diag = "$path -> INVALID_JSON (expected object, len=${raw.length})"
            logSink(diag)
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Invalid JSON object received from server",
                diagnosticSummary = diag
            )
        }
        return try {
            JSONObject(raw)
        } catch (e: JSONException) {
            val diag = "$path -> JSONException (${e.javaClass.simpleName})"
            logSink(diag)
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Malformed JSON object received from server",
                diagnosticSummary = diag
            )
        }
    }

    private fun parseJsonArray(raw: String, path: String): JSONArray {
        if (!raw.startsWith("[")) {
            val diag = "$path -> INVALID_JSON (expected array, len=${raw.length})"
            logSink(diag)
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Invalid JSON array received from server",
                diagnosticSummary = diag
            )
        }
        return try {
            JSONArray(raw)
        } catch (e: JSONException) {
            val diag = "$path -> JSONException (${e.javaClass.simpleName})"
            logSink(diag)
            throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Malformed JSON array received from server",
                diagnosticSummary = diag
            )
        }
    }

    fun checkHealth(): JSONObject {
        return try {
            val raw = executeJsonPayload("GET", "/api/health")
            parseJsonObject(raw, "/api/health")
        } catch (e: ApiClientException) {
            if (e.errorType == ApiErrorType.HTTP_NOT_FOUND) {
                val raw = executeJsonPayload("GET", "/health")
                parseJsonObject(raw, "/health")
            } else {
                throw e
            }
        }
    }

    fun fetchUsers(): List<UserAccount> {
        val raw = executeJsonPayload("GET", "/api/users")
        val arr = parseJsonArray(raw, "/api/users")
        return buildList {
            for (i in 0 until arr.length()) {
                add(parseUser(arr.getJSONObject(i)))
            }
        }
    }

    fun login(userId: String, passcode: String? = null): AuthSession {
        val payload = JSONObject().put("userId", userId)
        if (!passcode.isNullOrBlank()) {
            payload.put("passcode", passcode)
        }
        val raw = executeJsonPayload("POST", "/api/auth/login", payload)
        val obj = parseJsonObject(raw, "/api/auth/login")
        val token = obj.optString("token").takeIf { it.isNotBlank() }
            ?: throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Missing session token in login response"
            )
        val userObj = obj.optJSONObject("user")
            ?: throw ApiClientException(
                errorType = ApiErrorType.INVALID_JSON,
                message = "Missing user object in login response"
            )
        val user = parseUser(userObj)
        authToken = token
        currentUserId = user.id
        return AuthSession(
            token = token,
            user = user,
            expiresInSeconds = obj.optLong("expiresInSeconds", 0L)
        )
    }

    fun fetchQuotas(): PlatformQuotas {
        val raw = executeJsonPayload("GET", "/api/quotas")
        val q = parseJsonObject(raw, "/api/quotas")
        val gemini = q.optJSONObject("gemini")
        val github = q.optJSONObject("githubActions")
        val storage = q.optJSONObject("storage")
        val qstash = q.optJSONObject("qstash")
        return PlatformQuotas(
            geminiRequestsToday = gemini?.optInt("requestsToday", 0) ?: q.optInt("geminiRequestsToday", 0),
            geminiDailyLimit = gemini?.optInt("maxRequestsPerDay", 1500) ?: q.optInt("geminiDailyLimit", 1500),
            supabaseStorageMb = storage?.optDouble("mbUsed", 0.0) ?: q.optDouble("supabaseStorageMb", 0.0),
            supabaseMaxMb = storage?.optDouble("maxMb", 5120.0) ?: q.optDouble("supabaseMaxMb", 500.0),
            qstashMessagesToday = qstash?.optInt("messagesToday", 0) ?: q.optInt("qstashMessagesToday", 0),
            qstashDailyLimit = qstash?.optInt("dailyLimit", 500) ?: q.optInt("qstashDailyLimit", 500),
            githubActionsMinutesUsed = github?.optInt("minutesUsedThisMonth", 0) ?: q.optInt("githubActionsMinutesUsed", 0),
            githubActionsMaxMinutes = github?.optInt("maxFreeMinutes", 2000) ?: q.optInt("githubActionsMaxMinutes", 2000)
        )
    }

    fun fetchProjects(userId: String, role: UserRole): List<Project> {
        val raw = executeJsonPayload("GET", "/api/projects")
        val arr = parseJsonArray(raw, "/api/projects")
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
        val apiPlatform = if (platform == PlatformType.WEB) "WEBSITE" else "ANDROID"
        val payload = JSONObject()
            .put("title", title)
            .put("description", description)
            .put("platform", apiPlatform)
        val raw = executeJsonPayload("POST", "/api/projects", payload)
        return parseProject(parseJsonObject(raw, "/api/projects"))
    }

    fun fetchMessages(projectId: String): List<ChatMessage> {
        val path = "/api/projects/$projectId/messages"
        val raw = executeJsonPayload("GET", path)
        val arr = parseJsonArray(raw, path)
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
        val path = "/api/projects/$projectId/messages"
        val raw = executeJsonPayload("POST", path, payload)
        return parseMessage(parseJsonObject(raw, path))
    }

    fun startConsultation(projectId: String): String {
        val payload = JSONObject().put("projectId", projectId)
        val raw = executeJsonPayload("POST", "/api/agent/start-consultation", payload)
        val res = parseJsonObject(raw, "/api/agent/start-consultation")
        return res.optString("jobId")
    }

    fun submitConsultation(jobId: String, answers: Map<String, String>) {
        val ansObj = JSONObject()
        answers.forEach { (k, v) -> ansObj.put(k, v) }
        val payload = JSONObject()
            .put("jobId", jobId)
            .put("answers", ansObj)
        val raw = executeJsonPayload("POST", "/api/agent/submit-consultation", payload)
        parseJsonObject(raw, "/api/agent/submit-consultation")
    }

    fun approveSpecAndBuild(jobId: String) {
        val payload = JSONObject().put("jobId", jobId)
        val raw = executeJsonPayload("POST", "/api/agent/approve-spec-and-build", payload)
        parseJsonObject(raw, "/api/agent/approve-spec-and-build")
    }

    fun fetchJob(jobId: String): ProjectJob {
        val path = "/api/agent/jobs/$jobId"
        val raw = executeJsonPayload("GET", path)
        return parseJob(parseJsonObject(raw, path))
    }

    fun togglePauseJob(jobId: String): ProjectJob {
        val path = "/api/agent/jobs/$jobId/toggle-pause"
        val raw = executeJsonPayload("POST", path, JSONObject())
        return parseJob(parseJsonObject(raw, path))
    }

    fun requestAab(jobId: String) {
        val path = "/api/agent/jobs/$jobId/request-aab"
        val raw = executeJsonPayload("POST", path, JSONObject())
        parseJsonObject(raw, path)
    }

    fun approveQuote(projectId: String): Project {
        val path = "/api/projects/$projectId/approve-quote"
        val raw = executeJsonPayload("POST", path, JSONObject())
        return parseProject(parseJsonObject(raw, path))
    }

    private fun parseUser(u: JSONObject): UserAccount {
        val trial = u.optJSONObject("freeTrialUsed")
        return UserAccount(
            id = u.getString("id"),
            name = u.getString("name"),
            email = u.optString("email", ""),
            role = parseRole(u.optString("role")),
            requiresPasscode = u.optBoolean("requiresPasscode", false),
            freeTrialUsed = FreeTrialUsage(
                androidApp = trial?.optBoolean("androidApp", false) ?: false,
                website = trial?.optBoolean("website", false) ?: false
            )
        )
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
        val rawPlatform = p.optString("platform").uppercase()
        return Project(
            id = p.getString("id"),
            title = p.getString("title"),
            description = p.optString("description", ""),
            platform = if (rawPlatform == "WEB" || rawPlatform == "WEBSITE") PlatformType.WEB else PlatformType.ANDROID,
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
                    val f = featArr.opt(i)
                    when (f) {
                        is JSONObject -> add(PrdFeature(f.optString("name", ""), f.optString("description", "")))
                        is String -> add(PrdFeature(f, ""))
                    }
                }
            }
        }
        return PrdSpec(
            appName = s.optString("appName", ""),
            summary = s.optString("summary", ""),
            architectureNotes = s.optString("architectureNotes", s.optString("architecture", "")),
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
        when (raw) {
            "BUILDING_APK", "BUILDING_AAB", "DEPLOYING_PREVIEW" -> JobStatus.BUILDING
            else -> JobStatus.valueOf(raw)
        }
    } catch (_: Exception) {
        JobStatus.CONSULTATION
    }
}
