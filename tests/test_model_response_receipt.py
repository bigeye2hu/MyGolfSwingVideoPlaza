import importlib.util
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
import sys


WORKER = Path(__file__).resolve().parents[1] / "video-auto-fill"


def load_source(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, WORKER / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ModelResponseReceiptTests(unittest.TestCase):
    def setUp(self):
        # Stub imports before either worker module loads; no environment, credentials or network.
        transport = Mock()
        self.post = transport.Session.return_value.post
        config = Mock(LLM_MODEL="configured-fixture", LLM_API_URL="https://model.invalid", LLM_API_KEY="")
        with patch.dict(sys.modules, {"requests": transport, "config": config}):
            self.llm = load_source("receipt_test_llm", "utils/llm.py")
        with patch.dict(sys.modules, {"utils.llm": self.llm, "steps.fetch_whitelist": Mock()}):
            self.classifier = load_source("receipt_test_classifier", "steps/classify.py")

    def test_both_taxonomy_levels_record_the_models_reported_by_the_provider(self):
        def reply(model, text):
            response = Mock(status_code=200)
            response.json.return_value = {"model": model, "content": [{"type": "text", "text": text}]}
            return response

        self.post.side_effect = [reply("response-parent", "parent"), reply("response-child", "child")]
        taxonomy = {"parentCategories": [{"id": "parent", "name": "Parent"}],
                    "categories": [{"id": "child", "name": "Child", "parentId": "parent"}]}
        trace = {}
        with redirect_stdout(StringIO()):
            category, _ = self.classifier.match_category("example", "description", taxonomy, trace=trace)
        self.assertEqual(category, "child")
        self.assertEqual(trace["parentResponse"], {"httpStatus": 200, "returnedModel": "response-parent"})
        self.assertEqual(trace["childResponse"], {"httpStatus": 200, "returnedModel": "response-child"})
        self.assertEqual((trace["parentRaw"], trace["childRaw"]), ("parent", "child"))

    def test_error_or_missing_model_never_substitutes_the_configured_model(self):
        failed = Mock(status_code=404)
        missing = Mock(status_code=200)
        missing.json.return_value = {"content": [{"type": "text", "text": "ok"}]}
        self.post.side_effect = [failed, missing]
        for status, expected in [(404, None), (200, "ok")]:
            with self.subTest(status=status):
                receipt = {}
                self.assertEqual(self.llm.call_llm("example", receipt=receipt), expected)
                self.assertEqual(receipt, {"httpStatus": status})
        failed.json.assert_not_called()

    def test_youtube_parser_accepts_a_real_leaf_in_json_without_needing_a_parent_response(self):
        taxonomy = {"parentCategories": [{"id": "club_type", "name": "球杆类型"},
                                         {"id": "common_issues", "name": "常见问题"},
                                         {"id": "pending_category", "name": "待分类"}],
                    "categories": [{"id": "Putting", "name": "推杆", "parentId": "club_type"},
                                   {"id": "xiachangshijian", "name": "下场实践", "parentId": "common_issues"},
                                   {"id": "pending_subcategory", "name": "待分类", "parentId": "pending_category"}]}
        for raw, expected in [('{"id":"Putting"}', "Putting"), ('```json\n{"id":"xiachangshijian"}\n```', "xiachangshijian"),
                              ('"Putting"', "Putting"), ('{"id":"none"}', "pending_subcategory"),
                              ('{"id":"unknown"}', "pending_subcategory"), ('{"id":"Putting","categoryId":"xiachangshijian"}', "pending_subcategory")]:
            with self.subTest(raw=raw):
                self.classifier.call_llm = Mock(return_value=raw)
                trace = {}
                actual, _ = self.classifier.match_youtube_category("test", "description", taxonomy, trace=trace)
                self.assertEqual(actual, expected)
                self.assertEqual(trace["childRaw"], raw)
                self.assertEqual(self.classifier.call_llm.call_count, 1)
                self.assertNotIn("pending_subcategory", self.classifier.call_llm.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
