import ast
from copy import deepcopy
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, call
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
ADMIN = ROOT / "admin-server"
WORKER = ROOT / "video-auto-fill"


class PageAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = []
        self.scripts = []
        self.inline = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script":
            self.inline = not attrs.get("src") and attrs.get("type", "") in ("", "text/javascript")
            if attrs.get("src"):
                self.assets.append(attrs["src"])
        if tag == "link" and "stylesheet" in attrs.get("rel", "").split():
            self.assets.append(attrs["href"])

    def handle_endtag(self, tag):
        if tag == "script":
            self.inline = False

    def handle_data(self, data):
        if self.inline:
            self.scripts.append(data)


class SourceChecks(unittest.TestCase):
    def test_admin_dependencies_and_inline_javascript(self):
        for page in ADMIN.glob("*.html"):
            with self.subTest(page=page.name):
                parser = PageAssets()
                parser.feed(page.read_text(encoding="utf-8"))
                parser.close()
                for asset in parser.assets:
                    url = urlsplit(asset)
                    if not url.scheme and not url.netloc:
                        self.assertTrue((page.parent / url.path).is_file(), asset)
                for code in parser.scripts:
                    subprocess.run(["node", "--check", "-"], input=code, text=True,
                                   encoding="utf-8", check=True, stdout=subprocess.DEVNULL)
        # The workbench loads its VOD SDK dynamically on the upload screen.
        for name in ("vod-js-sdk-v6.js", "vod-js-sdk-v6.LICENSE"):
            self.assertTrue((ADMIN / "vendor" / name).is_file())

    def test_javascript_syntax(self):
        for path in ADMIN.rglob("*.js"):
            with self.subTest(file=path.name):
                subprocess.run(["node", "--check", str(path)], check=True)

    def test_python_syntax(self):
        for path in [ADMIN / "server.py", *WORKER.rglob("*.py")]:
            if "venv" not in path.parts and ".venv" not in path.parts:
                with self.subTest(file=path.name):
                    ast.parse(path.read_bytes(), filename=str(path))


@unittest.skipIf(os.name == "nt", "The production worker uses Linux file locks")
class WorkerChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(WORKER))
        cls.addClassCleanup(sys.path.remove, str(WORKER))
        import workbench_worker
        cls.worker = workbench_worker

    def test_youtube_classifier_keeps_channel_context_separate(self):
        text = self.worker.youtube_classification_text("putting", "three drills", "driver lessons")
        fields = json.loads(text.split("\n", 1)[1])
        self.assertEqual(fields["视频标题"], "putting")
        self.assertEqual(fields["视频介绍"], "three drills")
        self.assertEqual(fields["频道简介（次要背景）"], "driver lessons")

    def test_uploaded_file_id_alone_is_not_a_verified_asset(self):
        with self.assertRaises(self.worker.ImportFailure) as error:
            self.worker.require_media_proof({"vodFileId": "sample"}, "vod", "test-source", 12)
        self.assertEqual(error.exception.code, "MEDIA_PROOF_MISMATCH")

    def test_coach_display_name_is_not_a_source_identity(self):
        match = self.worker.match_coach({"author": "Test Coach"}, {},
                                        {"coaches": [{"id": "other", "name": "Test Coach"}]})
        self.assertFalse(match["id"])

    def run_channel_fixture(self, pages, checkpoint, existing, quota):
        pipeline, lease = Mock(), Mock()
        pipeline.author_page.side_effect = lambda channel, cursor: pages[cursor]
        inserted = []

        def receipt(**changes):
            for row in changes.get("enqueueVideos", []):
                source_id = row["sourceVideoId"]
                if source_id not in existing:
                    existing.add(source_id)
                    inserted.append(source_id)
                    return {"enqueuedCount": 1}
            return {"enqueuedCount": 0}

        lease.update.side_effect = receipt
        worker = self.worker.Worker(None, pipeline=pipeline)
        worker.process_author({
            "source": "schedule", "url": "https://www.douyin.com/user/fixture",
            "checkpoint": {"secUid": "fixture", **checkpoint}, "maxVideos": quota,
        }, lease)
        self.assertEqual(lease.update.call_args.kwargs["stage"], "discovered")
        final = deepcopy(lease.update.call_args.kwargs["checkpoint"])
        return inserted, pipeline.author_page.call_args_list, final

    def test_duplicate_latest_page_continues_at_history_cursor(self):
        pages = {0: ([{"aweme_id": "101"}], 9, True),
                 37: ([{"aweme_id": "202"}, {"aweme_id": "203"}], 48, True)}
        inserted, reads, final = self.run_channel_fixture(pages, {"maxCursor": 37}, {"101"}, 1)
        self.assertEqual(reads, [call("fixture", 0), call("fixture", 37)])
        self.assertEqual(inserted, ["202"])
        self.assertEqual(final["taskEnqueued"], 1)
        self.assertEqual(final["maxCursor"], 48)
        self.assertEqual(final["pendingVideos"], [{"aweme_id": "203"}])

    def test_finished_history_does_not_disable_new_uploads(self):
        pages = {0: ([{"aweme_id": "301"}, {"aweme_id": "101"}], 9, True)}
        inserted, reads, final = self.run_channel_fixture(pages, {"exhausted": True}, {"101"}, 2)
        self.assertEqual(reads, [call("fixture", 0)])
        self.assertEqual(inserted, ["301"])
        self.assertTrue(final["exhausted"])
