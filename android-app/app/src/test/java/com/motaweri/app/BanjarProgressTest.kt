package com.motaweri.app

import com.motaweri.app.data.BanjarGrowthStage
import com.motaweri.app.data.JobStatus
import com.motaweri.app.data.computeBanjarGrowthStage
import org.junit.Assert.assertEquals
import org.junit.Test

class BanjarProgressTest {
    @Test
    fun earlyConsultationIsStage1() {
        assertEquals(
            BanjarGrowthStage.STAGE_1_GERMINATING,
            computeBanjarGrowthStage(JobStatus.CONSULTATION, 15, testsPassed = false)
        )
    }

    @Test
    fun midExecutionIsStage2() {
        assertEquals(
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS,
            computeBanjarGrowthStage(JobStatus.GENERATING_CODE, 60, testsPassed = false)
        )
    }

    @Test
    fun completedWithoutTestsNeverReachesStage3() {
        assertEquals(
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS,
            computeBanjarGrowthStage(JobStatus.COMPLETED, 100, testsPassed = false)
        )
    }

    @Test
    fun failedJobNeverReachesStage3() {
        assertEquals(
            BanjarGrowthStage.STAGE_2_GROWING_ROOTS,
            computeBanjarGrowthStage(JobStatus.FAILED, 100, testsPassed = true)
        )
    }

    @Test
    fun verifiedCompletionReachesStage3() {
        assertEquals(
            BanjarGrowthStage.STAGE_3_FULL_PLANT,
            computeBanjarGrowthStage(JobStatus.COMPLETED, 100, testsPassed = true)
        )
    }
}
