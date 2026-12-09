package com.motaweri.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.Project
import com.motaweri.app.ui.MainUiState
import com.motaweri.app.ui.theme.Amber400
import com.motaweri.app.ui.theme.Amber500
import com.motaweri.app.ui.theme.Emerald400
import com.motaweri.app.ui.theme.Emerald500
import com.motaweri.app.ui.theme.Red400
import com.motaweri.app.ui.theme.Slate400
import com.motaweri.app.ui.theme.Slate700
import com.motaweri.app.ui.theme.Slate800
import com.motaweri.app.ui.theme.Slate900
import com.motaweri.app.ui.theme.Slate950

@Composable
fun OwnerScreen(
    state: MainUiState,
    onSelectProject: (Project) -> Unit,
    onTogglePauseJob: (String) -> Unit
) {
    val ar = state.isArabic
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(Slate950)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text(
                text = if (ar) "مركز قيادة المالك" else "Owner Control Center",
                color = Color.White,
                fontSize = 20.sp,
                fontWeight = FontWeight.Bold
            )
            Text(
                text = if (ar) "مراجعة جميع المشاريع وإدارة المهام الجارية"
                else "Monitor all client projects and background jobs",
                color = Slate400,
                fontSize = 12.sp
            )
        }
        items(state.projects) { proj ->
            val job = proj.currentJobId?.let { state.projectJobs[it] }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(Slate900)
                    .border(1.dp, Slate700, RoundedCornerShape(14.dp))
                    .clickable { onSelectProject(proj) }
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(proj.title, color = Color.White, fontWeight = FontWeight.Bold)
                    Text(proj.assignedToRole.name, color = Amber400, fontSize = 11.sp)
                }
                if (job != null) {
                    Text("${job.status.name} • ${job.progressPercent}%", color = Emerald400, fontSize = 12.sp)
                    OutlinedButton(onClick = { onTogglePauseJob(job.id) }) {
                        Text(
                            text = if (job.status == JobStatus.PAUSED) {
                                if (ar) "استئناف المهمة" else "Resume Job"
                            } else {
                                if (ar) "إيقاف مؤقت" else "Pause Job"
                            },
                            color = Color.White
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun QuotasAndNotificationsScreen(state: MainUiState) {
    val ar = state.isArabic
    val q = state.quotas

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(Slate950)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text(
                text = if (ar) "الحصص المجانية والإشعارات" else "Free-Tier Quotas & Alerts",
                color = Color.White,
                fontSize = 20.sp,
                fontWeight = FontWeight.Bold
            )
        }
        if (q != null) {
            item { QuotaRow("Gemini API", q.geminiRequestsToday, q.geminiDailyLimit) }
            item { QuotaRow("GitHub Actions (min)", q.githubActionsMinutesUsed, q.githubActionsMaxMinutes) }
            item { QuotaRow("QStash Queue", q.qstashMessagesToday, q.qstashDailyLimit) }
        }
        item {
            Text(
                text = if (ar) "سجل الإشعارات" else "Notification History",
                color = Amber400,
                fontWeight = FontWeight.Bold,
                fontSize = 15.sp
            )
        }
        items(state.notifications) { n ->
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(Slate900)
                    .border(1.dp, Slate700, RoundedCornerShape(12.dp))
                    .padding(12.dp)
            ) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(n.title, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                    Text(n.timestamp, color = Slate400, fontSize = 11.sp)
                }
                Text(n.body, color = Slate400, fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun QuotaRow(label: String, used: Int, max: Int) {
    val ratio = if (max > 0) (used.toFloat() / max.toFloat()).coerceIn(0f, 1f) else 0f
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Slate900)
            .border(1.dp, Slate700, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(label, color = Color.White, fontWeight = FontWeight.SemiBold)
            Text("$used / $max", color = if (ratio > 0.85f) Red400 else Emerald400, fontSize = 12.sp)
        }
        LinearProgressIndicator(
            progress = { ratio },
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(RoundedCornerShape(4.dp)),
            color = if (ratio > 0.85f) Red400 else Emerald500,
            trackColor = Slate800
        )
    }
}

@Composable
fun SettingsScreen(
    state: MainUiState,
    onToggleLanguage: (Boolean) -> Unit,
    onUpdateServerUrl: (String) -> Unit,
    onSignOut: () -> Unit
) {
    val ar = state.isArabic
    var urlInput by remember(state.serverUrl) { mutableStateOf(state.serverUrl) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Slate950)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        Text(
            text = if (ar) "الإعدادات والاتصال" else "Settings & Connection",
            color = Color.White,
            fontSize = 20.sp,
            fontWeight = FontWeight.Bold
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(Slate900)
                .border(1.dp, Slate700, RoundedCornerShape(12.dp))
                .padding(14.dp),
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(if (ar) "اللغة: العربية (RTL)" else "Language: English (LTR)", color = Color.White)
            OutlinedButton(onClick = { onToggleLanguage(!ar) }) {
                Text(if (ar) "Switch to EN" else "التحويل للعربية", color = Amber400)
            }
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(Slate900)
                .border(1.dp, Slate700, RoundedCornerShape(12.dp))
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(if (ar) "رابط الخادم" else "Backend Server URL", color = Slate400, fontSize = 12.sp)
            OutlinedTextField(
                value = urlInput,
                onValueChange = { urlInput = it },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true
            )
            Button(
                onClick = { onUpdateServerUrl(urlInput) },
                colors = ButtonDefaults.buttonColors(containerColor = Amber500)
            ) {
                Text(if (ar) "حفظ الرابط" else "Save Server URL", color = Slate950, fontWeight = FontWeight.Bold)
            }
        }
        Button(
            onClick = onSignOut,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(containerColor = Red400)
        ) {
            Text(if (ar) "تسجيل الخروج" else "Sign Out", color = Slate950, fontWeight = FontWeight.Bold)
        }
    }
}
