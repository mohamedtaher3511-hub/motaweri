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
        const val DEFAULT_SERVER_URL = "https://ais-dev-obtzzlv5cfaful5yfo4pc5-11245144438.europe-west2.run.app"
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
        _uiState.update { it.copy(serverUrl = cleaned, errorMessage = null) }
        connectAndLoadUsers()
    }

    private fun formatError(e: Exception): String {
        val ar = _uiState.value.isArabic
        return if (e is ApiClientException) {
            when (e.errorType) {
                ApiErrorType.INVALID_URL ->
                    if (ar) "عنوان الخادم غير صالح. يجب أن يبدأ بـ https:// أو http://"
                    else "Invalid server URL. It must start with https:// or http://"
                ApiErrorType.AUTH_GATE_HTML ->
                    if (ar) "العنوان أعاد بوابة تسجيل دخول المتصفح (HTML Cookie Check) بدلاً من JSON. رابط التطوير المحمي لا يسمح باتصال تطبيق Android مباشرة؛ استخدم رابط خدمة منشورة أو خادماً متاحاً بدون بوابة المتصفح."
                    else "Server returned browser cookie-check HTML instead of API JSON. Protected dev URL blocks mobile HTTP clients; use a public backend URL."
                ApiErrorType.HTML_RESPONSE ->
                    if (ar) "الخادم أعاد صفحة HTML بدلاً من JSON (${e.httpStatus ?: ""}). تحقق من رابط الخادم ومسار /api."
                    else "Server returned HTML instead of JSON (${e.httpStatus ?: ""})."
                ApiErrorType.EMPTY_RESPONSE ->
                    if (ar) "استجابة الخادم فارغة (${e.httpStatus ?: ""})."
                    else "Server returned an empty response (${e.httpStatus ?: ""})."
                ApiErrorType.HTTP_UNAUTHORIZED ->
                    if (ar) "غير مصرح بالوصول (${e.httpStatus ?: 401}). يرجى إعادة تسجيل الدخول."
                    else "Unauthorized (${e.httpStatus ?: 401}). Please sign in again."
                ApiErrorType.HTTP_NOT_FOUND ->
                    if (ar) "المسار غير موجود على الخادم (HTTP 404). تحقق من نشر الخدمة."
                    else "Endpoint not found on server (HTTP 404)."
                ApiErrorType.HTTP_SERVER_ERROR ->
                    if (ar) "خطأ داخلي في الخادم (HTTP ${e.httpStatus ?: 500})."
                    else "Server error (HTTP ${e.httpStatus ?: 500})."
                ApiErrorType.NETWORK_ERROR ->
                    if (ar) "تعذر الاتصال بالخادم. تحقق من الشبكة أو عنوان الخادم."
                    else "Network connection error. Check internet or server URL."
                else -> e.message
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
                val restoredUser = savedUserId?.let { id -> users.firstOrNull { it.id == id } }
                api.currentUserId = restoredUser?.id
                _uiState.update {
                    it.copy(
                        isLoading = false,
                        connectionOk = true,
                        availableUsers = users,
                        currentUser = restoredUser ?: it.currentUser
                    )
                }
                if (restoredUser != null) {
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

    fun signIn(user: UserAccount) {
        prefs.edit().putString("logged_user_id", user.id).apply()
        api.currentUserId = user.id
        _uiState.update { it.copy(currentUser = user, selectedProjectId = null, messages = emptyList()) }
        refreshWorkspace()
        startPolling()
    }

    fun signOut() {
        pollingJob?.cancel()
        api.currentUserId = null
        prefs.edit().remove("logged_user_id").apply()
        _uiState.update {
            it.copy(
                currentUser = null,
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
                _uiState.update { it.copy(errorMessage = formatError(e)) }
            }
        }
    }

    fun refreshSelectedProjectDetails() {
        val proj = _uiState.value.selectedProject ?: return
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
                if (_uiState.value.currentUser != null) {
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
