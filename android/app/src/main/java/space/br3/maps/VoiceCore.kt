package space.br3.maps

import kotlin.math.log10
import kotlin.math.sqrt

data class SttResult(val text: String, val language: String)

sealed class TranscribeOutcome {
    data class Ok(val result: SttResult) : TranscribeOutcome()
    data class HttpError(val code: Int, val message: String?) : TranscribeOutcome()
    data class NetworkError(val message: String) : TranscribeOutcome()
}

/** Pure voice-capture logic: silence stop, dBFS, STT response parsing. */
object VoiceCore {
    // CarAudioRecord always delivers 16 kHz mono linear PCM16 (AUDIO_CONTENT_MIME audio/l16).
    const val SAMPLE_RATE = 16000
    const val BYTES_PER_SAMPLE = 2
    const val FRAME_MS = 30
    const val FRAME_BYTES = SAMPLE_RATE / 1000 * FRAME_MS * BYTES_PER_SAMPLE // 960
    const val MIN_RECORD_MS = 600
    const val SILENCE_MS = 1200
    const val MAX_RECORD_MS = 12000
    const val SILENCE_DBFS = -45.0
    const val MAX_PCM_BYTES = SAMPLE_RATE * BYTES_PER_SAMPLE * MAX_RECORD_MS / 1000
    const val MIN_PCM_BYTES = FRAME_BYTES

    /** X-Lang header value for /stt/transcribe from the app's Ash language code. */
    fun langHeader(lang: String): String =
        if (lang.trim().lowercase().startsWith("el")) "el" else "en"

    /** RMS level of signed 16-bit little-endian PCM in dBFS (0 dBFS = full-scale sine RMS). */
    fun rmsDbfs(pcm: ByteArray, offset: Int, length: Int): Double {
        val samples = length / 2
        if (samples <= 0 || offset < 0 || offset + samples * 2 > pcm.size) return Double.NEGATIVE_INFINITY
        var sum = 0.0
        var i = offset
        val end = offset + samples * 2
        while (i + 1 < end) {
            val v = ((pcm[i + 1].toInt() shl 8) or (pcm[i].toInt() and 0xFF)).toShort().toInt()
            sum += v.toDouble() * v
            i += 2
        }
        val rms = sqrt(sum / samples) / 32768.0
        if (rms <= 0.0) return Double.NEGATIVE_INFINITY
        return 20.0 * log10(rms)
    }

    /**
     * Streaming stop detector: 30 ms frames; stops after 1.2 s below -45 dBFS once at least
     * 0.6 s has been recorded, or at the 12 s hard cap.
     */
    class SilenceGate(
        private val silenceDbfs: Double = SILENCE_DBFS,
        private val minRecordMs: Int = MIN_RECORD_MS,
        private val silenceMs: Int = SILENCE_MS,
        private val maxMs: Int = MAX_RECORD_MS,
    ) {
        private val frame = ByteArray(FRAME_BYTES)
        private var frameLen = 0
        private var totalBytes = 0L
        private var elapsedMs = 0
        private var silenceRunMs = 0

        val recordedMs: Int get() = elapsedMs

        /** Feed PCM16 bytes; returns true when recording should stop. */
        fun feed(pcm: ByteArray, len: Int = pcm.size): Boolean {
            var i = 0
            val n = len.coerceAtMost(pcm.size)
            while (i < n) {
                if (totalBytes >= MAX_PCM_BYTES) return true
                val take = minOf(n - i, frame.size - frameLen)
                System.arraycopy(pcm, i, frame, frameLen, take)
                frameLen += take
                totalBytes += take
                i += take
                if (frameLen == frame.size) processFrame()
                if (shouldStop()) return true
            }
            return shouldStop()
        }

        private fun processFrame() {
            val db = rmsDbfs(frame, 0, frame.size)
            elapsedMs += FRAME_MS
            if (db < silenceDbfs) silenceRunMs += FRAME_MS else silenceRunMs = 0
            frameLen = 0
        }

        private fun shouldStop(): Boolean {
            if (totalBytes >= MAX_PCM_BYTES) return true
            if (elapsedMs >= maxMs) return true
            return elapsedMs >= minRecordMs && silenceRunMs >= silenceMs
        }
    }

    /** Parse a 200 /stt/transcribe body `{"text":"...","language":"el"|"en"}`. */
    fun parseSttResponse(body: String?): SttResult? {
        if (body.isNullOrBlank()) return null
        val obj = try {
            Json.parse(body).asObj()
        } catch (_: Exception) {
            null
        } ?: return null
        val text = obj["text"].asStr() ?: return null
        val lang = obj["language"].asStr()?.trim()?.lowercase()?.takeIf { it == "el" || it == "en" } ?: "el"
        return SttResult(text.trim(), lang)
    }
}
