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
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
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
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.PlatformType
import com.motaweri.app.data.Project
import com.motaweri.app.ui.MainUiState
import com.motaweri.app.ui.components.BanjarMiniSeedlingBadge
import com.motaweri.app.ui.theme.Amber400
import com.motaweri.app.ui.theme.Amber500
import com.motaweri.app.ui.theme.Emerald400
import com.motaweri.app.ui.theme.Red400
import com.motaweri.app.ui.theme.Slate400
import com.motaweri.app.ui.theme.Slate700
import com.motaweri.app.ui.theme.Slate800
import com.motaweri.app.ui.theme.Slate900
import com.motaweri.app.ui.theme.Slate950

@Composable
fun ProjectsScreen(
    state: MainUiState,
    onSelectProject: (Project) -> Unit,
    onCreateProject: (title: String, description: String, platform: PlatformType, onDone: () -> Unit) -> Unit,
    onRefresh: () -> Unit
) {
    val ar = state.isArabic
    var showCreateDialog by remember { mutableStateOf(false) }

    Scaffold(
        containerColor = Slate950,
        floatingActionButton = {
            FloatingActionButton(
                onClick = { showCreateDialog = true },
                containerColor = Amber500,
                contentColor = Slate950
            ) {
                Icon(Icons.Filled.Add, contentDescription = if (ar) "مشروع جديد" else "New Project")
            }
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(16.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column {
                    Text(
                        text = if (ar) "مشاريعي في مُطوّري" else "MOTAWERI Projects",
                        color = Color.White,
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        text = state.currentUser?.name ?: "",
                        color = Amber400,
                        fontSize = 12.sp
                    )
                }
                IconButton(onClick = onRefresh) {
                    Icon(Icons.Filled.Refresh, contentDescription = null, tint = Amber400)
                }
            }

            state.errorMessage?.let { err ->
                Text(
                    text = err,
                    color = Red400,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(vertical = 6.dp)
                )
            }

            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(top = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                if (state.projects.isEmpty()) {
                    item {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(16.dp))
                                .background(Slate900)
                                .border(1.dp, Slate700, RoundedCornerShape(16.dp))
                                .padding(20.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(
                                text = if (ar) "لا توجد مشاريع بعد" else "No projects yet",
                                color = Color.White,
                                fontWeight = FontWeight.Bold
                            )
                            Text(
                                text = if (ar) "اضغط على (+) لإنشاء تطبيق Android أو موقع ويب مع بَنْجَر."
                                else "Tap (+) to create an Android app or website with BANJAR.",
                                color = Slate400,
                                fontSize = 13.sp
                            )
                        }
                    }
                }

                items(state.projects) { proj ->
                    val job = proj.currentJobId?.let { state.projectJobs[it] }
                    val status = job?.status ?: JobStatus.CONSULTATION
                    val progress = job?.progressPercent ?: 5
                    val testsPassed = job?.testReport?.let {
                        it.unitTestsPassed == it.unitTestsTotal && it.lintErrors == 0 && it.securityAuditPassed
                    } ?: false

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(Slate900)
                            .border(1.dp, Slate700, RoundedCornerShape(16.dp))
                            .clickable { onSelectProject(proj) }
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        BanjarMiniSeedlingBadge(
                            status = status,
                            progressPercent = progress,
                            testsPassed = testsPassed
                        )
                        Spacer(modifier = Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = proj.title,
                                    color = Color.White,
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 15.sp
                                )
                                Text(
                                    text = proj.platform.name,
                                    color = Amber400,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                            Text(
                                text = proj.description,
                                color = Slate400,
                                fontSize = 12.sp,
                                maxLines = 2
                            )
                            Text(
                                text = job?.currentStepMessage
                                    ?: if (ar) "جاهز لبدء المشاورة الفنية" else "Ready to start consultation",
                                color = Emerald400,
                                fontSize = 12.sp
                            )
                        }
                    }
                }
            }
        }
    }

    if (showCreateDialog) {
        CreateProjectDialog(
            isArabic = ar,
            onDismiss = { showCreateDialog = false },
            onCreate = { title, desc, plat ->
                onCreateProject(title, desc, plat) {
                    showCreateDialog = false
                }
            }
        )
    }
}

@Composable
private fun CreateProjectDialog(
    isArabic: Boolean,
    onDismiss: () -> Unit,
    onCreate: (String, String, PlatformType) -> Unit
) {
    var title by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var platform by remember { mutableStateOf(PlatformType.ANDROID) }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = Slate900,
        title = {
            Text(
                text = if (isArabic) "إنشاء مشروع جديد" else "Create New Project",
                color = Color.White,
                fontWeight = FontWeight.Bold
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text(if (isArabic) "اسم المشروع" else "Project Title") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = { Text(if (isArabic) "وصف الفكرة والمتطلبات" else "Idea & Requirements") },
                    minLines = 3,
                    modifier = Modifier.fillMaxWidth()
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    listOf(PlatformType.ANDROID, PlatformType.WEB).forEach { p ->
                        val selected = platform == p
                        Button(
                            onClick = { platform = p },
                            modifier = Modifier.weight(1f),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = if (selected) Amber500 else Slate800
                            )
                        ) {
                            Text(
                                text = p.name,
                                color = if (selected) Slate950 else Color.White,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (title.isNotBlank() && description.isNotBlank()) {
                        onCreate(title.trim(), description.trim(), platform)
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = Amber500)
            ) {
                Text(if (isArabic) "إنشاء" else "Create", color = Slate950, fontWeight = FontWeight.Bold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(if (isArabic) "إلغاء" else "Cancel", color = Slate400)
            }
        }
    )
}
