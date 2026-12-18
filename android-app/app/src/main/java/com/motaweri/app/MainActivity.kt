package com.motaweri.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import com.motaweri.app.data.UserRole
import com.motaweri.app.ui.MotaweriViewModel
import com.motaweri.app.ui.screens.AuthScreen
import com.motaweri.app.ui.screens.OwnerScreen
import com.motaweri.app.ui.screens.ProjectDetailScreen
import com.motaweri.app.ui.screens.ProjectsScreen
import com.motaweri.app.ui.screens.QuotasAndNotificationsScreen
import com.motaweri.app.ui.screens.SettingsScreen
import com.motaweri.app.ui.theme.Amber400
import com.motaweri.app.ui.theme.MotaweriTheme
import com.motaweri.app.ui.theme.Slate900
import com.motaweri.app.ui.theme.Slate950

class MainActivity : ComponentActivity() {
    private val requestPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                requestPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        setContent {
            MotaweriTheme {
                MotaweriRoot()
            }
        }
    }
}

private enum class AppTab {
    PROJECTS,
    OWNER,
    QUOTAS,
    SETTINGS
}

@Composable
fun MotaweriRoot(vm: MotaweriViewModel = viewModel()) {
    val state by vm.uiState.collectAsState()
    var activeTab by remember { mutableStateOf(AppTab.PROJECTS) }
    var inProjectDetail by remember { mutableStateOf(false) }

    val layoutDirection = if (state.isArabic) LayoutDirection.Rtl else LayoutDirection.Ltr
    CompositionLocalProvider(LocalLayoutDirection provides layoutDirection) {
        val currentUser = state.currentUser
        if (currentUser == null) {
            AuthScreen(
                state = state,
                onSignIn = { user, passcode ->
                    vm.signIn(user, passcode)
                    activeTab = AppTab.PROJECTS
                    inProjectDetail = false
                },
                onDismissPasscode = vm::dismissPasscodePrompt,
                onUpdateServerUrl = vm::updateServerUrl,
                onToggleLanguage = vm::toggleLanguage,
                onRetryConnect = vm::connectAndLoadUsers
            )
        } else if (inProjectDetail && state.selectedProject != null) {
            ProjectDetailScreen(
                state = state,
                onBack = { inProjectDetail = false },
                onSendMessage = vm::sendMessage,
                onStartConsultation = vm::startConsultation,
                onSubmitConsultation = vm::submitConsultation,
                onApproveSpec = vm::approveSpecAndBuild,
                onTogglePause = vm::togglePauseJob,
                onRequestAab = vm::requestAab,
                onApproveQuote = vm::approveQuote,
                onDownload = vm::enqueueDownload
            )
        } else {
            val ar = state.isArabic
            Scaffold(
                containerColor = Slate950,
                bottomBar = {
                    NavigationBar(containerColor = Slate900) {
                        NavigationBarItem(
                            selected = activeTab == AppTab.PROJECTS,
                            onClick = { activeTab = AppTab.PROJECTS },
                            icon = { Icon(Icons.Filled.Home, contentDescription = null, tint = Amber400) },
                            label = { Text(if (ar) "المشاريع" else "Projects") }
                        )
                        if (currentUser.role == UserRole.OWNER) {
                            NavigationBarItem(
                                selected = activeTab == AppTab.OWNER,
                                onClick = { activeTab = AppTab.OWNER },
                                icon = { Icon(Icons.Filled.Lock, contentDescription = null, tint = Amber400) },
                                label = { Text(if (ar) "المالك" else "Owner") }
                            )
                        }
                        NavigationBarItem(
                            selected = activeTab == AppTab.QUOTAS,
                            onClick = { activeTab = AppTab.QUOTAS },
                            icon = { Icon(Icons.Filled.Notifications, contentDescription = null, tint = Amber400) },
                            label = { Text(if (ar) "الحصص" else "Quotas") }
                        )
                        NavigationBarItem(
                            selected = activeTab == AppTab.SETTINGS,
                            onClick = { activeTab = AppTab.SETTINGS },
                            icon = { Icon(Icons.Filled.Settings, contentDescription = null, tint = Amber400) },
                            label = { Text(if (ar) "الإعدادات" else "Settings") }
                        )
                    }
                }
            ) { padding ->
                Box(modifier = Modifier.padding(padding)) {
                    when (activeTab) {
                        AppTab.PROJECTS -> ProjectsScreen(
                            state = state,
                            onSelectProject = { proj ->
                                vm.selectProject(proj.id)
                                inProjectDetail = true
                            },
                            onCreateProject = { title, desc, plat, onDone ->
                                vm.createProject(title, desc, plat) {
                                    onDone()
                                    inProjectDetail = true
                                }
                            },
                            onRefresh = vm::refreshWorkspace
                        )
                        AppTab.OWNER -> OwnerScreen(
                            state = state,
                            onSelectProject = { proj ->
                                vm.selectProject(proj.id)
                                inProjectDetail = true
                            },
                            onTogglePauseJob = vm::togglePauseJob
                        )
                        AppTab.QUOTAS -> QuotasAndNotificationsScreen(state = state)
                        AppTab.SETTINGS -> SettingsScreen(
                            state = state,
                            onToggleLanguage = vm::toggleLanguage,
                            onUpdateServerUrl = vm::updateServerUrl,
                            onSignOut = {
                                inProjectDetail = false
                                vm.signOut()
                            }
                        )
                    }
                }
            }
        }
    }
}
