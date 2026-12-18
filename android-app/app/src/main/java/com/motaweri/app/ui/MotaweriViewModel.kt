package com.motaweri.app.ui

import android.Manifest
import android.app.Application
import android.app.DownloadManager
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.motaweri.app.BuildConfig
import com.motaweri.app.MotaweriApp
import com.motaweri.app.R
import com.motaweri.app.data.ApiClientException
import com.motaweri.app.data.ApiErrorType
import com.motaweri.app.data.AppNotification
import com.motaweri.app.data.ChatMessage
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.MotaweriApiClient
import com.motaweri.app.data.PlatformQuotas
import com.motaweri.app.data.PlatformType
import com.motaweri.app.data.Project
import com.motaweri.app.data.ProjectJob
import com.motaweri.app.data.UserAccount
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class MainUiState(
    val serverUrl: String = DEFAULT_SERVER_URL,
    val isArabic: Boolean = true,
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val connectionOk: Boolean = false,
    val availableUsers: List<UserAccount> = emptyList(),
    val currentUser: UserAccount? = null,
    val pendingPasscodeUser: UserAccount? = null,
    val projects: List<Project> = emptyList(),
    val projectJobs: Map<String, ProjectJob> = emptyMap(),
    val selectedProjectId: String? = null,
    val messages: List<ChatMessage> = emptyList(),
    val quotas: PlatformQuotas? = null,
    val notifications: List<AppNotification> = emptyList()
) {
    val selectedProject: Project?
        get() = projects.firstOrNull { it.id == selectedProjectId }
    val selectedJob: ProjectJob?
        get() = selectedProject?.currentJobId?.let { projectJobs[it] }

    companion object {
        val DEFAULT_SERVER_URL: String = BuildConfig.DEFAULT_BACKEND_URL
    }
}

class MotaweriViewModel(application: Application) : AndroidViewModel(application) {
    private val prefs = application.getSharedPreferences("motaweri_prefs", Context.MODE_PRIVATE)
    private val initialUrl = prefs.getString("server_url", MainUiState.DEFAULT_SERVER_URL)
        ?: MainUiState.DEFAULT_SERVER_URL
    private val initialLang = prefs.getBoolean("is_arabic", true)
    private val savedUserId = prefs.getString("logged_user_id", null)

    private val api = MotaweriApiClient(initialUrl)
    private val _uiState = MutableStateFlow(
        MainUiState(serverUrl = initialUrl, isArabic = initialLang)
    )
    val uiState: StateFlow<MainUiState> = _uiState.asStateFlow()

    private var pollingJob: Job? = null
    private val lastNotifiedStatuses = mutableMapOf<String, JobStatus>()

    init {
        connectAndLoadUsers()
    }

    fun toggleLanguage(arabic: Boolean) {
        prefs.edit().putBoolean("is_arabic", arabic).apply()
        _uiState.update { it.copy(isArabic = arabic) }
    }

    fun updateServerUrl(url: String) {
        val cleaned = url.trim().trimEnd('/')
        prefs.edit().putString("server_url", cleaned).apply()
        api.baseUrl = cleaned
        api.clearSession()
        _uiState.update {
            it.copy(
                serverUrl = cleaned,
                errorMessage = null,
                pendingPasscodeUser = null
            )
        }
        connectAndLoadUsers()
    }

    fun dismissPasscodePrompt() {
        _uiState.update { it.copy(pendingPasscodeUser = null, errorMessage = null) }
    }

