package space.br3.maps

import java.io.ByteArrayOutputStream
import kotlin.math.pow
import kotlin.math.sin

enum class AudioState(val label: String, val ping: Boolean, val talk: Boolean) {
    VOICE("Voice", false, true),
    MUTED("Muted", false, false),
    PING("Ping", true, false);

    fun next(): AudioState = when (this) {
        VOICE -> MUTED
        MUTED -> PING
        PING -> VOICE
    }

    companion object {
        fun parse(value: String?): AudioState =
            entries.firstOrNull { it.name.equals(value?.trim(), ignoreCase = true) } ?: VOICE
    }
}

object AudioRules {
    fun shouldSpeakCue(state: AudioState): Boolean = state.talk
    fun shouldPing(state: AudioState): Boolean = state.ping
    fun shouldSpeakAssistant(state: AudioState): Boolean = true
    fun shouldSpeak(state: AudioState, assistant: Boolean): Boolean = assistant || state.talk
}

object TtsChunker {
    const val MAX_CHARS = 600
    const val MAX_BYTES = 4096

    fun chunk(text: String): List<String> {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return emptyList()
        val sentences = trimmed.split(Regex("(?<=[.!?;])\\s+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val out = ArrayList<String>()
        val buf = StringBuilder()
        fun flush() {
            if (buf.isNotEmpty()) {
                out.add(buf.toString())
                buf.setLength(0)
            }
        }
        for (sentence in sentences) {
            if (fits(sentence)) {
                if (buf.isEmpty()) {
                    buf.append(sentence)
                } else {
                    val candidate = buf.toString() + " " + sentence
                    if (fits(candidate)) {
                        buf.setLength(0)
                        buf.append(candidate)
                    } else {
                        flush()
                        buf.append(sentence)
                    }
                }
            } else {
                flush()
                for (piece in splitOversized(sentence)) {
                    if (piece.isNotEmpty()) out.add(piece)
                }
            }
        }
        flush()
        return out
    }

    fun fits(text: String): Boolean =
        text.codePointCount(0, text.length) <= MAX_CHARS &&
            text.toByteArray(Charsets.UTF_8).size <= MAX_BYTES

    private fun splitOversized(sentence: String): List<String> {
        val out = ArrayList<String>()
        var rest = sentence.trim()
        while (rest.isNotEmpty()) {
            if (fits(rest)) {
                out.add(rest)
                break
            }
            var charIndex = 0
            var chars = 0
            var bytes = 0
            while (charIndex < rest.length) {
                val cp = rest.codePointAt(charIndex)
                val bytesNeeded = utf8Length(cp)
                if (chars + 1 > MAX_CHARS || bytes + bytesNeeded > MAX_BYTES) break
                chars++
                bytes += bytesNeeded
                charIndex += Character.charCount(cp)
            }
            if (charIndex == 0) {
                // Single code point can never exceed either limit; guard anyway.
                charIndex = Character.charCount(rest.codePointAt(0))
            }
            var breakIndex = -1
            for (i in charIndex - 1 downTo 0) {
                if (rest[i].isWhitespace()) {
                    breakIndex = i
                    break
                }
            }
            if (breakIndex > 0) {
                val piece = rest.substring(0, breakIndex).trimEnd()
                if (piece.isNotEmpty()) out.add(piece)
                rest = rest.substring(breakIndex).trimStart()
            } else {
                val piece = rest.substring(0, charIndex)
                if (piece.isNotEmpty()) out.add(piece)
                rest = rest.substring(charIndex).trimStart()
            }
        }
        return out
    }

    private fun utf8Length(cp: Int): Int = when {
        cp <= 0x7F -> 1
        cp <= 0x7FF -> 2
        cp <= 0xFFFF -> 3
        else -> 4
    }
}

object TtsWav {
    data class Wav(val sampleRate: Int, val channels: Int, val bitsPerSample: Int, val pcm: ByteArray)

    fun parse(bytes: ByteArray): Wav? {
        if (bytes.size < 12) return null
        if (ascii(bytes, 0, 4) != "RIFF" || ascii(bytes, 8, 4) != "WAVE") return null
        var offset = 12
        var sampleRate = 0
        var channels = 0
        var bits = 0
        var formatTag = -1
        var pcm: ByteArray? = null
        while (offset + 8 <= bytes.size) {
            val id = ascii(bytes, offset, 4)
            val sizeLong = readLe32(bytes, offset + 4)
            if (sizeLong > Int.MAX_VALUE) break
            val size = sizeLong.toInt()
            val dataStart = offset + 8
            val dataEnd = if (dataStart + size < 0 || dataStart + size > bytes.size) bytes.size else dataStart + size
            when (id) {
                "fmt " -> {
                    if (dataEnd - dataStart >= 16) {
                        formatTag = readLe16(bytes, dataStart)
                        channels = readLe16(bytes, dataStart + 2)
                        sampleRate = readLe32(bytes, dataStart + 4).toInt()
                        bits = readLe16(bytes, dataStart + 14)
                    }
                }
                "data" -> {
                    pcm = bytes.copyOfRange(dataStart, dataEnd)
                }
            }
            val next = dataStart.toLong() + size.toLong() + (size and 1)
            if (next > bytes.size || next <= offset) break
            offset = next.toInt()
        }
        val data = pcm ?: return null
        if (channels <= 0 || sampleRate <= 0 || bits != 16 || data.isEmpty()) return null
        if (formatTag != 0 && formatTag != 1) return null
        if (channels > 2) return null
        return Wav(sampleRate, channels, bits, data)
    }

    fun buildWav(sampleRate: Int, channels: Int, bits: Int, pcm: ByteArray): ByteArray {
        val header = ByteArrayOutputStream()
        fun le16(v: Int) {
            header.write(v and 0xFF)
            header.write((v shr 8) and 0xFF)
        }
        fun le32(v: Int) {
            le16(v and 0xFFFF)
            le16((v shr 16) and 0xFFFF)
        }
        fun ascii(s: String) { header.write(s.toByteArray(Charsets.US_ASCII)) }
        ascii("RIFF")
        le32(36 + pcm.size)
        ascii("WAVE")
        ascii("fmt ")
        le32(16)
        le16(1)
        le16(channels)
        le32(sampleRate)
        le32(sampleRate * channels * (bits / 8))
        le16(channels * (bits / 8))
        le16(bits)
        ascii("data")
        le32(pcm.size)
        header.write(pcm)
        return header.toByteArray()
    }

    private fun ascii(bytes: ByteArray, offset: Int, length: Int): String {
        if (offset + length > bytes.size) return ""
        return String(bytes, offset, length, Charsets.US_ASCII)
    }

    private fun readLe16(bytes: ByteArray, offset: Int): Int {
        if (offset + 2 > bytes.size) return 0
        return (bytes[offset].toInt() and 0xFF) or ((bytes[offset + 1].toInt() and 0xFF) shl 8)
    }

    private fun readLe32(bytes: ByteArray, offset: Int): Long {
        if (offset + 4 > bytes.size) return 0
        return (bytes[offset].toLong() and 0xFF) or
            ((bytes[offset + 1].toLong() and 0xFF) shl 8) or
            ((bytes[offset + 2].toLong() and 0xFF) shl 16) or
            ((bytes[offset + 3].toLong() and 0xFF) shl 24)
    }
}

object AudioCore {
    /** 880 Hz sine, 0.24 s, exponential decay, 24 kHz mono 16-bit PCM. */
    fun pingPcm(sampleRate: Int = 24000): ByteArray {
        val durationSec = 0.24
        val totalSamples = (sampleRate * durationSec).toInt()
        val out = ByteArray(totalSamples * 2)
        val attackEnd = 0.015
        val decayEnd = 0.22
        for (i in 0 until totalSamples) {
            val t = i.toDouble() / sampleRate
            val gain = when {
                t <= attackEnd -> 0.0001 * (0.18 / 0.0001).pow(t / attackEnd)
                t <= decayEnd -> 0.18 * (0.0001 / 0.18).pow((t - attackEnd) / (decayEnd - attackEnd))
                else -> 0.0001
            }
            val sample = (sin(2.0 * Math.PI * 880.0 * t) * gain * 32767.0).toInt().coerceIn(-32768, 32767)
            out[i * 2] = (sample and 0xFF).toByte()
            out[i * 2 + 1] = ((sample shr 8) and 0xFF).toByte()
        }
        return out
    }
}
