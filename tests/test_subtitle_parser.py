import unittest

from server.subtitle_parser import (
    compute_source_hash,
    parse_subtitles,
    parse_timecode,
    to_srt,
    to_vtt,
)


SAMPLE_PRIME_TTML = """<?xml version="1.0" encoding="UTF-8"?>
<tt xml:lang="en"
    xmlns="http://www.w3.org/ns/ttml"
    xmlns:tts="http://www.w3.org/ns/ttml#styling"
    xmlns:ttp="http://www.w3.org/ns/ttml#parameter"
    ttp:tickRate="10000000"
    ttp:frameRate="24">
  <head>
    <styling>
      <style xml:id="sItalic" tts:fontStyle="italic"/>
    </styling>
  </head>
  <body>
    <div>
      <p begin="00:00:01.250" end="00:00:04.500">Little girl?<br/>I'm a policeman.</p>
      <p begin="52500000t" dur="2.75s"><span style="sItalic">Don't be afraid, okay?</span></p>
      <p begin="00:00:09:12" end="00:00:12:00">- Stay back!<br/>- Put the gun down.</p>
    </div>
  </body>
</tt>
"""

SAMPLE_VTT = """WEBVTT

NOTE Generated test file

00:01.250 --> 00:04.500 align:center
Little girl?
I'm a policeman.

00:05.250 --> 00:08.000
<i>Don't be afraid, okay?</i>

00:09.500 --> 00:12.000
- Stay back!
- Put the gun down.
"""

SAMPLE_SRT = """\ufeff1
00:00:01,250 --> 00:00:04,500
Little girl?
I'm a policeman.

2
00:00:05,250 --> 00:00:08,000
<i>Don't be afraid, okay?</i>

3
00:00:09,500 --> 00:00:12,000
- Stay back!
- Put the gun down.
"""

SAMPLE_YT_JSON3 = """{
  "events": [
    {"tStartMs": 1000, "dDurationMs": 2500, "segs": [{"utf8": "Hello "}, {"utf8": "world!"}]},
    {"tStartMs": 4000, "dDurationMs": 1800, "segs": [{"utf8": "Welcome back."}]}
  ]
}"""


class SubtitleParserTests(unittest.TestCase):
    def test_timecode_variants(self):
        self.assertAlmostEqual(parse_timecode("01:02:03.450"), 3723.45, places=3)
        self.assertAlmostEqual(parse_timecode("02:03,450"), 123.45, places=3)
        self.assertAlmostEqual(parse_timecode("52500000t", tick_rate=10_000_000), 5.25, places=3)
        self.assertAlmostEqual(parse_timecode("2.75s"), 2.75, places=3)
        self.assertAlmostEqual(parse_timecode("1500ms"), 1.5, places=3)
        self.assertAlmostEqual(parse_timecode("00:00:09:12", frame_rate=24), 9.5, places=3)

    def test_prime_ttml_parsing(self):
        fmt, cues = parse_subtitles(SAMPLE_PRIME_TTML)
        self.assertEqual(fmt, "ttml")
        self.assertEqual(len(cues), 3)
        self.assertAlmostEqual(cues[0].start, 1.25)
        self.assertAlmostEqual(cues[0].end, 4.5)
        self.assertEqual(cues[0].text, "Little girl?\nI'm a policeman.")
        self.assertAlmostEqual(cues[1].start, 5.25)
        self.assertAlmostEqual(cues[1].end, 8.0)
        self.assertEqual(cues[1].text, "<i>Don't be afraid, okay?</i>")
        self.assertAlmostEqual(cues[2].start, 9.5)
        self.assertAlmostEqual(cues[2].end, 12.0)

    def test_cross_format_identical_hash(self):
        _, cues_ttml = parse_subtitles(SAMPLE_PRIME_TTML)
        _, cues_vtt = parse_subtitles(SAMPLE_VTT)
        _, cues_srt = parse_subtitles(SAMPLE_SRT)

        h_ttml = compute_source_hash(cues_ttml)
        h_vtt = compute_source_hash(cues_vtt)
        h_srt = compute_source_hash(cues_srt)
        self.assertEqual(h_ttml, h_vtt)
        self.assertEqual(h_vtt, h_srt)

    def test_youtube_json3(self):
        fmt, cues = parse_subtitles(SAMPLE_YT_JSON3)
        self.assertEqual(fmt, "json3")
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0].text, "Hello world!")
        self.assertAlmostEqual(cues[0].end, 3.5)

    def test_vtt_and_srt_roundtrip(self):
        _, cues = parse_subtitles(SAMPLE_PRIME_TTML)
        vtt_text = to_vtt(cues, header_note="The Walking Dead")
        srt_text = to_srt(cues)

        _, cues_from_vtt = parse_subtitles(vtt_text)
        _, cues_from_srt = parse_subtitles(srt_text)
        self.assertEqual([c.text for c in cues_from_vtt], [c.text for c in cues])
        self.assertEqual([c.text for c in cues_from_srt], [c.text for c in cues])
        self.assertEqual([c.start for c in cues_from_vtt], [c.start for c in cues])


if __name__ == "__main__":
    unittest.main()
