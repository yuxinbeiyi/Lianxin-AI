import pathlib, subprocess, tempfile
from playwright.sync_api import sync_playwright

def main():
    frontend = pathlib.Path(__file__).parent / "frontend"
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        script = pathlib.Path(tmp) / "bundle.js"
        source = 'import React from "react";import {createRoot} from "react-dom/client";import {MessageContent} from "./src/components/MessageContent";createRoot(document.body).render(<MessageContent text={window.testText} highlight="重点"/>);'
        subprocess.run(["node","node_modules/esbuild/bin/esbuild","--bundle","--loader=tsx","--jsx=automatic","--loader:.css=empty","--outfile="+str(script)], input=source.encode(), cwd=frontend, check=True)
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page()
        page.set_content("<body></body>")
        text = "# 标题\n**重点**\n- 第一项\n\n[链接](https://example.com/a-b#section)\n\n$e=mc^2$\n\n`a**b &amp;`\n\n的实体 &#x7684;\n\n<script>alert(1)</script>\n\n[危险](javascript:alert(1))"
        page.evaluate("(text) => window.testText = text", text)
        page.add_script_tag(path=str(script))
        page.wait_for_selector(".message-markdown")
        assert page.locator("h1").inner_text() == "标题"
        assert page.locator("strong").inner_text() == "重点"
        assert page.locator("strong mark").inner_text() == "重点"
        assert page.locator("li").inner_text() == "第一项"
        assert page.get_by_text("链接").get_attribute("href") == "https://example.com/a-b#section"
        assert page.locator(".katex").count() == 1
        assert page.locator("code").inner_text() == "a**b &amp;"
        assert "的实体 的" in page.locator(".message-markdown").inner_text()
        assert page.locator(".message-markdown script").count() == 0
        assert not page.get_by_text("危险").evaluate("e => !!e.closest('a')")
        page.evaluate("(text) => window.testText = text", "")
        print("PASS markdown, links, formula, code, highlighting, entity, HTML and unsafe protocols")
        browser.close()

if __name__ == "__main__":
    main()
