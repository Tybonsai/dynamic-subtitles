import tempfile
import unittest
from pathlib import Path

from server.repository import TranslationRepository
from server.subtitle_parser import Cue, compute_source_hash


class RepositoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = TranslationRepository(Path(self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def test_save_lookup_load_and_delete(self):
        src_cues = [
            Cue(id=0, start=1.0, end=3.5, text="We have to keep moving."),
            Cue(id=1, start=4.0, end=6.2, text="Stay behind me."),
        ]
        greek_cues = [
            Cue(id=0, start=1.0, end=3.5, text="Πρέπει να συνεχίσουμε να κινούμαστε."),
            Cue(id=1, start=4.0, end=6.2, text="Μείνε πίσω μου."),
        ]
        shash = compute_source_hash(src_cues)

        entry = self.repo.save_translation(
            greek_cues,
            source_hash=shash,
            target_lang="el",
            target_lang_name="Greek",
            source_lang="en",
            title="The Walking Dead",
            episode_info="S01E01 - Days Gone Bye",
            platform="primevideo",
            media_id="B0049P1SSI",
        )

        self.assertTrue((Path(self.tmp.name) / entry["vtt_path"]).is_file())
        self.assertTrue((Path(self.tmp.name) / entry["srt_path"]).is_file())

        # Lookup by hash
        by_hash = self.repo.lookup(source_hash=shash, target_lang="el")
        self.assertEqual(len(by_hash), 1)
        self.assertEqual(by_hash[0]["id"], entry["id"])

        # Lookup by Prime Video media_id
        by_media = self.repo.lookup(media_id="B0049P1SSI")
        self.assertEqual(len(by_media), 1)

        # Load cues back from VTT
        loaded = self.repo.load_entry_cues(entry["id"])
        self.assertEqual(len(loaded), 2)
        self.assertEqual(loaded[0].text, "Πρέπει να συνεχίσουμε να κινούμαστε.")
        self.assertAlmostEqual(loaded[1].end, 6.2)

        # Search catalog
        found = self.repo.list_entries(query="walking dead", target_lang="el")
        self.assertEqual(len(found), 1)

        # Export SRT
        fname, srt = self.repo.read_entry_file(entry["id"], fmt="srt")
        self.assertTrue(fname.endswith(".srt"))
        self.assertIn("00:00:01,000 --> 00:00:03,500", srt)

        # Delete entry cleans up files & catalog
        self.assertTrue(self.repo.delete_entry(entry["id"]))
        self.assertEqual(self.repo.list_entries(), [])
        self.assertFalse((Path(self.tmp.name) / entry["vtt_path"]).exists())

    def test_source_and_translation_episode_enrichment_deduplicates(self):
        src_cues = [Cue(id=0, start=1.0, end=3.0, text="Hello.")]
        el_cues = [Cue(id=0, start=1.0, end=3.0, text="Γεια.")]
        shash = compute_source_hash(src_cues)

        # 1. Save source without episode_info first
        m1 = self.repo.save_source("<tt/>", "ttml", source_hash=shash, title="The Walking Dead", cues=src_cues)
        old_raw = Path(self.tmp.name) / m1["raw_path"]
        self.assertTrue(old_raw.exists())

        # 2. Save same source WITH episode_info -> replaces unnamed file
        m2 = self.repo.save_source(
            "<tt/>", "ttml", source_hash=shash, title="The Walking Dead", episode_info="S01E01 - Years", cues=src_cues
        )
        new_raw = Path(self.tmp.name) / m2["raw_path"]
        self.assertTrue(new_raw.exists())
        self.assertIn("s01e01-years", new_raw.name)
        self.assertFalse(old_raw.exists())

        # 3. Subsequent save without episode_info inherits S01E01 - Years instead of creating a duplicate
        m3 = self.repo.save_source("<tt/>", "ttml", source_hash=shash, title="The Walking Dead", cues=src_cues)
        self.assertEqual(m3["episode_info"], "S01E01 - Years")
        self.assertEqual(m3["raw_path"], m2["raw_path"])

        # 4. Translation saved without episode_info then enriched cleans up old subtitles.* files
        e1 = self.repo.save_translation(
            el_cues, source_hash=shash, target_lang="el", target_lang_name="Greek", title="The Walking Dead"
        )
        old_vtt = Path(self.tmp.name) / e1["vtt_path"]
        self.assertTrue(old_vtt.exists())
        self.assertIn("subtitles.el.", old_vtt.name)

        e2 = self.repo.save_translation(
            el_cues,
            source_hash=shash,
            target_lang="el",
            target_lang_name="Greek",
            title="The Walking Dead",
            episode_info="S01E01 - Years",
        )
        new_vtt = Path(self.tmp.name) / e2["vtt_path"]
        self.assertTrue(new_vtt.exists())
        self.assertIn("s01e01-years.el.", new_vtt.name)
        self.assertFalse(old_vtt.exists())


if __name__ == "__main__":
    unittest.main()
