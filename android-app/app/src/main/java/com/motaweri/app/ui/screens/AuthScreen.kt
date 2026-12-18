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
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.UserAccount
import com.motaweri.app.data.UserRole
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
fun AuthScreen(
    state: MainUiState,
    onSignIn: (UserAccount, String?) -> Unit,
    onDismissPasscode: () -> Unit,
    onUpdateServerUrl: (String) -> Unit,
    onToggleLanguage: (Boolean) -> Unit,
    onRetryConnect: () -> Unit
) {
    var serverInput by remember(state.serverUrl) { mutableStateOf(state.serverUrl) }
    var passcodeInput by remember(state.pendingPasscodeUser?.id) { mutableStateOf("") }
    val ar = state.isArabic

    state.pendingPasscodeUser?.let { ownerUser ->
        AlertDialog(
            onDismissRequest = onDismissPasscode,
            title = {
                Text(
                    text = if (ar) "رمز وصول المالك" else "Owner Access Code",
                    color = Color.White
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = if (ar) "أدخل رمز الوصول الخاص بحساب ${ownerUser.name}"
                        else "Enter access code for ${ownerUser.name}",
                        color = Slate400,
                        fontSize = 13.sp
                    )
                    OutlinedTextField(
                        value = passcodeInput,
                        onValueChange = { passcodeInput = it },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        label = { Text(if (ar) "رمز الوصول" else "Access Code") }
                    )
                    state.errorMessage?.let { err ->
                        Text(text = err, color = Red400, fontSize = 12.sp)
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = { onSignIn(ownerUser, passcodeInput) },
                    colors = ButtonDefaults.buttonColors(containerColor = Amber500)
                ) {
                    Text(if (ar) "دخول" else "Sign In", color = Slate950, fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissPasscode) {
                    Text(if (ar) "إلغاء" else "Cancel", color = Amber400)
                }
            },
            containerColor = Slate900
        )
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(Slate950)
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    BanjarMiniSeedlingBadge(
                        status = JobStatus.GENERATING_CODE,
                        progressPercent = 45,
                        testsPassed = false
                    )
                    Spacer(modifier = Modifier.width(12.dp))
                    Column {
                        Text(
                            text = "مُطوّري | MOTAWERI",
                            color = Color.White,
                            fontSize = 20.sp,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = if (ar) "مصنع التطبيقات والمواقع عبر الوكيل بَنْجَر"
                            else "App & Web Studio Powered by BANJAR",
                            color = Amber400,
                            fontSize = 12.sp
                        )
                    }
                }
                TextButton(onClick = { onToggleLanguage(!ar) }) {
                    Text(text = if (ar) "EN" else "عربي", color = Amber400)
                }
            }
        }

        item {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(Slate900)
                    .border(1.dp, Slate700, RoundedCornerShape(14.dp))
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(
                    text = if (ar) "عنوان خادم المنصة (Backend URL)" else "Platform Backend URL",
                    color = Slate400,
                    fontSize = 12.sp
                )
                OutlinedTextField(
                    value = serverInput,
                    onValueChange = { serverInput = it },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = if (state.connectionOk) {
                            if (ar) "متصل بالخادم" else "Server Connected"
                        } else {
                            if (ar) "غير متصل بالخادم" else "Disconnected"
                        },
                        color = if (state.connectionOk) Emerald400 else Red400,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    OutlinedButton(onClick = {
                        onUpdateServerUrl(serverInput)
                    }) {
                        Icon(Icons.Filled.Refresh, contentDescription = null, tint = Amber400)
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(if (ar) "اتصال" else "Connect", color = Color.White)
                    }
                }
                state.errorMessage?.let { err ->
                    Text(text = err, color = Red400, fontSize = 12.sp)
                }
            }
        }

        item {
            Text(
                text = if (ar) "اختر الحساب للدخول" else "Select Account to Sign In",
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = 16.sp
            )
        }

        if (state.isLoading) {
            item {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.Center
                ) {
                    CircularProgressIndicator(color = Amber500)
                }
            }
        }

        items(state.availableUsers) { user ->
            val icon = when (user.role) {
                UserRole.OWNER -> Icons.Filled.Lock
                UserRole.VIP_CLIENT -> Icons.Filled.Star
                UserRole.REGULAR_CLIENT -> Icons.Filled.Person
            }
            val roleLabel = when (user.role) {
                UserRole.OWNER -> if (ar) "حساب المالك الوحيد (صلاحيات كاملة)" else "Platform Owner (Full Access)"
                UserRole.VIP_CLIENT -> if (ar) "عميل خاص (VIP)" else "VIP Client"
                UserRole.REGULAR_CLIENT -> if (ar) "عميل عادي (تجربة مجانية)" else "Regular Client (Free Trial)"
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(Slate800)
                    .border(1.dp, Slate700, RoundedCornerShape(14.dp))
                    .clickable { onSignIn(user, null) }
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(icon, contentDescription = null, tint = Amber400)
                Spacer(modifier = Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(user.name, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 15.sp)
                    Text(roleLabel, color = Slate400, fontSize = 12.sp)
                    if (user.email.isNotBlank()) {
                        Text(user.email, color = Slate400, fontSize = 11.sp)
                    }
                }
                Button(
                    onClick = { onSignIn(user, null) },
                    colors = ButtonDefaults.buttonColors(containerColor = Amber500)
                ) {
                    Text(if (ar) "دخول" else "Enter", color = Slate950, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}
