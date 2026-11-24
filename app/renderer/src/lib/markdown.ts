/** 最小 Markdown 渲染器：只做备注里真会用到的语法，全部输出经过 HTML 转义。 */

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 先转义再套标签——顺序反了就等于开了注入口子 */
function inline(s: string): string {
  let out = escapeHtml(s);
  // 行内代码优先，避免里面的 * _ 被当强调
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => `<code>${code}</code>`);
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  // 内部链接 [[commandId]] → 可点击的 span，由 UI 绑事件
  out = out.replace(/\[\[([A-Za-z0-9_.-]+)\]\]/g, '<a href="#cmd:$1" class="cmdk-link">$1</a>');
  // 普通链接：只允许 http(s) 与 #cmd:
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|#cmd:[A-Za-z0-9_.-]+)\)/g, '<a href="$2">$1</a>');
  return out;
}

/**
 * 渲染成 HTML 片段。
 *
 * 支持：`#`~`###` 标题、`-` 列表、` ``` ` 代码块、段落、行内 code/粗体/斜体、链接、`[[id]]`。
 * 不支持表格、图片、嵌套列表——备注场景用不到，引一个完整解析器反而增加注入面。
 */
export function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeBuf: string[] = [];
  let listBuf: string[] = [];

  const flushList = (): void => {
    if (listBuf.length === 0) return;
    out.push(`<ul>${listBuf.map((li) => `<li>${inline(li)}</li>`).join("")}</ul>`);
    listBuf = [];
  };

  for (const raw of lines) {
    const line = raw;
    if (line.trimStart().startsWith("```")) {
      if (inCode) {
        out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
        codeBuf = [];
        inCode = false;
      } else {
        flushList();
        inCode = true;
      }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }

    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h !== null) {
      flushList();
      const level = (h[1] as string).length;
      out.push(`<h${level}>${inline(h[2] as string)}</h${level}>`);
      continue;
    }
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (li !== null) { listBuf.push(li[1] as string); continue; }

    if (line.trim() === "") { flushList(); continue; }
    flushList();
    out.push(`<p>${inline(line)}</p>`);
  }

  if (inCode) out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
  flushList();
  return out.join("\n");
}
