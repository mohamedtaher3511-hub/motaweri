package com.motaweri.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.motaweri.app.data.ChatMessage
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.PlatformType
import com.motaweri.app.data.UserRole
import com.motaweri.app.ui.MainUiState
import com.motaweri.app.ui.components.BanjarWaitingPanel
import com.motaweri.app.ui.theme.Amber400
import com.motaweri.app.ui.theme.Amber500
import com.motaweri.app.ui.theme.Emerald400
import com.motaweri.app.ui.theme.Emerald500
import com.motaweri.app.ui.theme.Slate400
import com.motaweri.app.ui.theme.Slate700
import com.motaweri.app.ui.theme.Slate800
import com.motaweri.app.ui.theme.Slate900
import com.motaweri.app.ui.theme.Slate950

@Composable
fun ProjectDetailScreen(
    state: MainUiState,
    onBack: () -> Unit,
    onSendMessage: (String) -> Unit,
    onStartConsultation: (String) -> Unit,
    onSubmitConsultation: (String, Map<String, String>) -> Unit,
    onApproveSpec: (String) -> Unit,
    onTogglePause: (String) -> Unit,
    onRequestAab: (String) -> Unit,
    onApproveQuote: (String) -> Unit,
    onDownload: (String, String) -> Unit
) {
    val project = state.selectedProject ?: return
    val job = state.selectedJob
    val ar = state.isArabic
    var chatInput by remember { mutableStateOf("") }

    val status = job?.status ?: JobStatus.CONSULTATION
    val progress = job?.progressPercent ?: 5
    val testsPassed = job?.testReport?.let {
        it.unitTestsPassed == it.unitTestsTotal && it.lintErrors == 0 && it.securityAuditPassed
    } ?: false

    Scaffold(
        containerColor = Slate950,
        topBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Slate900)
                    .padding(horizontal = 8.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onBack) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = null, tint = Color.White)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(project.title, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 16.sp)
                    Text(
                        text = "${project.platform.name} • ${status.name}",
                        color = Amber400,
                        fontSize = 11.sp
                    )
                }
                if (job != null && state.currentUser?.role == UserRole.OWNER) {
                    OutlinedButton(onClick = { onTogglePause(job.id) }) {
                        Icon(Icons.Filled.PlayArrow, contentDescription = null, tint = Amber400)
                        Spacer(modifier = Modifier.width(4.dp))
                        Text(
                            text = if (job.status == JobStatus.PAUSED) {
                                if (ar) "استئناف" else "Resume"
                            } else {
                                if (ar) "إيقاف" else "Pause"
                            },
                            color = Color.White,
                            fontSize = 12.sp
                        )
                    }
                }
            }
        },
        bottomBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Slate900)
                    .padding(10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                OutlinedTextField(
                    value = chatInput,
                    onValueChange = { chatInput = it },
                    modifier = Modifier.weight(1f),
                    placeholder = {
                        Text(if (ar) "اكتب رسالتك لبنجر..." else "Message BANJAR...", color = Slate400)
                    },
                    singleLine = true
                )
                Spacer(modifier = Modifier.width(8.dp))
                IconButton(onClick = {
                    if (chatInput.isNotBlank()) {
                        onSendMessage(chatInput.trim())
                        chatInput = ""
                    }
                }) {
                    Icon(Icons.AutoMirrored.Filled.Send, contentDescription = null, tint = Amber500)
                }
            }
        }
    ) { padding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                BanjarWaitingPanel(
                    status = status,
                    progressPercent = progress,
                    currentStepMessage = job?.currentStepMessage
                        ?: if (ar) "بانتظار بدء المشاورة الفنية للمشروع" else "Ready to begin consultation",
                    testsPassed = testsPassed,
                    isArabic = ar
                )
            }

            if (project.quote != null && !project.quote.approved && project.assignedToRole == UserRole.VIP_CLIENT) {
                item {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(Slate900)
                            .border(1.dp, Amber500, RoundedCornerShape(14.dp))
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            text = if (ar) "عرض السعر المبدئي: $${project.quote.amountUsd}"
                            else "Project Quote: $${project.quote.amountUsd}",
                            color = Amber400,
                            fontWeight = FontWeight.Bold
                        )
                        Text(project.quote.featuresSummary, color = Slate400, fontSize = 12.sp)
                        Button(
                            onClick = { onApproveQuote(project.id) },
                            colors = ButtonDefaults.buttonColors(containerColor = Amber500)
                        ) {
                            Text(
                                text = if (ar) "اعتماد العرض والبدء" else "Approve Quote & Start",
                                color = Slate950,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                }
            } else if (job == null) {
                item {
                    Button(
                        onClick = { onStartConsultation(project.id) },
                        modifier = Modifier.fillMaxWidth(),
                        colors = ButtonDefaults.buttonColors(containerColor = Emerald500)
                    ) {
                        Icon(Icons.Filled.Build, contentDescription = null, tint = Slate950)
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = if (ar) "بدء المشاورة الفنية مع بَنْجَر" else "Start Technical Consultation",
                            color = Slate950,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            }

            if (job != null && job.checkpoints.isNotEmpty()) {
                item {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(Slate900)
                            .border(1.dp, Slate700, RoundedCornerShape(12.dp))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Text(
                            text = if (ar) "نقاط الحفظ الدائمة (Checkpoints)" else "Saved Checkpoints",
                            color = Amber400,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Bold
                        )
                        job.checkpoints.takeLast(4).forEach { cp ->
                            Text("• ${cp.step}: ${cp.savedState}", color = Slate400, fontSize = 11.sp)
                        }
                    }
                }
            }

            items(state.messages) { msg ->
                MessageCard(
                    message = msg,
                    isArabic = ar,
                    platform = project.platform,
                    onSubmitConsultation = onSubmitConsultation,
                    onApproveSpec = onApproveSpec,
                    onRequestAab = onRequestAab,
                    onDownload = onDownload
                )
            }
        }
    }
}

