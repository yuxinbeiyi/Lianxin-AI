import { Children, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import rehypeKatex from "rehype-katex";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { BilibiliMessageLine } from "./BilibiliMessageLine";
import { openBilibiliVideo } from "../services/openBilibiliVideo";
import { splitBilibiliLinks } from "../utils/bilibiliLinks";
import "katex/dist/katex.min.css";
import "./MessageContent.css";

function SafeLink({ href, children }: { href?: string; children?: ReactNode }) {
  const [error, setError] = useState("");
  if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>;
  const part = splitBilibiliLinks(href);
  let parsed: URL;
  try { parsed = new URL(href); } catch { return <>{children}</>; }
  if (parsed.username || parsed.password) return <>{children}</>;
  const bvid = part.length === 1 && !parsed.search && !parsed.hash ? part[0].bvid : undefined;
  return <><a href={href} target="_blank" rel="noopener noreferrer" onClick={event => {
    if (bvid) {
      event.preventDefault();
      void openBilibiliVideo(bvid).catch(() => setError("链接打开失败，请复制后在浏览器中打开。"));
    } else if (isTauri()) {
      event.preventDefault();
      void invoke("plugin:shell|open", { path: href, with: null }).catch(() => setError("链接打开失败，请复制后在浏览器中打开。"));
    }
  }}>{children}</a>{error && <span role="alert">{error}</span>}</>;
}

function textLinks(children: ReactNode) {
  return Children.map(children, child => typeof child === "string"
    ? <BilibiliMessageLine text={child} /> : child);
}

type TreeNode = { type: string; tagName?: string; value?: string; children?: TreeNode[]; properties?: Record<string, unknown> };
function highlightText(query: string) {
  return () => (tree: TreeNode) => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return;
    function visit(node: TreeNode) {
      if (!node.children || ["code", "pre", "math", "svg"].includes(node.tagName || "") || String(node.properties?.className || "").includes("katex")) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== "text" || !child.value) { visit(child); return [child]; }
        const text = child.value, lower = text.toLocaleLowerCase(), parts: TreeNode[] = [];
        let offset = 0, at = lower.indexOf(needle);
        while (at >= 0) {
          if (at > offset) parts.push({ type: "text", value: text.slice(offset, at) });
          parts.push({ type: "element", tagName: "mark", properties: {}, children: [{ type: "text", value: text.slice(at, at + needle.length) }] });
          offset = at + needle.length;
          at = lower.indexOf(needle, offset);
        }
        if (!parts.length) return [child];
        if (offset < text.length) parts.push({ type: "text", value: text.slice(offset) });
        return parts;
      });
    }
    visit(tree);
  };
}

export function MessageContent({ text, highlight = "" }: { text: string; highlight?: string }) {
  return <div className="message-markdown"><ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath, remarkBreaks]}
    rehypePlugins={[rehypeKatex, highlightText(highlight)]}
    components={{
      p: ({ children }) => {
        const notice = Children.toArray(children).some(child => typeof child === "string" && child.startsWith("莲心在 B 站视频《"));
        return <p className={notice ? "bili-comment-notice" : undefined} role={notice ? "status" : undefined}>{textLinks(children)}</p>;
      },
      li: ({ children }) => <li>{textLinks(children)}</li>,
      a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
      img: ({ alt, src }) => <>{src ? <SafeLink href={src}>{alt || "图片链接"}</SafeLink> : alt}</>,
    }}
  >{text}</ReactMarkdown></div>;
}
