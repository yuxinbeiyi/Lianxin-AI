import unittest
from unittest.mock import patch
from brain.request_router import classify_request, required_execution_tools
from brain.decision_intent import apply_intent, IntentDecision
from brain.context_compressor import strip_textual_tool_protocol
from brain.agent import should_adopt_cleaned_content

class SearchContractTests(unittest.TestCase):
    def test_decision_web_does_not_force_fetch(self):
        text = "呃，莲心，打断一下，帮我搜索一下新闻呗？关于OpenAI的gpt-ABA模型"
        route = apply_intent(classify_request(text), IntentDecision("web", 1, True), text, strict=False)
        self.assertEqual(required_execution_tools(route, {"web_search", "fetch_webpage", "browser_navigate"}, text), ["web_search"])

    def test_complete_dsml_invoke_removes_parameters(self):
        text = '您好。\n<｜DSML｜invoke name="fetch_webpage"><｜DSML｜parameter name="url">https://example.com/a</｜DSML｜parameter><｜DSML｜parameter name="max_length">3000</｜DSML｜parameter></｜DSML｜invoke>'
        cleaned, stripped = strip_textual_tool_protocol(text, tool_names={"fetch_webpage"})
        self.assertTrue(stripped)
        self.assertEqual(cleaned, "您好。")

    def test_named_xml_call_removed_and_prose_kept(self):
        text = '前文。<tool_call>fetch_webpage(url="https://example.com")</tool_call>后文。'
        cleaned, stripped = strip_textual_tool_protocol(text, tool_names={"fetch_webpage"})
        self.assertTrue(stripped)
        self.assertEqual(cleaned, "前文。后文。")

    def test_fetch_requires_http_url(self):
        from brain.network_router import fetch_url
        with patch("brain.network_router._run_chain") as chain:
            self.assertIn("参数错误", fetch_url("OpenAI 新闻", 3000, {}))
            chain.assert_not_called()

    def test_failed_fetch_does_not_complete_research(self):
        from brain.web_research_task import WebResearchTaskState
        task = WebResearchTaskState.from_request("先搜索新闻，然后读取正文")
        self.assertIsNotNone(task)
        task.record("web_search", "搜索结果")
        self.assertEqual(task.phase, "handoff")
        task.record("fetch_webpage", "网络请求未成功。已尝试：Firecrawl")
        self.assertEqual(task.phase, "handoff")

    def test_reject_residuals_but_allow_short_text(self):
        for text in ("https://example.com/a\n3000", "3000", "下面是结果："):
            self.assertFalse(should_adopt_cleaned_content(text, stripped=True, still_has_protocol=False))
        self.assertTrue(should_adopt_cleaned_content("搜索失败了。", stripped=True, still_has_protocol=False))

if __name__ == "__main__":
    unittest.main()
