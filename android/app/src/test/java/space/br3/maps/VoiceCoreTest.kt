package space.br3.maps

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin

class VoiceCoreTest {
    private fun pcmFrames(frames: Int, amplitude: Double): ByteArray {
        val out = ByteArray(frames * VoiceCore.FRAME_BYTES)
        for (i in 0 until frames * VoiceCore.FRAME_BYTES / 2) {
            val sample = (sin(2.0 * PI * 440.0 * i / VoiceCore.SAMPLE_RATE) * amplitude)
                .toInt().coerceIn(-32768, 32767)
            out[i * 2] = (sample and 0xFF).toByte()
            out[i * 2 + 1] = ((sample shr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun silenceFrames(frames: Int): ByteArray = ByteArray(frames * VoiceCore.FRAME_BYTES)

    private fun feedChunked(gate: VoiceCore.SilenceGate, pcm: ByteArray, chunk: Int): Boolean {
        var i = 0
        while (i < pcm.size) {
            val n = minOf(chunk, pcm.size - i)
            val piece = pcm.copyOfRange(i, i + n)
            if (gate.feed(piece, n)) return true
            i += n
        }
        return false
    }

    @Test fun langHeaderMapsPrefsLanguage() {
        assertEquals("el", VoiceCore.langHeader("el-GR"))
        assertEquals("el", VoiceCore.langHeader("EL"))
        assertEquals("en", VoiceCore.langHeader("en-US"))
        assertEquals("en", VoiceCore.langHeader(""))
    }

    @Test fun rmsDbfsMeasuresLevels() {
        assertTrue(VoiceCore.rmsDbfs(ByteArray(VoiceCore.FRAME_BYTES), 0, VoiceCore.FRAME_BYTES).isInfinite())
        assertEquals(-3.01, VoiceCore.rmsDbfs(pcmFrames(1, 32767.0), 0, VoiceCore.FRAME_BYTES), 0.2)
        assertEquals(-21.07, VoiceCore.rmsDbfs(pcmFrames(1, 4096.0), 0, VoiceCore.FRAME_BYTES), 0.2)
        assertTrue(VoiceCore.rmsDbfs(pcmFrames(1, 10.0), 0, VoiceCore.FRAME_BYTES) < -45.0)
    }

    @Test fun silenceGateStopsAt1200MsOfSilence() {
        val gate = VoiceCore.SilenceGate()
        assertFalse(gate.feed(silenceFrames(29)))
        assertEquals(870, gate.recordedMs)
        assertFalse(gate.feed(silenceFrames(10)))
        assertEquals(1170, gate.recordedMs)
        assertTrue(gate.feed(silenceFrames(2)))
        assertEquals(1200, gate.recordedMs)
    }

    @Test fun silenceGateWaitsForSilenceAfterSpeechEvenAcrossSmallChunks() {
        val gate = VoiceCore.SilenceGate()
        val pcm = pcmFrames(20, 4096.0) + silenceFrames(39)
        assertFalse(feedChunked(gate, pcm, 512))
        assertEquals(1770, gate.recordedMs)
        val more = silenceFrames(1)
        assertTrue(gate.feed(more, more.size))
        assertEquals(1800, gate.recordedMs)
    }

    @Test fun silenceGateHardCapsLoudAudioAt12Seconds() {
        val gate = VoiceCore.SilenceGate()
        val loud = pcmFrames(400, 8000.0)
        assertTrue(feedChunked(gate, loud, 512))
        assertEquals(12000, gate.recordedMs)
    }

    @Test fun silenceGateDoesNotReusePreviousSpeechSilenceCount() {
        val gate = VoiceCore.SilenceGate()
        // Speech for 600 ms resets silence; a short silence then speech again must keep recording.
        val pcm = pcmFrames(20, 4096.0) + silenceFrames(20) + pcmFrames(20, 4096.0)
        assertFalse(gate.feed(pcm))
        assertEquals(1800, gate.recordedMs)
    }

    @Test fun parseSttResponseHandlesSuccessAndEmptyText() {
        val el = VoiceCore.parseSttResponse("{\"text\":\" Πήγαινε σπίτι \",\"language\":\"el\"}")
        assertNotNull(el)
        assertEquals("Πήγαινε σπίτι", el!!.text)
        assertEquals("el", el.language)

        val empty = VoiceCore.parseSttResponse("{\"text\":\"\",\"language\":\"en\"}")
        assertNotNull(empty)
        assertEquals("", empty!!.text)
        assertEquals("en", empty.language)

        val unknownLang = VoiceCore.parseSttResponse("{\"text\":\"hi\",\"language\":\"fr\"}")
        assertEquals("el", unknownLang!!.language)
        assertNull(VoiceCore.parseSttResponse("not json"))
        assertNull(VoiceCore.parseSttResponse("{\"language\":\"el\"}"))
        assertNull(VoiceCore.parseSttResponse(""))
    }

    @Test fun wavRoundTripsPcm() {
        val pcm = pcmFrames(2, 4096.0)
        val wav = TtsWav.buildWav(VoiceCore.SAMPLE_RATE, 1, 16, pcm)
        val parsed = TtsWav.parse(wav)
        assertNotNull(parsed)
        assertEquals(16000, parsed!!.sampleRate)
        assertEquals(1, parsed.channels)
        assertEquals(16, parsed.bitsPerSample)
        assertTrue(pcm.contentEquals(parsed.pcm))
    }
}
