package space.br3.maps

import android.content.Context
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Pure ring-buffer logic for the phone-side Android Auto activity log. */
object AaLogCore {
    const val MAX_ENTRIES = 200
    const val MAX_MESSAGE_CHARS = 500
    const val DISPLAY_ENTRIES = 80
    private val TIME_FMT = DateTimeFormatter.ofPattern("HH:mm:ss")

    fun sanitize(message: String): String =
        message.replace(Regex("\\s+"), " ").trim().take(MAX_MESSAGE_CHARS)

    fun redact(message: String, secret: String): String {
        val collapsed = message.replace(Regex("\\s+"), " ").trim()
        val redacted = if (secret.isBlank()) collapsed else collapsed.replace(secret, "<redacted>")
        return redacted.take(MAX_MESSAGE_CHARS)
    }

    fun format(epochMs: Long, message: String, zone: ZoneId = ZoneId.systemDefault()): String {
        val time = Instant.ofEpochMilli(epochMs).atZone(zone).format(TIME_FMT)
        return "$time  ${sanitize(message)}"
    }

    fun append(existing: List<String>, entry: String, max: Int = MAX_ENTRIES): List<String> {
        val next = ArrayList<String>(minOf(max, existing.size + 1))
        next.addAll(existing)
        next.add(entry)
        return if (next.size > max) next.subList(next.size - max, next.size).toList() else next
    }

    fun parse(text: String?): List<String> =
        text?.split('\n')?.map { it.trim() }?.filter { it.isNotEmpty() } ?: emptyList()

    fun encode(lines: List<String>): String = lines.joinToString("\n")

    fun tail(text: String?, max: Int = DISPLAY_ENTRIES): String =
        encode(parse(text).takeLast(max))
}

/** Persistent, bounded AA event log (no car UI impact, never stores the Ash token). */
object AaLog {
    private val lock = Any()

    fun append(context: Context, message: String) {
        val secret = Prefs.ashToken(context)
        val entry = AaLogCore.format(System.currentTimeMillis(), AaLogCore.redact(message, secret))
        synchronized(lock) {
            val lines = AaLogCore.append(AaLogCore.parse(Prefs.aaLog(context)), entry)
            Prefs.setAaLog(context, AaLogCore.encode(lines))
        }
    }

    fun display(context: Context, max: Int = AaLogCore.DISPLAY_ENTRIES): String =
        AaLogCore.tail(Prefs.aaLog(context), max)

    fun clear(context: Context) {
        synchronized(lock) { Prefs.setAaLog(context, "") }
    }
}
