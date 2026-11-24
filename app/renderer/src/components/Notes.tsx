import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { errText, rpc } from "../lib/api.ts";
import { renderMarkdown } from "../lib/markdown.ts";

export interface NotesProps {
  commandId: string;
  /** 备注里 [[id]] 点击后切换选中命令 */
  onNavigate?: (commandId: string) => void;
}

/**
 * 单条命令的备注。默认渲染 Markdown，双击正文进入编辑，Cmd+S 保存。
 * 保存冲突时不覆盖磁盘内容，交给用户选「重新加载」还是「覆盖」。
 */
export default function Notes({ commandId, onNavigate }: NotesProps) {
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [path, setPath] = useState("");
  const [mtimeMs, setMtimeMs] = useState(0);
  const [editing, setEditing] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    setConflict(false);
    try {
      const r = await rpc.readNotes(commandId);
      setContent(r.content);
      setDraft(r.content);
      setPath(r.path);
      setMtimeMs(r.mtimeMs);
      setEditing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, [commandId]);

  useEffect(() => { void load(); }, [load]);

  // 进入编辑时把光标放到末尾，接着写更顺手
  useEffect(() => {
    if (editing && area.current !== null) {
      const el = area.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);

  const save = useCallback(async (force = false): Promise<void> => {
    setError(null);
    try {
      const r = await rpc.writeNotes(commandId, draft, force ? undefined : mtimeMs);
      setContent(draft);
      setMtimeMs(r.mtimeMs);
      setEditing(false);
      setConflict(false);
    } catch (err) {
      const msg = errText(err);
      if (/修改|conflict|mtime/i.test(msg)) { setConflict(true); return; }
      setError(msg);
    }
  }, [commandId, draft, mtimeMs]);

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); void save(); }
      if (e.key === "Escape") { e.preventDefault(); setDraft(content); setEditing(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); };
  }, [editing, save, content]);

  /** 备注里的 [[cmd:id]] 链接：拦掉默认跳转，改成切换选中 */
  function onBodyClick(e: MouseEvent<HTMLDivElement>): void {
    const target = e.target as HTMLElement;
    if (target.classList.contains("cmdk-link")) {
      e.preventDefault();
      const id = target.getAttribute("href")?.replace(/^#cmd:/, "");
      if (id !== undefined && id !== "" && onNavigate !== undefined) onNavigate(id);
    }
  }

  if (loading) return <p className="empty">读取备注…</p>;

  return (
    <div className="notes">
      <div className="editor-bar">
        <span className="editor-path" title={path}>{path.split("/").pop()}</span>
        {editing && <span className="tag warn">编辑中</span>}
        <span className="spacer" />
        {editing ? (
          <>
            <button className="btn ghost sm" onClick={() => { setDraft(content); setEditing(false); }}>取消</button>
            <button className="btn primary sm" onClick={() => { void save(); }}>保存</button>
          </>
        ) : (
          <button className="btn sm" onClick={() => { setEditing(true); }}>编辑</button>
        )}
      </div>

      {conflict && (
        <div className="banner warn">
          备注已在外部修改。
          <button onClick={() => { void load(); }}>重新加载</button>
          <button onClick={() => { void save(true); }}>覆盖保存</button>
        </div>
      )}
      {error !== null && <div className="banner bad">{error}</div>}

      {editing ? (
        <textarea
          ref={area}
          className="notes-input"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); }}
          spellCheck={false}
          placeholder="写点备注，支持 Markdown。用 [[commandId]] 链接到别的命令。"
        />
      ) : content.trim() === "" ? (
        <p className="empty" onDoubleClick={() => { setEditing(true); }}>还没有备注，双击这里开始写。</p>
      ) : (
        <div
          className="markdown"
          onDoubleClick={() => { setEditing(true); }}
          onClick={onBodyClick}
          // renderMarkdown 内部已对所有文本做过 HTML 转义，链接只放行 http(s) 与 #cmd:
          dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }}
        />
      )}
    </div>
  );
}
