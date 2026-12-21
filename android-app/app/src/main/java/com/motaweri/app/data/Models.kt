package com.motaweri.app.data

enum class UserRole {
    OWNER,
    VIP_CLIENT,
    REGULAR_CLIENT
}

enum class PlatformType {
    ANDROID,
    WEB
}

enum class JobStatus {
    CONSULTATION,
    SPEC_DRAFTED,
    SPEC_APPROVED,
    GENERATING_CODE,
    CODE_GENERATED,
    BUILD_QUEUED,
    BUILDING,
    TESTING,
    COMPLETED,
    FAILED,
    PAUSED
}

data class FreeTrialUsage(
    val androidApp: Boolean = false,
    val website: Boolean = false
)

data class UserAccount(
    val id: String,
    val name: String,
    val email: String,
    val role: UserRole,
    val requiresPasscode: Boolean = false,
    val freeTrialUsed: FreeTrialUsage = FreeTrialUsage()
)

data class ProjectQuote(
    val amountUsd: Double,
    val approved: Boolean,
    val featuresSummary: String
)

data class Project(
    val id: String,
    val title: String,
    val description: String,
    val platform: PlatformType,
    val ownerId: String,
    val assignedToRole: UserRole,
    val currentJobId: String? = null,
    val quote: ProjectQuote? = null,
    val createdAt: String = "",
    val updatedAt: String = ""
)

data class ConsultationQuestion(
    val id: String,
    val question: String,
    val options: List<String>,
    val selectedOption: String? = null
)

data class ConsultationState(
    val completed: Boolean = false,
    val questions: List<ConsultationQuestion> = emptyList()
)

data class PrdFeature(
    val name: String,
    val description: String
)

data class PrdSpec(
    val appName: String,
    val summary: String,
    val architectureNotes: String,
    val features: List<PrdFeature> = emptyList(),
    val screensCount: Int = 0
)

data class JobCheckpoint(
    val timestamp: String,
    val step: String,
    val savedState: String
)

data class TestReport(
    val unitTestsPassed: Int = 0,
    val unitTestsTotal: Int = 0,
    val lintErrors: Int = 0,
    val securityAuditPassed: Boolean = false,
    val apkSizeMb: Double = 0.0,
    val sha256: String = ""
)

data class GeneratedFile(
    val path: String,
    val language: String
)

data class ProjectJob(
    val id: String,
    val projectId: String,
    val userId: String,
    val userRole: UserRole,
    val status: JobStatus,
    val progressPercent: Int,
    val currentStepMessage: String,
    val estimatedSecondsRemaining: Int,
    val survivesDisconnection: Boolean,
    val checkpoints: List<JobCheckpoint> = emptyList(),
    val consultation: ConsultationState = ConsultationState(),
    val spec: PrdSpec? = null,
    val files: List<GeneratedFile> = emptyList(),
    val testReport: TestReport? = null,
    val apkDownloadUrl: String? = null,
    val aabDownloadUrl: String? = null,
    val webPreviewUrl: String? = null,
    val failureReason: String? = null
)

data class ChatMessage(
    val id: String,
    val projectId: String,
    val sender: String,
    val text: String,
    val timestamp: String,
    val metadataType: String? = null,
    val metadataJobId: String? = null,
    val metadataQuestions: List<ConsultationQuestion> = emptyList(),
    val metadataSpec: PrdSpec? = null,
    val metadataApkUrl: String? = null,
    val metadataAabUrl: String? = null,
    val metadataWebUrl: String? = null,
    val metadataSha256: String? = null,
    val metadataSizeMb: Double? = null
)

data class PlatformQuotas(
    val geminiRequestsToday: Int,
    val geminiDailyLimit: Int,
    val supabaseStorageMb: Double,
    val supabaseMaxMb: Double,
    val qstashMessagesToday: Int,
    val qstashDailyLimit: Int,
    val githubActionsMinutesUsed: Int,
    val githubActionsMaxMinutes: Int
)

data class AppNotification(
    val id: String,
    val title: String,
    val body: String,
    val timestamp: String
)

enum class BanjarGrowthStage {
    STAGE_1_GERMINATING,
    STAGE_2_GROWING_ROOTS,
    STAGE_3_FULL_PLANT
}

fun computeBanjarGrowthStage(
    status: JobStatus,
    progressPercent: Int,
    testsPassed: Boolean
): BanjarGrowthStage {
    if (status == JobStatus.FAILED || status == JobStatus.PAUSED) {
        return if (progressPercent >= 40) {
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS
        } else {
            BanjarGrowthStage.STAGE_1_GERMINATING
        }
    }
    if (status == JobStatus.COMPLETED && testsPassed && progressPercent >= 100) {
        return BanjarGrowthStage.STAGE_3_FULL_PLANT
    }
    return if (progressPercent >= 40) {
        BanjarGrowthStage.STAGE_2_GROWING_ROOTS
    } else {
        BanjarGrowthStage.STAGE_1_GERMINATING
    }
}
