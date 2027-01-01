package space.br3.maps

import android.util.Log
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.Executors

/** Streaming /ash/command NDJSON client (single in-flight request, cancellable). */
class AshClient {
    interface Callback {
        fun onStatus(text: String)
        fun onDelta(text: String)
        fun onResult(event: AshEvent.Result)
        fun onErrorEvent(message: String)
        fun onHttpError(code: Int, message: String)
        fun onNetworkError(message: String)
        fun onEnd()
    }

    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()
    @Volatile private var generation = 0
    @Volatile private var conn: HttpURLConnection? = null
    @Volatile private var closed = false

    fun start(baseUrl: String, token: String, body: String, callback: Callback) {
        if (closed) return
        val gen: Int
        synchronized(lock) {
            generation++
            gen = generation
            try { conn?.disconnect() } catch (_: Exception) {}
            conn = null
        }
        val url = "${baseUrl.trimEnd('/')}/ash/command"
        val bytes = body.toByteArray(Charsets.UTF_8)
        executor.execute {
            if (closed || gen != generation) return@execute
            val c = try {
                (URL(url).openConnection() as HttpURLConnection)
            } catch (_: Exception) {
                if (gen == generation) callback.onNetworkError("Could not reach Ash.")
                return@execute
            }
            synchronized(lock) {
                if (gen != generation) {
                    try { c.disconnect() } catch (_: Exception) {}
                    return@execute
                }
                conn = c
            }
            try {
                c.requestMethod = "POST"
                c.connectTimeout = 15_000
                c.readTimeout = Net.ASH_TIMEOUT_MS
                c.doOutput = true
                c.useCaches = false
                c.instanceFollowRedirects = true
                c.setRequestProperty("Content-Type", "application/json")
                if (token.isNotBlank()) c.setRequestProperty("Authorization", "Bearer $token")
                c.setFixedLengthStreamingMode(bytes.size)
                c.outputStream.use { it.write(bytes) }
                val code = c.responseCode
                if (gen != generation) return@execute
                if (code !in 200..299) {
                    val errBody = readErrorBody(c)
                    val msg = Net.errorText(errBody, if (errBody.isNullOrBlank()) "HTTP $code" else errBody.trim().take(300))
                    if (gen == generation) callback.onHttpError(code, msg)
                    return@execute
                }
                val parser = AshNdjsonParser()
                c.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    val buf = CharArray(2048)
                    while (true) {
                        if (gen != generation) return@execute
                        val n = try {
                            reader.read(buf)
                        } catch (e: IOException) {
                            if (gen != generation) return@execute
                            throw e
                        }
                        if (n < 0) break
                        parser.feed(String(buf, 0, n)) { ev ->
                            if (gen == generation) dispatch(ev, callback)
                        }
                    }
                }
                if (gen != generation) return@execute
                parser.flush { ev ->
                    if (gen == generation) dispatch(ev, callback)
                }
                if (gen == generation) callback.onEnd()
            } catch (e: SocketTimeoutException) {
                if (gen == generation) callback.onNetworkError("Ash timed out — try again.")
            } catch (e: Exception) {
                if (gen == generation) {
                    Log.w(TAG, "ash request failed: ${e.javaClass.simpleName}")
                    callback.onNetworkError("Could not reach Ash.")
                }
            } finally {
                synchronized(lock) {
                    if (conn === c) conn = null
                }
                try { c.disconnect() } catch (_: Exception) {}
            }
        }
    }

    fun cancel() {
        synchronized(lock) {
            generation++
            try { conn?.disconnect() } catch (_: Exception) {}
            conn = null
        }
    }

    fun close() {
        closed = true
        cancel()
        executor.shutdownNow()
    }

    private fun dispatch(event: AshEvent, callback: Callback) {
        when (event) {
            is AshEvent.Status -> callback.onStatus(event.text)
            is AshEvent.Delta -> callback.onDelta(event.text)
            is AshEvent.Result -> callback.onResult(event)
            is AshEvent.Error -> callback.onErrorEvent(event.message)
        }
    }

    private fun readErrorBody(c: HttpURLConnection): String? {
        return try {
            c.errorStream?.bufferedReader()?.use { it.readText() }
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        private const val TAG = "MapsNav"
    }
}
