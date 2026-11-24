import { useCallback, useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { oneDark } from "@codemirror/theme-one-dark";
import { StreamLanguage } from "@codemirror/language";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { indentWithTab } from "@codemirror/commands";
import { yaml } from "@codemirror/legacy-modes/mode/yaml";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { compareMtime, needsRestart } from "../lib/fileConflict.ts";
import { errText, rpc } from "../lib/api.ts";

/** 按扩展名选语言；没有对应包的退化成纯文本，不为了配色引一堆依赖 */
function langFor(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "json") return json();
  if (ext === "md" || ext === "markdown") return markdown();
  if (ext === "yaml" || ext === "yml") return StreamLanguage.define(yaml);
  if (ext === "toml") return StreamLanguage.define(toml);
  if (ext === "ini" || ext === "conf" || ext === "env" || ext === "properties") {
    return StreamLanguage.define(properties);
  }
  return [];
}

export interface FileEditorProps {
  path: string;
  /** 该文件是否被运行中的实例引用：保存后要提示「需要重启才生效」 */
  instanceRunning: boolean;
  onRequestRestart?: () => void;
}

const POLL_MS = 2000;

export default function FileEditor({ path, instanceRunning, onRequestRestart }: FileEditorProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const openedMtime = useRef<number>(0);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [needRestart, setNeedRestart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // 打开文件：读内容 + 记 mtime
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setDirty(false);
    setConflict(false);
    setNeedRestart(false);
    setError(null);
    void rpc
      .readFile(path)
      .then((r) => {
        if (!alive) return;
        openedMtime.current = r.mtimeMs;
        mountEditor(r.content);
      })
      .catch((err) => { if (alive) setError(errText(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // mountEditor 是稳定引用，不需要进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  function mountEditor(content: string): void {
    if (host.current === null) return;
    view.current?.destroy();
    view.current = new EditorView({
      state: EditorState.create({
        doc: content,
        extensions: [
          basicSetup,
          keymap.of([indentWithTab]),
          oneDark,
          langFor(path),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) setDirty(true);
          }),
          EditorView.theme({ "&": { height: "100%", fontSize: "12px" }, ".cm-scroller": { fontFamily: "ui-monospace, Menlo, monospace" } }),
        ],
      }),
      parent: host.current,
    });
  }

  const save = useCallback(async (force = false): Promise<void> => {
    const v = view.current;
    if (v === null) return;
    setError(null);
    try {
      const r = await rpc.writeFile(path, v.state.doc.toString(), force ? undefined : openedMtime.current);
      openedMtime.current = r.mtimeMs;
      setDirty(false);
      setConflict(false);
      if (needsRestart(instanceRunning ? "running" : "stopped")) setNeedRestart(true);
    } catch (err) {
      const msg = errText(err);
      // 后端用 ConflictError；消息里带「已被外部修改」或 mtime 字样都当冲突处理
      if (/修改|conflict|mtime/i.test(msg)) { setConflict(true); return; }
      setError(msg);
    }
  }, [path, instanceRunning]);

  // Cmd+S 保存
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); };
  }, [save]);

  // 外部变更轮询：只在没有未保存改动时提示，避免打断编辑
  useEffect(() => {
    const timer = setInterval(() => {
      void rpc.statFile(path)
        .then((st) => {
          if (!st.exists || st.mtimeMs === null) return;
          if (compareMtime(openedMtime.current, st.mtimeMs) === "conflict" && !dirty) setConflict(true);
        })
        .catch(() => { /* 轮询失败不打扰用户 */ });
    }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [path, dirty]);

  useEffect(() => () => { view.current?.destroy(); }, []);

  return (
    <div className="editor">
      <div className="editor-bar">
        <span className="editor-path" title={path}>{path.split("/").pop()}</span>
        {dirty && <span className="tag warn">未保存</span>}
        <span className="spacer" />
        <button className="btn primary sm" onClick={() => { void save(); }} disabled={!dirty}>保存</button>
      </div>

      {conflict && (
        <div className="banner warn">
          文件已在外部修改。
          <button onClick={() => { setConflict(false); void rpc.readFile(path).then((r) => { openedMtime.current = r.mtimeMs; mountEditor(r.content); setDirty(false); }); }}>重新加载</button>
          <button onClick={() => { void save(true); }}>覆盖保存</button>
        </div>
      )}
      {needRestart && (
        <div className="banner info">
          配置已保存，需要重启才生效。
          {onRequestRestart !== undefined && <button onClick={onRequestRestart}>重启实例</button>}
        </div>
      )}
      {/* 编辑区必须始终挂载：host.current 为 null 时 mountEditor 会直接返回，内容就丢了 */}
      <div className="editor-host" ref={host} />
      {loading && <p className="empty">读取中…</p>}
    </div>
  );
}
