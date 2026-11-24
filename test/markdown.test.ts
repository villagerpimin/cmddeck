import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, escapeHtml } from "../app/renderer/src/lib/markdown.ts";

test("标题、粗体、行内代码、列表被渲染", () => {
  const html = renderMarkdown("# 标题\n**粗** 与 `code`\n- 一\n- 二");
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<ul><li>一<\/li><li>二<\/li><\/ul>/);
});

test("[[commandId]] 渲染成内部链接", () => {
  const html = renderMarkdown("先启动 [[frpc]] 再启动 nginx");
  assert.match(html, /<a href="#cmd:frpc" class="cmdk-link">frpc<\/a>/);
});

test("HTML 被转义，脚本注入不成立", () => {
  const html = renderMarkdown('<script>alert(1)</script>\n[点我](javascript:alert(1))');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  // javascript: 协议不在允许名单里，不该变成链接
  assert.doesNotMatch(html, /href="javascript:/);
});

test("代码块保留原文并转义", () => {
  const html = renderMarkdown("```\nconst a = 1 < 2;\n```");
  assert.match(html, /<pre><code>const a = 1 &lt; 2;<\/code><\/pre>/);
});

test("escapeHtml 处理五个危险字符", () => {
  assert.equal(escapeHtml(`<&>"'`), "&lt;&amp;&gt;&quot;&#39;");
});
