package com.motaweri.app.ui.components

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.motaweri.app.data.BanjarGrowthStage
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.computeBanjarGrowthStage
import com.motaweri.app.ui.theme.Amber400
import com.motaweri.app.ui.theme.Emerald400
import com.motaweri.app.ui.theme.Emerald500
import com.motaweri.app.ui.theme.Red400
import com.motaweri.app.ui.theme.Slate400
import com.motaweri.app.ui.theme.Slate700
import com.motaweri.app.ui.theme.Slate800
import com.motaweri.app.ui.theme.Slate900
import kotlin.math.sin

@Composable
fun BanjarMiniSeedlingBadge(
    status: JobStatus,
    progressPercent: Int,
    testsPassed: Boolean,
    size: Dp = 44.dp
) {
    val stage = computeBanjarGrowthStage(status, progressPercent, testsPassed)
    Box(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(12.dp))
            .background(Slate800)
            .border(
                width = 1.dp,
                color = when (status) {
                    JobStatus.FAILED -> Red400
                    JobStatus.COMPLETED -> Emerald400
                    else -> Amber400.copy(alpha = 0.5f)
                },
                shape = RoundedCornerShape(12.dp)
            ),
        contentAlignment = Alignment.Center
    ) {
        SeedlingCanvas(
            stage = stage,
            progressPercent = progressPercent,
            isPaused = status == JobStatus.PAUSED,
            isFailed = status == JobStatus.FAILED,
            modifier = Modifier.size(size * 0.85f)
        )
    }
}

@Composable
fun BanjarWaitingPanel(
    status: JobStatus,
    progressPercent: Int,
    currentStepMessage: String,
    testsPassed: Boolean,
    isArabic: Boolean,
    modifier: Modifier = Modifier
) {
    val stage = computeBanjarGrowthStage(status, progressPercent, testsPassed)
    val stageTitle = when (stage) {
        BanjarGrowthStage.STAGE_1_GERMINATING ->
            if (isArabic) "المرحلة ١: إنبات البذرة وتهيئة الأساس" else "Stage 1: Germinating Core Seed"
        BanjarGrowthStage.STAGE_2_GROWING_ROOTS ->
            if (isArabic) "المرحلة ٢: تمدد الجذور ونمو الساق البرمجية" else "Stage 2: Growing Roots & Architecture"
        BanjarGrowthStage.STAGE_3_FULL_PLANT ->
            if (isArabic) "المرحلة ٣: نبتة مكتملة — البناء والاختبارات ناجحة" else "Stage 3: Full Bloom — Verified Ready"
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(Brush.horizontalGradient(listOf(Slate900, Slate800)))
            .border(1.dp, Slate700, RoundedCornerShape(16.dp))
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        SeedlingCanvas(
            stage = stage,
            progressPercent = progressPercent,
            isPaused = status == JobStatus.PAUSED,
            isFailed = status == JobStatus.FAILED,
            modifier = Modifier.size(86.dp)
        )
        Spacer(modifier = Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = if (isArabic) "بَنْجَر | BANJAR" else "BANJAR Agent",
                    color = Amber400,
                    fontWeight = FontWeight.Bold,
                    fontSize = 13.sp
                )
                Text(
                    text = "$progressPercent%",
                    color = if (status == JobStatus.FAILED) Red400 else Emerald400,
                    fontWeight = FontWeight.Bold,
                    fontSize = 14.sp
                )
            }
            Text(
                text = stageTitle,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = Color.White
            )
            Text(
                text = currentStepMessage,
                style = MaterialTheme.typography.bodySmall,
                color = Slate400,
                maxLines = 2
            )
            LinearProgressIndicator(
                progress = { (progressPercent.coerceIn(0, 100)) / 100f },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .clip(RoundedCornerShape(4.dp)),
                color = if (status == JobStatus.FAILED) Red400 else Emerald500,
                trackColor = Slate700
            )
        }
    }
}

