import json
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path

from server.server import create_server
from server.translator import AgySubtitleTranslator

REPO_ROOT = Path(__file__).resolve().parent.parent

SAMPLE_TTML = """<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml">
  <body>
    <div>
      <p begin="00:00:01.000" end="00:00:03.000">Wake up, Rick.</p>
      <p begin="00:00:04.000" end="00:00:06.500">Everything has changed.</p>
    </div>
  </body>
</tt>
"""


class ServerIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        (self.tmp_path / "prompts").mkdir(parents=True, exist_ok=True)
        (self.tmp_path / "prompts" / "subtitle_translate.md").write_text(
            (REPO_ROOT / "prompts" / "subtitle_translate.md").read_text(encoding="utf-8"),
            encoding="utf-8",
        )

        def fake_runner(_prompt, chunk, config):
            return {c.id: f"[{config.target_lang.upper()}] {c.text}" for c in chunk}

        translator = AgySubtitleTranslator(self.tmp_path, chunk_runner=fake_runner)
        self.httpd, self.app = create_server(self.tmp_path, host="127.0.0.1", port=0, translator=translator)
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def _req(self, path, method="GET", body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(f"{self.base}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_end_to_end_ingest_translate_cache_and_export(self):
        # 1. Health check
        status, health = self._req("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        self.assertEqual(health["catalog_count"], 0)

        # 2. Ingest Prime Video TTML
        status, ing = self._req(
            "/api/ingest",
            method="POST",
            body={
                "content": SAMPLE_TTML,
                "title": "The Walking Dead",
                "episode_info": "S01E01",
                "platform": "primevideo",
                "media_id": "ASIN123456",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(ing["format"], "ttml")
        self.assertEqual(ing["cue_count"], 2)
        shash = ing["source_hash"]

        # 3. Start translation job
        status, started = self._req(
            "/api/translate",
            method="POST",
            body={
                "source_hash": shash,
                "target_lang": "el",
                "target_lang_name": "Greek",
            },
        )
        self.assertEqual(status, 200)
        self.assertFalse(started["cached"])
        job_id = started["job_id"]

        # 4. Poll job until completed
        job = None
        for _ in range(50):
            _, job = self._req(f"/api/jobs/{job_id}")
            if job["status"] != "running":
                break
            time.sleep(0.05)
        self.assertEqual(job["status"], "completed")
        self.assertEqual(job["cues"][0]["text"], "[EL] Wake up, Rick.")
        entry_id = job["entry"]["id"]

        # 5. Second translate call must be an instant repository cache hit!
        status, cached = self._req(
            "/api/translate",
            method="POST",
            body={"source_hash": shash, "target_lang": "el"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(cached["cached"])
        self.assertEqual(cached["entry"]["id"], entry_id)
        self.assertEqual(cached["cues"][1]["text"], "[EL] Everything has changed.")

        # 6. Catalog & SRT download
        _, cat = self._req("/api/catalog?q=walking")
        self.assertEqual(len(cat["entries"]), 1)

        with urllib.request.urlopen(f"{self.base}/api/entries/{entry_id}/download?format=srt", timeout=10) as r:
            srt_text = r.read().decode("utf-8")
            self.assertIn("[EL] Wake up, Rick.", srt_text)

        # 7. Delete entry
        status, deleted = self._req(f"/api/entries/{entry_id}", method="DELETE")
        self.assertEqual(status, 200)
        self.assertTrue(deleted["ok"])

    def test_season_batch_lookup_skips_cached_and_translates_untranslated(self):
        ep1_ttml = SAMPLE_TTML
        ep2_ttml = SAMPLE_TTML.replace("Wake up, Rick.", "We are heading north.")
        ep3_ttml = SAMPLE_TTML.replace("Wake up, Rick.", "Keep your eyes open.")

        # Pre-seed Episode 1 as already translated in catalog
        _, ing1 = self._req(
            "/api/ingest",
            method="POST",
            body={
                "content": ep1_ttml,
                "title": "The Walking Dead: The Ones Who Live",
                "episode_info": "S01E01 - Years",
                "platform": "primevideo",
                "media_id": "amzn1.dv.gti.ep1",
            },
        )
        _, start1 = self._req(
            "/api/translate",
            method="POST",
            body={"source_hash": ing1["source_hash"], "target_lang": "el", "target_lang_name": "Greek"},
        )
        for _ in range(50):
            _, j1 = self._req(f"/api/jobs/{start1['job_id']}")
            if j1["status"] != "running":
                break
            time.sleep(0.03)
        self.assertEqual(j1["status"], "completed")

        # 1. Batch lookup should mark ep1 as already translated, ep2 & ep3 as None
        status, lookup = self._req(
            "/api/lookup/batch",
            method="POST",
            body={
                "target_lang": "el",
                "items": [
                    {"media_id": "amzn1.dv.gti.ep1"},
                    {"media_id": "amzn1.dv.gti.ep2"},
                    {"media_id": "amzn1.dv.gti.ep3"},
                ],
            },
        )
        self.assertEqual(status, 200)
        self.assertIsNotNone(lookup["results"]["amzn1.dv.gti.ep1"])
        self.assertIsNone(lookup["results"]["amzn1.dv.gti.ep2"])
        self.assertIsNone(lookup["results"]["amzn1.dv.gti.ep3"])

        # 2. Run season batch with all 3 episodes: ep1 must be cached (skipped), ep2 & ep3 translated!
        status, batch_start = self._req(
            "/api/batch/translate",
            method="POST",
            body={
                "title": "The Walking Dead: The Ones Who Live",
                "season_label": "Season 1",
                "target_lang": "el",
                "target_lang_name": "Greek",
                "platform": "primevideo",
                "episodes": [
                    {"media_id": "amzn1.dv.gti.ep1", "episode_info": "S01E01 - Years", "format": "ttml", "content": ep1_ttml},
                    {"media_id": "amzn1.dv.gti.ep2", "episode_info": "S01E02 - Gone", "format": "ttml", "content": ep2_ttml},
                    {"media_id": "amzn1.dv.gti.ep3", "episode_info": "S01E03 - Bye", "format": "ttml", "content": ep3_ttml},
                ],
            },
        )
        self.assertEqual(status, 200)
        batch_id = batch_start["batch_id"]

        snap = None
        for _ in range(80):
            _, snap = self._req(f"/api/batch/{batch_id}")
            if snap["status"] != "running":
                break
            time.sleep(0.05)

        self.assertEqual(snap["status"], "completed")
        self.assertEqual(snap["cached_count"], 1)
        self.assertEqual(snap["translated_count"], 2)
        self.assertEqual(snap["failed_count"], 0)
        self.assertEqual(snap["percent"], 100)
        self.assertEqual([it["status"] for it in snap["items"]], ["cached", "completed", "completed"])

        # 3. Verify GET /api/batch lists our batch and all 3 episodes now exist in catalog
        _, blist = self._req("/api/batch")
        self.assertTrue(any(b["batch_id"] == batch_id for b in blist["batches"]))
        _, cat = self._req("/api/catalog?lang=el")
        self.assertEqual(len(cat["entries"]), 3)


if __name__ == "__main__":
    unittest.main()