    private fun formatError(e: Exception): String {
        val ar = _uiState.value.isArabic
        return if (e is ApiClientException) {
            val metaParts = buildList {
                e.httpStatus?.let { add("HTTP $it") }
                e.responseContentType?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() }?.let { add(it) }
            }
            val suffix = if (metaParts.isNotEmpty()) " (${metaParts.joinToString(" • ")})" else ""
            when (e.errorType) {
                ApiErrorType.INVALID_URL ->
                    if (ar) "عنوان الخادم غير صالح. يجب أن يبدأ بـ https:// أو http://"
                    else "Invalid server URL. It must start with https:// or http://"
                ApiErrorType.AUTH_GATE_HTML ->
                    if (ar) "أعاد العنوان صفحة تسجيل دخول المتصفح (HTML Cookie Check) بدلاً من JSON$suffix. رابط التطوير المحمي لا يسمح باتصال Android مباشرة؛ استخدم رابط خدمة Cloud Run العامة."
                    else "Server returned browser login/cookie-check HTML instead of API JSON$suffix. Protected dev URL blocks mobile HTTP clients; use a public Cloud Run backend URL."
                ApiErrorType.HTML_RESPONSE ->
                    if (ar) "أعاد الخادم صفحة HTML بدلاً من JSON$suffix. تحقق من عنوان الخادم ومسار /api."
                    else "Server returned HTML instead of JSON$suffix."
                ApiErrorType.EMPTY_RESPONSE ->
                    if (ar) "استجابة الخادم فارغة$suffix."
                    else "Server returned an empty response$suffix."
                ApiErrorType.INVALID_JSON ->
                    if (ar) "استجابة غير صالحة وليست JSON$suffix."
                    else "Invalid non-JSON response from server$suffix."
                ApiErrorType.PASSCODE_REQUIRED ->
                    if (ar) "يلزم إدخال رمز وصول المالك الصحيح للمتابعة$suffix."
                    else "Owner access passcode is required or invalid$suffix."
                ApiErrorType.HTTP_UNAUTHORIZED ->
                    if (ar) "فشل المصادقة أو الصلاحيات$suffix. يرجى إعادة تسجيل الدخول."
                    else "Authentication/authorization error$suffix. Please sign in again."
                ApiErrorType.HTTP_NOT_FOUND ->
                    if (ar) "العنوان أو المسار غير موجود على الخادم$suffix. تأكد من العنوان الكامل للخدمة المنشورة."
                    else "Endpoint or host not found on server$suffix. Verify the full deployed service URL."
                ApiErrorType.HTTP_SERVER_ERROR ->
                    if (ar) "خطأ داخلي في الخادم$suffix."
                    else "Server error$suffix."
                ApiErrorType.NETWORK_ERROR ->
                    if (ar) "تعذر الاتصال بالخادم (خطأ شبكة). تحقق من الاتصال بالإنترنت أو عنوان الخادم."
                    else "Network connection error. Check internet or server URL."
                else -> "${e.message}$suffix"
            }
        } else {
            e.message ?: if (ar) "تعذر الاتصال بالخادم" else "Connection failed"
        }
    }

    fun connectAndLoadUsers() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, errorMessage = null) }
            try {
                val users = withContext(Dispatchers.IO) {
                    api.checkHealth()
                    api.fetchUsers()
                }
                val candidateUser = savedUserId?.let { id -> users.firstOrNull { it.id == id } }
                val restoredSession = if (candidateUser != null && !candidateUser.requiresPasscode) {
                    withContext(Dispatchers.IO) {
                        try {
                            api.login(candidateUser.id)
                        } catch (_: Exception) {
                            null
                        }
                    }
                } else {
                    null
                }
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        connectionOk = true,
                        availableUsers = users,
                        currentUser = restoredSession?.user
                    )
                }
                if (restoredSession != null) {
                    refreshWorkspace()
                    startPolling()
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        connectionOk = false,
                        errorMessage = formatError(e)
                    )
                }
            }
        }
    }

    fun signIn(user: UserAccount, passcode: String? = null) {
        if (user.requiresPasscode && passcode.isNullOrBlank()) {
            _uiState.update { it.copy(pendingPasscodeUser = user, errorMessage = null) }
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, errorMessage = null) }
            try {
                val session = withContext(Dispatchers.IO) {
                    api.login(user.id, passcode)
                }
                prefs.edit().putString("logged_user_id", session.user.id).apply()
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        currentUser = session.user,
                        pendingPasscodeUser = null,
                        selectedProjectId = null,
                        messages = emptyList()
                    )
                }
                refreshWorkspace()
                startPolling()
            } catch (e: Exception) {
                val askPasscode = e is ApiClientException && e.errorType == ApiErrorType.PASSCODE_REQUIRED
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        pendingPasscodeUser = if (askPasscode) user else it.pendingPasscodeUser,
                        errorMessage = formatError(e)
                    )
                }
            }
        }
    }

    fun signOut() {
        pollingJob?.cancel()
        api.clearSession()
        prefs.edit().remove("logged_user_id").apply()
        _uiState.update {
            it.copy(
                currentUser = null,
                pendingPasscodeUser = null,
                projects = emptyList(),
                selectedProjectId = null,
                messages = emptyList()
            )
        }
    }

    fun selectProject(projectId: String) {
        _uiState.update { it.copy(selectedProjectId = projectId) }
        refreshSelectedProjectDetails()
    }

    fun refreshWorkspace() {
        val user = _uiState.value.currentUser ?: return
        if (api.authToken.isNullOrBlank()) return
        viewModelScope.launch {
            try {
                val (projects, quotas) = withContext(Dispatchers.IO) {
                    val p = api.fetchProjects(user.id, user.role)
                    val q = api.fetchQuotas()
                    p to q
                }
                val jobsMap = _uiState.value.projectJobs.toMutableMap()
                withContext(Dispatchers.IO) {
                    projects.mapNotNull { it.currentJobId }.forEach { jobId ->
                        try {
                            val job = api.fetchJob(jobId)
                            jobsMap[jobId] = job
                            checkAndNotifyJobStatus(
                                job,
                                projects.firstOrNull { it.id == job.projectId }?.title ?: ""
                            )
                        } catch (_: Exception) {
                        }
                    }
                }
                val selectedId = _uiState.value.selectedProjectId
                    ?.takeIf { id -> projects.any { it.id == id } }
                    ?: projects.firstOrNull()?.id

                _uiState.update {
                    it.copy(
                        projects = projects,
                        projectJobs = jobsMap,
                        quotas = quotas,
                        selectedProjectId = selectedId
                    )
                }
                if (selectedId != null) {
                    refreshSelectedProjectDetails()
                }
            } catch (e: Exception) {
                if (e is ApiClientException && e.errorType == ApiErrorType.HTTP_UNAUTHORIZED) {
                    signOut()
                }
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun refreshSelectedProjectDetails() {
        val proj = _uiState.value.selectedProject ?: return
        if (api.authToken.isNullOrBlank()) return
        viewModelScope.launch {
            try {
                val msgs = withContext(Dispatchers.IO) { api.fetchMessages(proj.id) }
                val updatedJob = proj.currentJobId?.let { jobId ->
                    withContext(Dispatchers.IO) {
                        try {
                            api.fetchJob(jobId)
                        } catch (_: Exception) {
                            null
                        }
                    }
                }
                _uiState.update { state ->
                    val jobs = state.projectJobs.toMutableMap()
                    if (updatedJob != null) {
                        jobs[updatedJob.id] = updatedJob
                        checkAndNotifyJobStatus(updatedJob, proj.title)
                    }
                    state.copy(messages = msgs, projectJobs = jobs)
                }
            } catch (_: Exception) {
            }
        }
    }

    fun createProject(title: String, description: String, platform: PlatformType, onDone: () -> Unit) {
        val user = _uiState.value.currentUser ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(isLoading = true, errorMessage = null) }
            try {
                val created = withContext(Dispatchers.IO) {
                    api.createProject(user.id, title, description, platform)
                }
                _uiState.update { it.copy(isLoading = false, selectedProjectId = created.id) }
                refreshWorkspace()
                onDone()
            } catch (e: Exception) {
                _uiState.update { it.copy(isLoading = false, errorMessage = formatError(e)) }
            }
        }
    }

    fun sendMessage(text: String) {
        val user = _uiState.value.currentUser ?: return
        val proj = _uiState.value.selectedProject ?: return
        viewModelScope.launch {
            try {
                val sender = if (user.role.name == "OWNER") "OWNER" else "USER"
                withContext(Dispatchers.IO) {
                    api.sendMessage(proj.id, sender, text, user.id)
                }
                refreshSelectedProjectDetails()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun startConsultation(projectId: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.startConsultation(projectId) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun submitConsultation(jobId: String, answers: Map<String, String>) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.submitConsultation(jobId, answers) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun approveSpecAndBuild(jobId: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.approveSpecAndBuild(jobId) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun togglePauseJob(jobId: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.togglePauseJob(jobId) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun requestAab(jobId: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.requestAab(jobId) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun approveQuote(projectId: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.approveQuote(projectId) }
                refreshWorkspace()
            } catch (e: Exception) {
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun enqueueDownload(relativeOrAbsoluteUrl: String, fileName: String) {
        try {
            val fullUrl = if (relativeOrAbsoluteUrl.startsWith("http")) {
                relativeOrAbsoluteUrl
            } else {
                "${_uiState.value.serverUrl.trimEnd('/')}$relativeOrAbsoluteUrl"
            }
            val dm = getApplication<Application>().getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val request = DownloadManager.Request(Uri.parse(fullUrl))
                .setTitle(fileName)
                .setDescription("MOTAWERI Artifact Download")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
            dm.enqueue(request)
        } catch (e: Exception) {
            _uiState.update { it.copy(errorMessage = e.message ?: "Download failed") }
        }
    }

    private fun startPolling() {
        pollingJob?.cancel()
        pollingJob = viewModelScope.launch {
            while (isActive) {
                delay(3000)
                if (_uiState.value.currentUser != null && !api.authToken.isNullOrBlank()) {
                    refreshWorkspace()
                }
            }
        }
    }

    private fun checkAndNotifyJobStatus(job: ProjectJob, projectTitle: String) {
        val prev = lastNotifiedStatuses[job.id]
        if (prev != null && prev != job.status) {
            val title = if (_uiState.value.isArabic) {
                "تحديث المشروع: $projectTitle"
            } else {
                "Project update: $projectTitle"
            }
            val body = job.currentStepMessage.ifBlank { job.status.name }
            val notif = AppNotification(
                id = "${job.id}_${System.currentTimeMillis()}",
                title = title,
                body = body,
                timestamp = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
            )
            _uiState.update { it.copy(notifications = listOf(notif) + it.notifications) }
            postSystemNotification(title, body, job.id.hashCode())
        }
        lastNotifiedStatuses[job.id] = job.status
    }

    private fun postSystemNotification(title: String, body: String, notificationId: Int) {
        val ctx = getApplication<Application>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val builder = NotificationCompat.Builder(ctx, MotaweriApp.CHANNEL_JOB_UPDATES)
            .setSmallIcon(R.drawable.ic_motaweri_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
        nm.notify(notificationId, builder.build())
    }
}