@Composable
private fun SeedlingCanvas(
    stage: BanjarGrowthStage,
    progressPercent: Int,
    isPaused: Boolean,
    isFailed: Boolean,
    modifier: Modifier = Modifier
) {
    val infiniteTransition = rememberInfiniteTransition(label = "banjar_sway")
    val swayPhase by infiniteTransition.animateFloat(
        initialValue = 0f,
        targetValue = (Math.PI * 2).toFloat(),
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 2800, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Restart
        ),
        label = "sway"
    )
    val growthTarget = (progressPercent.coerceIn(5, 100)) / 100f
    val animatedGrowth by animateFloatAsState(
        targetValue = growthTarget,
        animationSpec = tween(durationMillis = 700),
        label = "growth"
    )

    Canvas(modifier = modifier) {
        val w = size.width
        val h = size.height
        val cx = w * 0.5f
        val groundY = h * 0.72f
        val swayOffset = if (isPaused || isFailed) 0f else sin(swayPhase) * w * 0.045f

        val soilPath = Path().apply {
            moveTo(w * 0.14f, groundY + h * 0.06f)
            quadraticTo(cx, groundY - h * 0.06f, w * 0.86f, groundY + h * 0.06f)
            lineTo(w * 0.86f, h * 0.94f)
            lineTo(w * 0.14f, h * 0.94f)
            close()
        }
        drawPath(soilPath, color = Color(0xFF4B3621))
        drawLine(
            color = Color(0xFF785735),
            start = Offset(w * 0.16f, groundY + h * 0.05f),
            end = Offset(w * 0.84f, groundY + h * 0.05f),
            strokeWidth = 2.5f
        )

        val rootReach = when (stage) {
            BanjarGrowthStage.STAGE_1_GERMINATING -> h * 0.08f
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS -> h * 0.15f
            BanjarGrowthStage.STAGE_3_FULL_PLANT -> h * 0.19f
        }
        val rootColor = Amber400.copy(alpha = 0.75f)
        drawLine(
            color = rootColor,
            start = Offset(cx, groundY + h * 0.03f),
            end = Offset(cx - w * 0.14f, groundY + rootReach),
            strokeWidth = 2.5f,
            cap = StrokeCap.Round
        )
        drawLine(
            color = rootColor,
            start = Offset(cx, groundY + h * 0.03f),
            end = Offset(cx + w * 0.14f, groundY + rootReach),
            strokeWidth = 2.5f,
            cap = StrokeCap.Round
        )

        drawCircle(
            color = if (isFailed) Red400 else Amber400,
            radius = w * 0.065f,
            center = Offset(cx, groundY + h * 0.01f)
        )

        val stemHeight = when (stage) {
            BanjarGrowthStage.STAGE_1_GERMINATING -> h * (0.14f + 0.12f * animatedGrowth)
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS -> h * (0.28f + 0.16f * animatedGrowth)
            BanjarGrowthStage.STAGE_3_FULL_PLANT -> h * 0.50f
        }
        val tipX = cx + swayOffset
        val tipY = groundY - stemHeight
        val stemColor = if (isFailed) Red400 else Emerald400

        val stemPath = Path().apply {
            moveTo(cx, groundY)
            quadraticTo(cx + swayOffset * 0.4f, groundY - stemHeight * 0.5f, tipX, tipY)
        }
        drawPath(
            path = stemPath,
            color = stemColor,
            style = Stroke(width = w * 0.055f, cap = StrokeCap.Round)
        )

        val leafRadius = if (stage == BanjarGrowthStage.STAGE_1_GERMINATING) w * 0.11f else w * 0.16f
        val leftLeaf = Path().apply {
            moveTo(tipX, tipY + h * 0.03f)
            quadraticTo(tipX - leafRadius * 1.4f, tipY - leafRadius * 0.8f, tipX - leafRadius * 1.6f, tipY + h * 0.05f)
            quadraticTo(tipX - leafRadius * 0.6f, tipY + h * 0.09f, tipX, tipY + h * 0.03f)
            close()
        }
        val rightLeaf = Path().apply {
            moveTo(tipX, tipY + h * 0.03f)
            quadraticTo(tipX + leafRadius * 1.4f, tipY - leafRadius * 0.8f, tipX + leafRadius * 1.6f, tipY + h * 0.05f)
            quadraticTo(tipX + leafRadius * 0.6f, tipY + h * 0.09f, tipX, tipY + h * 0.03f)
            close()
        }
        drawPath(leftLeaf, color = stemColor)
        drawPath(rightLeaf, color = Emerald500)

        if (stage != BanjarGrowthStage.STAGE_1_GERMINATING) {
            val midY = groundY - stemHeight * 0.45f
            val midX = cx + swayOffset * 0.45f
            val sideLeaf = Path().apply {
                moveTo(midX, midY)
                quadraticTo(midX + w * 0.18f, midY - h * 0.08f, midX + w * 0.16f, midY + h * 0.04f)
                close()
            }
            drawPath(sideLeaf, color = Emerald400)
        }

        if (stage == BanjarGrowthStage.STAGE_3_FULL_PLANT && !isFailed) {
            drawCircle(
                color = Amber400,
                radius = w * 0.08f,
                center = Offset(tipX, tipY - h * 0.04f)
            )
            drawCircle(
                color = Color.White.copy(alpha = 0.7f),
                radius = w * 0.03f,
                center = Offset(tipX, tipY - h * 0.04f)
            )
        }
    }
}
