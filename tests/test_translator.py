import json
import unittest
from pathlib import Path

from server.subtitle_parser import Cue
from server.translator import (
    AgySubtitleTranslator,
    TranslationConfig,
    extract_translations_payload,
    make_chunks,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


class TranslatorTests(unittest.TestCase):
    def test_extract_payload_envelope_variants(self):
        # 1. structured_output envelope (agy --output-format json --json-schema)
        raw1 = json.dumps(
            {
                "conversation_id": "abc",
                "structured_output": {
                    "translations": [{"id": 0, "text": "Γεια σου"}, {"id": 1, "text": "Πώς είσαι;"}]
                },
            }
        )
        self.assertEqual(extract_translations_payload(raw1), {0: "Γεια σου", 1: "Πώς είσαι;"})

        # 2. Nested JSON string in result with markdown code fence
        raw2 = json.dumps(
            {
                "result": '```json\n{"translations": [{"id": 5, "text": "Πρόσεχε!"}]}\n```'
            }
        )
        self.assertEqual(extract_translations_payload(raw2), {5: "Πρόσεχε!"})

    def test_chunking_first_chunk_smaller(self):
        cues = [Cue(id=i, start=i * 2.0, end=i * 2.0 + 1.5, text=f"Line {i}") for i in range(120)]
        chunks = make_chunks(cues, first_chunk_size=35, chunk_size=50)
        self.assertEqual([len(ch) for ch in chunks], [35, 50, 35])

    def test_translate_cues_streams_chunk_one_first_and_retries_missing(self):
        cues = [Cue(id=i, start=i * 1.5, end=i * 1.5 + 1.2, text=f"English line {i}") for i in range(12)]
        call_log = []
        omitted_once = set()

        def fake_runner(rendered_prompt, chunk, config):
            call_log.append([c.id for c in chunk])
            out = {}
            for c in chunk:
                # Simulate model accidentally skipping cue 2 on first try to verify retry recovery
                if c.id == 2 and 2 not in omitted_once:
                    omitted_once.add(2)
                    continue
                out[c.id] = f"[EL] {c.text}"
            return out

        translator = AgySubtitleTranslator(REPO_ROOT, chunk_runner=fake_runner)
        cfg = TranslationConfig(
            target_lang="el",
            target_lang_name="Greek",
            title="The Walking Dead",
            episode_info="S01E01",
            first_chunk_size=4,
            chunk_size=4,
            max_workers=2,
        )

        progress_events = []
        result = translator.translate_cues(
            cues,
            cfg,
            on_chunk_done=lambda done, total, cmap: progress_events.append((done, total, sorted(cmap.keys()))),
        )

        # Chunk 1 must finish first (ids 0..3) and cue 2 must have been retried and recovered!
        self.assertEqual(progress_events[0][0], 1)
        self.assertEqual(progress_events[0][2], [0, 1, 2, 3])
        self.assertIn([2], call_log)  # retry call for missing cue 2

        # Exact 1:1 timestamp and cue alignment preserved
        self.assertEqual(len(result), len(cues))
        for orig, trans in zip(cues, result):
            self.assertEqual(trans.id, orig.id)
            self.assertEqual(trans.start, orig.start)
            self.assertEqual(trans.end, orig.end)
            self.assertEqual(trans.orig, orig.text)
            self.assertEqual(trans.text, f"[EL] {orig.text}")


if __name__ == "__main__":
    unittest.main()