@Composable
private fun MessageCard(
    message: ChatMessage,
    isArabic: Boolean,
    platform: PlatformType,
    onSubmitConsultation: (String, Map<String, String>) -> Unit,
    onApproveSpec: (String) -> Unit,
    onRequestAab: (String) -> Unit,
    onDownload: (String, String) -> Unit
) {
    val isUser = message.sender == "USER"
    val bg = if (isUser) Slate800 else Slate900
    val border = if (isUser) Amber500.copy(alpha = 0.5f) else Slate700

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(14.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Text(
            text = message.sender,
            color = if (isUser) Amber400 else Emerald400,
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold
        )
        Text(text = message.text, color = Color.White, fontSize = 13.sp)

        if (message.metadataType == "CONSULTATION_CARD" && message.metadataJobId != null) {
            val answers = remember(message.id) { mutableStateMapOf<String, String>() }
            message.metadataQuestions.forEach { q ->
                Text(q.question, color = Amber400, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                q.options.forEach { opt ->
                    val chosen = answers[q.id] == opt
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (chosen) Amber500.copy(alpha = 0.2f) else Slate800)
                            .border(
                                1.dp,
                                if (chosen) Amber400 else Slate700,
                                RoundedCornerShape(8.dp)
                            )
                            .clickable { answers[q.id] = opt }
                            .padding(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        if (chosen) {
                            Icon(Icons.Filled.Check, contentDescription = null, tint = Amber400)
                            Spacer(modifier = Modifier.width(6.dp))
                        }
                        Text(opt, color = Color.White, fontSize = 12.sp)
                    }
                }
            }
            Button(
                onClick = { onSubmitConsultation(message.metadataJobId, answers.toMap()) },
                colors = ButtonDefaults.buttonColors(containerColor = Amber500)
            ) {
                Text(
                    text = if (isArabic) "اعتماد الإجابات وإعداد المواصفات" else "Submit Answers & Draft PRD",
                    color = Slate950,
                    fontWeight = FontWeight.Bold
                )
            }
        }

        if (message.metadataType == "PRD_APPROVAL_CARD" && message.metadataSpec != null && message.metadataJobId != null) {
            val spec = message.metadataSpec
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(Slate800)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Text(spec.appName, color = Amber400, fontWeight = FontWeight.Bold)
                Text(spec.summary, color = Slate400, fontSize = 12.sp)
                spec.features.forEach { f ->
                    Text("• ${f.name}: ${f.description}", color = Color.White, fontSize = 11.sp)
                }
            }
            Button(
                onClick = { onApproveSpec(message.metadataJobId) },
                colors = ButtonDefaults.buttonColors(containerColor = Emerald500)
            ) {
                Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = Slate950)
                Spacer(modifier = Modifier.width(6.dp))
                Text(
                    text = if (isArabic) "موافق — ابدأ التنفيذ المستقل" else "Approve Spec & Start Build",
                    color = Slate950,
                    fontWeight = FontWeight.Bold
                )
            }
        }

        if (message.metadataType == "DELIVERY_CARD") {
            message.metadataSizeMb?.let { sz ->
                Text(
                    text = "Size: $sz MB • SHA-256: ${message.metadataSha256 ?: ""}",
                    color = Slate400,
                    fontSize = 11.sp
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                message.metadataApkUrl?.let { url ->
                    Button(
                        onClick = { onDownload(url, "${message.metadataJobId ?: "motaweri"}.apk") },
                        colors = ButtonDefaults.buttonColors(containerColor = Emerald500)
                    ) {
                        Text(if (isArabic) "تنزيل APK" else "Download APK", color = Slate950, fontWeight = FontWeight.Bold)
                    }
                }
                message.metadataAabUrl?.let { url ->
                    Button(
                        onClick = { onDownload(url, "${message.metadataJobId ?: "motaweri"}.aab") },
                        colors = ButtonDefaults.buttonColors(containerColor = Amber500)
                    ) {
                        Text(if (isArabic) "تنزيل AAB" else "Download AAB", color = Slate950, fontWeight = FontWeight.Bold)
                    }
                }
                if (platform == PlatformType.ANDROID && message.metadataAabUrl == null && message.metadataJobId != null) {
                    OutlinedButton(onClick = { onRequestAab(message.metadataJobId) }) {
                        Text(if (isArabic) "طلب AAB" else "Request AAB", color = Amber400)
                    }
                }
            }
        }
    }
}
