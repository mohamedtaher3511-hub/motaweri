package com.motaweri.app

import com.motaweri.app.data.ApiClientException
import com.motaweri.app.data.ApiErrorType
import com.motaweri.app.data.MotaweriApiClient
import com.motaweri.app.data.PlatformType
import com.motaweri.app.data.UserRole
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.net.ServerSocket

class MotaweriApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var baseUrl: String
    private val logs = mutableListOf<String>()
    private var lastAuthHeader: String? = null

    @Before
    fun setup() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path ?: "/"
                return when {
                    path == "/api/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json; charset=utf-8")
                        .setBody("""{"status":"OK","version":"2.0.0"}""")

                    path == "/api/users" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""[{"id":"usr_owner","name":"Owner","email":"o@test","role":"OWNER","freeTrialUsed":{"androidApp":true,"website":true}}]""")

                    path == "/api/quotas" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"gemini":{"requestsToday":12,"maxRequestsPerDay":1500},"githubActions":{"minutesUsedThisMonth":40,"maxFreeMinutes":2000},"storage":{"mbUsed":10.5,"maxMb":5120}}""")

                    path.startsWith("/api/projects") -> {
                        lastAuthHeader = request.getHeader("X-Motaweri-User-Id")
                        if (lastAuthHeader.isNullOrBlank()) {
                            MockResponse()
                                .setResponseCode(401)
                                .addHeader("Content-Type", "application/json")
                                .setBody("""{"error":"Unauthorized"}""")
                        } else {
                            MockResponse()
                                .setResponseCode(200)
                                .addHeader("Content-Type", "application/json")
                                .setBody("""[{"id":"proj_1","title":"Demo","description":"Desc","platform":"ANDROID","ownerId":"usr_owner","assignedToRole":"OWNER"}]""")
                        }
                    }

                    path == "/__cookie_check.html" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/html")
                        .setBody("""<!doctype html><html><head><title>Cookie check</title><script src="/_aistudio-iframe.js"></script></head><body>Gate</body></html>""")

                    path == "/gate/api/health" -> MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "$baseUrl/__cookie_check.html")
                        .addHeader("Content-Type", "text/html")
                        .setBody("<html><body>302 Found</body></html>")

                    path == "/html200/api/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/html; charset=utf-8")
                        .setBody("<!doctype html><html><body>SPA</body></html>")

                    path == "/empty/api/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("")

                    path == "/notfound/api/health" -> MockResponse()
                        .setResponseCode(404)
                        .addHeader("Content-Type", "text/html; charset=UTF-8")
                        .setBody("<html><title>404 Page not found</title></html>")

                    path == "/err500/api/health" -> MockResponse()
                        .setResponseCode(500)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"error":"Internal failure"}""")

                    path == "/malformed/api/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("{not-valid-json")

                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        baseUrl = server.url("").toString().trimEnd('/')
    }

    @After
    fun teardown() {
        server.shutdown()
    }

    @Test
    fun validJsonEndpointsParseAndSendUserAuthHeader() {
        val client = MotaweriApiClient(baseUrl, logSink = { logs.add(it) })
        val health = client.checkHealth()
        assertEquals("OK", health.getString("status"))

        val users = client.fetchUsers()
        assertEquals(1, users.size)
        assertEquals(UserRole.OWNER, users[0].role)

        val quotas = client.fetchQuotas()
        assertEquals(12, quotas.geminiRequestsToday)
        assertEquals(40, quotas.githubActionsMinutesUsed)

        val projects = client.fetchProjects("usr_owner", UserRole.OWNER)
        assertEquals(1, projects.size)
        assertEquals(PlatformType.ANDROID, projects[0].platform)
        assertEquals("usr_owner", lastAuthHeader)
    }

    @Test
    fun unauthenticatedProjectsCallReturns401Safely() {
        val client = MotaweriApiClient(baseUrl, logSink = { logs.add(it) })
        try {
            client.fetchProjects("", UserRole.REGULAR_CLIENT)
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.HTTP_UNAUTHORIZED, e.errorType)
            assertEquals(401, e.httpStatus)
        }
    }

    @Test
    fun redirectToCookieCheckHtmlThrowsAuthGateInsteadOfJsonException() {
        val client = MotaweriApiClient("$baseUrl/gate", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.AUTH_GATE_HTML, e.errorType)
            assertTrue(logs.any { it.contains("AUTH_GATE_HTML") })
        }
    }

    @Test
    fun directHtml200ResponseThrowsHtmlResponse() {
        val client = MotaweriApiClient("$baseUrl/html200", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.HTML_RESPONSE, e.errorType)
        }
    }

    @Test
    fun emptyResponseThrowsEmptyResponse() {
        val client = MotaweriApiClient("$baseUrl/empty", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.EMPTY_RESPONSE, e.errorType)
        }
    }

    @Test
    fun http404HtmlThrowsHttpNotFound() {
        val client = MotaweriApiClient("$baseUrl/notfound", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.HTTP_NOT_FOUND, e.errorType)
            assertEquals(404, e.httpStatus)
        }
    }

    @Test
    fun http500JsonThrowsHttpServerErrorWithMessage() {
        val client = MotaweriApiClient("$baseUrl/err500", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.HTTP_SERVER_ERROR, e.errorType)
            assertEquals(500, e.httpStatus)
            assertTrue(e.message.contains("Internal failure"))
        }
    }

    @Test
    fun malformedJsonThrowsInvalidJsonSafely() {
        val client = MotaweriApiClient("$baseUrl/malformed", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.INVALID_JSON, e.errorType)
        }
    }

    @Test
    fun unreachableServerThrowsNetworkError() {
        val closedPort = ServerSocket(0).use { it.localPort }
        val client = MotaweriApiClient("http://127.0.0.1:$closedPort", logSink = { logs.add(it) })
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.NETWORK_ERROR, e.errorType)
        }
    }

    @Test
    fun urlWithoutSchemeThrowsInvalidUrl() {
        val client = MotaweriApiClient("ais-dev-obtzzlv5cfaful5yfo4pc5-11245144438.europe-west2.run.app")
        try {
            client.checkHealth()
            fail("Expected ApiClientException")
        } catch (e: ApiClientException) {
            assertEquals(ApiErrorType.INVALID_URL, e.errorType)
        }
    }
}
