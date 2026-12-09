package com.motaweri.app.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val Slate950 = Color(0xFF090D16)
val Slate900 = Color(0xFF0F172A)
val Slate800 = Color(0xFF1E293B)
val Slate700 = Color(0xFF334155)
val Slate400 = Color(0xFF94A3B8)
val Slate100 = Color(0xFFF1F5F9)

val Amber500 = Color(0xFFF59E0B)
val Amber400 = Color(0xFFFBBF24)
val Emerald500 = Color(0xFF10B981)
val Emerald400 = Color(0xFF34D399)
val Red400 = Color(0xFFF87171)

private val MotaweriDarkScheme = darkColorScheme(
    primary = Amber500,
    onPrimary = Slate950,
    secondary = Emerald500,
    onSecondary = Slate950,
    background = Slate950,
    onBackground = Slate100,
    surface = Slate900,
    onSurface = Slate100,
    surfaceVariant = Slate800,
    onSurfaceVariant = Slate400,
    outline = Slate700,
    error = Red400
)

@Composable
fun MotaweriTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = MotaweriDarkScheme,
        content = content
    )
}
