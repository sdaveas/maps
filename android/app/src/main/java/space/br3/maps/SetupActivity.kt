package space.br3.maps

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.Spinner
import android.widget.TextView
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class SetupActivity : Activity() {
    private lateinit var serverUrlInput: EditText
    private lateinit var tokenInput: EditText
    private lateinit var langSpinner: Spinner
    private lateinit var testButton: Button
    private lateinit var diagnosticsButton: Button
    private lateinit var pendingView: TextView
    private lateinit var aaLogView: TextView
    private lateinit var statusView: TextView
    private lateinit var ashMessageInput: EditText
    private lateinit var ashSendButton: Button
    private lateinit var searchQueryInput: EditText
    private lateinit var searchSendButton: Button

    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_setup)

        serverUrlInput = findViewById(R.id.server_url)
        tokenInput = findViewById(R.id.ash_token)
        langSpinner = findViewById(R.id.lang_spinner)
        testButton = findViewById(R.id.test_button)
        diagnosticsButton = findViewById(R.id.location_diagnostics)
        pendingView = findViewById(R.id.pending_destination)
        aaLogView = findViewById(R.id.aa_log_view)
        statusView = findViewById(R.id.status)
        ashMessageInput = findViewById(R.id.ash_message)
        ashSendButton = findViewById(R.id.ash_send)
        searchQueryInput = findViewById(R.id.search_query)
        searchSendButton = findViewById(R.id.search_send)

        serverUrlInput.setText(Prefs.serverUrl(this))
        tokenInput.setText(Prefs.ashToken(this))

        val adapter = ArrayAdapter.createFromResource(
            this,
            R.array.languages,
            android.R.layout.simple_spinner_item
        )
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        langSpinner.adapter = adapter
        langSpinner.setSelection(if (Prefs.lang(this) == "el-GR") 0 else 1)

        findViewById<Button>(R.id.save_button).setOnClickListener { save() }
        testButton.setOnClickListener { runTest() }
        ashSendButton.setOnClickListener { sendAshMessage() }
        searchSendButton.setOnClickListener { sendSearch() }
        diagnosticsButton.setOnClickListener {
            statusView.text = LocationHub.lastKnownSummary(this)
        }
        findViewById<Button>(R.id.aa_log_refresh).setOnClickListener { refreshAaLog() }
        findViewById<Button>(R.id.aa_log_clear).setOnClickListener {
            AaLog.clear(this)
            refreshAaLog()
        }

        statusView.text = "Configure the server and Ash token, then connect the phone to the car."
        refreshPending()
        refreshAaLog()
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        refreshPending()
        refreshAaLog()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onDestroy() {
        mainHandler.removeCallbacksAndMessages(null)
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun refreshPending() {
        val lines = ArrayList<String>()
        val p = Prefs.pendingNav(this)
        lines.add(
            if (p == null) {
                "Pending destination: none"
            } else {
                "Pending destination: ${p.label} (${p.mode.label}, ${if (p.autoStart) "starts guidance" else "route preview"})"
            }
        )
        val search = Prefs.pendingSearch(this)
        lines.add(
            if (search == null) {
                "Pending search: none"
            } else {
                "Pending search: \"${search.query}\" (${search.places.size} result${if (search.places.size == 1) "" else "s"})"
            }
        )
        val ash = Prefs.pendingAsh(this)
        lines.add(if (ash == null) "Pending Ask Ash: none" else "Pending Ask Ash: ${ash.take(80)}")
        val micGranted = checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        lines.add(
            if (micGranted) "Mic permission: granted"
            else "Mic permission: not granted (requested in the car when Ask Ash starts)"
        )
        pendingView.text = lines.joinToString("\n")
    }

    private fun refreshAaLog() {
        val text = AaLog.display(this)
        aaLogView.text = text.ifBlank { getString(R.string.setup_aa_log_empty) }
    }

    private fun sendAshMessage() {
        val text = ashMessageInput.text.toString().trim()
        if (text.isEmpty()) {
            statusView.text = "Enter an Ask Ash message"
            return
        }
        Prefs.savePendingAsh(this, text)
        ashMessageInput.setText("")
        refreshPending()
        statusView.text = "Pending Ask Ash message saved. Open br3 Maps in the car."
    }

    private fun sendSearch() {
        val query = searchQueryInput.text.toString().trim()
        if (query.isEmpty()) {
            statusView.text = "Enter a search query"
            return
        }
        val base = Prefs.serverUrl(this)
        searchSendButton.isEnabled = false
        statusView.text = "Searching for \"$query\"…"
        executor.execute {
            val places = try {
                Net.searchPlaces(base, query, 5)
            } catch (e: Exception) {
                null
            }
            mainHandler.post {
                if (isDestroyed) return@post
                searchSendButton.isEnabled = true
                if (places == null) {
                    statusView.text = "Search failed. Try again."
                } else if (places.isEmpty()) {
                    statusView.text = "No places found inside Greece coverage for \"$query\"."
                } else {
                    Prefs.savePendingSearch(this, PendingSearch(query, places.take(5)))
                    searchQueryInput.setText("")
                    refreshPending()
                    statusView.text = "Pending search saved: ${places.size} result${if (places.size == 1) "" else "s"} for \"$query\". Open br3 Maps in the car."
                }
            }
        }
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val parsed = IntentCore.parse(intent.action, intent.dataString) ?: return
        val q = parsed.query ?: return
        if (parsed.addStop || q.addStop) {
            statusView.text = "Adding a stop is not supported. Start a new navigation instead."
            return
        }
        if (q.lat != null && q.lon != null) {
            val label = q.label?.takeIf { it.isNotBlank() } ?: Geo.coordLabel(q.lat, q.lon)
            Prefs.savePendingNav(this, PendingNav(q.lat, q.lon, label, q.mode, q.autoStart))
            refreshPending()
            statusView.text = "Pending destination saved: $label. Open br3 Maps in the car."
            return
        }
        val query = q.query?.trim().orEmpty()
        if (query.isEmpty()) {
            statusView.text = "Could not find destination"
            return
        }
        statusView.text = "Finding destination for \"$query\"…"
        val base = Prefs.serverUrl(this)
        val mode = q.mode
        val autoStart = q.autoStart
        executor.execute {
            val result = try {
                Net.geocode(base, query)
            } catch (e: Exception) {
                null
            }
            mainHandler.post {
                if (isDestroyed) return@post
                if (result == null) {
                    statusView.text = "Could not find destination"
                } else {
                    val pending = PendingNav(result.lat, result.lon, result.label, mode, autoStart)
                    Prefs.savePendingNav(this, pending)
                    refreshPending()
                    statusView.text = "Pending destination saved: ${result.label}. Open br3 Maps in the car."
                }
            }
        }
    }

    private fun save() {
        val url = normalizeServerUrl(serverUrlInput.text.toString())
        if (url == null) {
            statusView.text = invalidUrlMessage()
            return
        }
        Prefs.setServerUrl(this, url)
        Prefs.setAshToken(this, tokenInput.text.toString().trim())
        Prefs.setLang(this, if (langSpinner.selectedItemPosition == 0) "el-GR" else "en-US")
        serverUrlInput.setText(url)
        statusView.text = "Saved. Connect the phone to the car and open br3 Maps."
    }

    private fun runTest() {
        val base = normalizeServerUrl(serverUrlInput.text.toString())
        if (base == null) {
            statusView.text = invalidUrlMessage()
            return
        }
        val token = tokenInput.text.toString().trim()
        val sessionId = Prefs.ashSessionId(this)
        testButton.isEnabled = false
        statusView.text = "Testing…"
        executor.execute {
            val result = try {
                val tilesBody = fetchText("$base/tiles/current.json")
                val file = JSONObject(tilesBody).optString("file")
                val tilesMessage = if (file.isNotBlank()) {
                    "Tiles: $file"
                } else {
                    "Tiles: response has no file field"
                }
                val healthCode = fetchStatus("$base/ash/health")
                val healthMessage = if (healthCode in 200..299) {
                    "Ash gateway: reachable"
                } else {
                    "Ash gateway: HTTP $healthCode"
                }
                val tokenMessage = try {
                    val resp = Net.postJson(base, "/ash/command", token, AshCore.buildPingBody(sessionId))
                    when {
                        resp.code == 401 -> "Token: invalid (HTTP 401)"
                        resp.code in 200..299 -> "Token: valid"
                        else -> {
                            val detail = Net.errorText(resp.body, resp.body?.trim()?.take(160).orEmpty())
                            "Token: error HTTP ${resp.code}" + if (detail.isNotBlank()) " — $detail" else ""
                        }
                    }
                } catch (e: Exception) {
                    "Token: error (${e.message ?: e.javaClass.simpleName})"
                }
                "$tilesMessage\n$healthMessage\n$tokenMessage"
            } catch (e: Exception) {
                "Test failed: ${e.message ?: e.javaClass.simpleName}"
            }
            mainHandler.post {
                if (isDestroyed) return@post
                statusView.text = result
                testButton.isEnabled = true
            }
        }
    }

    private fun normalizeServerUrl(raw: String): String? {
        val value = raw.trim().trimEnd('/')
        if (value.isEmpty()) return null
        val uri = Uri.parse(value)
        if (uri.host.isNullOrBlank()) return null
        return when (uri.scheme?.lowercase()) {
            "https" -> value
            "http" -> if (BuildConfig.DEBUG) value else null
            else -> null
        }
    }

    private fun invalidUrlMessage(): String =
        if (BuildConfig.DEBUG) "Enter a valid http(s):// server URL" else "Enter a valid https:// server URL"

    private fun fetchText(url: String): String {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.useCaches = false
            val code = connection.responseCode
            if (code !in 200..299) throw IOException("HTTP $code from $url")
            return connection.inputStream.bufferedReader().use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }

    private fun fetchStatus(url: String): Int {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 15_000
            connection.useCaches = false
            return connection.responseCode
        } finally {
            connection.disconnect()
        }
    }
}
