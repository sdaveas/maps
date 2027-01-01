import importlib.util
import struct
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("maps_stt", Path(__file__).with_name("stt.py"))
stt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stt)


def wav(pcm, rate=16000, channels=1, bits=16):
    fmt = struct.pack("<HHIIHH", 1, channels, rate, rate * channels * bits // 8, channels * bits // 8, bits)
    return b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(pcm)) + pcm


class SttTest(unittest.TestCase):
    def test_parse_wav_accepts_contract(self):
        body = wav(b"\x00\x01" * 800)
        pcm, seconds = stt.parse_wav(body)
        self.assertEqual(len(pcm), 1600)
        self.assertAlmostEqual(seconds, 0.05)

    def test_parse_wav_rejects_bad_format(self):
        for body in (b"nope", wav(b"\x00\x00", rate=44100), wav(b"\x00\x00", channels=2), wav(b"\x00\x00", bits=8)):
            with self.assertRaises(ValueError):
                stt.parse_wav(body)

    def test_clean_text_strips_tags_and_timestamps(self):
        out = "[00:00:00.000 --> 00:00:02.000]   [BLANK_AUDIO] Πήγαινε σπίτι  \n"
        self.assertEqual(stt.clean_text(out), "Πήγαινε σπίτι")

    def test_max_pcm_is_15s(self):
        self.assertEqual(stt.MAX_PCM, 16000 * 2 * 15)


if __name__ == "__main__":
    unittest.main()
