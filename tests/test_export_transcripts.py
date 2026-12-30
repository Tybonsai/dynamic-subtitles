import json
import tempfile
import unittest
from pathlib import Path

from scripts.export_transcripts import export
from server.repository import TranslationRepository
from server.subtitle_parser import Cue


class ExportTranscriptsTests(unittest.TestCase):
    def test_export_merges_catalog_and_leaves_sources_behind(self):
        with tempfile.TemporaryDirectory() as src, tempfile.TemporaryDirectory() as dst:
            src_root, dst_root = Path(src), Path(dst)
            repo = TranslationRepository(src_root)
            entry = repo.save_translation(
                [Cue(id=0, start=1.0, end=2.0, text="Γεια")],
                source_hash="a" * 64,
                target_lang="el",
                target_lang_name="Greek",
                title="Show",
                episode_info="E01",
                page_url="https://www.primevideo.com/detail/ABC?ref_=tracking#x",
            )
            repo.save_source("raw", "vtt", source_hash="a" * 64, title="Show")
            (dst_root / "catalog.json").write_text(
                json.dumps({"version": 1, "entries": [{"id": "someone-elses", "title": "Other"}]}),
                encoding="utf-8",
            )

            export(src_root, dst_root)
            export(src_root, dst_root)  # re-running must not duplicate entries

            entries = json.loads((dst_root / "catalog.json").read_text(encoding="utf-8"))["entries"]
            self.assertEqual({e["id"] for e in entries}, {"someone-elses", entry["id"]})
            self.assertEqual(len(entries), 2)
            ours = next(e for e in entries if e["id"] == entry["id"])
            self.assertEqual(ours["page_url"], "https://www.primevideo.com/detail/ABC")
            self.assertTrue((dst_root / entry["vtt_path"]).is_file())
            self.assertTrue((dst_root / entry["srt_path"]).is_file())
            self.assertFalse((dst_root / "sources").exists())


if __name__ == "__main__":
    unittest.main()
