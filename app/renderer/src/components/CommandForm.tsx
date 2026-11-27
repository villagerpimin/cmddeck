import { useCallback, useEffect, useMemo, useState } from "react";
import { errText, rpc } from "../lib/api.ts";
import { parsePastedCommand, previewCommand } from "../lib/parseCommand.ts";

export interface CommandFormProps {
  /** null = 新建 */
  commandId: string | null;
  /** 可选分组：提交时写 id，界面上只显示名称 */
  groups: Array<{ id: string; name: string }>;
  /** commands.list 拿到的配置 mtime，保存时带回去做冲突检测 */
  configMtime: number;
  onSaved: () => void;
  onCancel: () => void;
}

/** `KEY=VALUE` 每行一条；注释与空行忽略 */
function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

function kvText(obj: unknown): string {
  if (obj === null || typeof obj !== "object") return "";
  return Object.entries(obj as Record<string, unknown>)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join("\n");
}

/** profiles 用逗号分隔的 id 列表编辑；vars 保存在各自的 profile 上，这里只编辑 id */
function profilesText(list: unknown): string {
  if (!Array.isArray(list)) return "";
  return list
    .map((p) => (p !== null && typeof p === "object" ? String((p as { id?: unknown }).id ?? "") : ""))
    .filter((s) => s !== "")
    .join(", ");
}

function firstProfileVars(original: Record<string, unknown> | null): Record<string, string> {
  const profiles = original?.profiles;
  if (!Array.isArray(profiles) || profiles.length === 0) return {};
  const vars = (profiles[0] as { vars?: unknown } | null)?.vars;
  if (vars === null || typeof vars !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars as Record<string, unknown>)) out[k] = String(v);
  return out;
}

/**
 * 命令的新建 / 编辑表单。
 *
 * 写盘语义遵循「只写用户显式设过的键」：
 * - `undefined` = 不改（保留 YAML 里的原值 / 新建时不写该键）
 * - `null` = 显式清空（group、notesFile、description 这类可空字段）
 * 编辑时先把 `commands.get` 的原始字段整个铺开，再覆盖表单负责的那几个，未被 UI 管理的键（restart/health/...）原样带回。
 */
export default function CommandForm({ commandId, groups, configMtime, onSaved, onCancel }: CommandFormProps) {
  const isNew = commandId === null;
  const [original, setOriginal] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pasteHint, setPasteHint] = useState<string | null>(null);

  const [id, setId] = useState(commandId ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState("daemon");
  const [cmd, setCmd] = useState("");
  const [cwd, setCwd] = useState("");
  const [group, setGroup] = useState("");
  const [io, setIo] = useState("pty");
  const [dependsOn, setDependsOn] = useState("");
  const [envText, setEnvText] = useState("");
  const [profilesRaw, setProfilesRaw] = useState("");
  const [notesFile, setNotesFile] = useState("");

  useEffect(() => {
    if (commandId === null) return;
    let alive = true;
    setLoading(true);
    void rpc
      .getCommand(commandId)
      .then((r) => {
        if (!alive) return;
        const c = r.command ?? null;
        setOriginal(c);
        if (c !== null) {
          setId(String(c.id ?? commandId));
          setName(String(c.name ?? ""));
          setDescription(c.description === null || c.description === undefined ? "" : String(c.description));
          setKind(String(c.kind ?? "daemon"));
          setCmd(String(c.cmd ?? ""));
          setCwd(String(c.cwd ?? ""));
          setGroup(c.group === null || c.group === undefined ? "" : String(c.group));
          setIo(String(c.io ?? "pty"));
          setDependsOn(Array.isArray(c.dependsOn) ? c.dependsOn.map(String).join(", ") : "");
          setEnvText(kvText(c.env));
          setProfilesRaw(profilesText(c.profiles));
          setNotesFile(c.notesFile === null || c.notesFile === undefined ? "" : String(c.notesFile));
        }
      })
      .catch((err) => { if (alive) setError(errText(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [commandId]);

  const parsedEnv = useMemo(() => parseKv(envText), [envText]);
  const vars = useMemo(() => firstProfileVars(original), [original]);
  const preview = useMemo(() => previewCommand(cmd, vars, parsedEnv), [cmd, vars, parsedEnv]);

  const splitList = (s: string): string[] =>
    s.split(",").map((x) => x.trim()).filter((x) => x !== "");

  /** 组出要写盘的字段；undefined 键会被 writeFields 跳过 */
  const payload = useCallback((): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...(original ?? {}) };
    out.id = id.trim();
    out.cmd = cmd.trim();
    out.cwd = cwd.trim();

    // 可选项：新建时为空就不写，避免给新命令灌一堆默认值
    const opt = (key: string, value: unknown): void => {
      if (value === "" || value === undefined) {
        if (!isNew) return;              // 编辑态空值 = 不改，保留原值
        delete out[key];
        return;
      }
      out[key] = value;
    };
    opt("name", name.trim());
    opt("description", description.trim());
    opt("kind", kind);
    opt("io", io);
    opt("notesFile", notesFile.trim());

    // 分组：清空是「移出分组」，必须显式写 null 才生效
    out.group = group === "" ? null : group;
    out.dependsOn = splitList(dependsOn);
    out.env = parsedEnv;
    // profiles 只编辑 id 列表：原有 profile 的 vars/files 必须按 id 匹配保留，否则改一下列表就丢配置
    const existingProfiles = Array.isArray(original?.profiles)
      ? (original.profiles as Array<Record<string, unknown>>)
      : [];
    out.profiles = splitList(profilesRaw).map((pid) => {
      const prev = existingProfiles.find((p) => p !== null && typeof p === "object" && p.id === pid);
      return prev !== undefined ? { ...prev } : { id: pid };
    });
    return out;
  }, [original, id, cmd, cwd, name, description, kind, io, notesFile, group, dependsOn, parsedEnv, profilesRaw, isNew]);

  /** 把粘贴的整条命令拆成 cwd + cmd，并提示识别到的配置文件 */
  function applyPaste(): void {
    const parsed = parsePastedCommand(cmd);
    if (parsed === null) { setPasteHint("没解析出命令内容"); return; }
    setCmd(parsed.cmd);
    if (parsed.cwd !== null) setCwd(parsed.cwd);
    setPasteHint(
      parsed.files.length > 0
        ? `识别到配置文件：${parsed.files.join(", ")}（可在 profiles.files 里登记）`
        : null,
    );
  }

  /** 调起 Finder 选工作目录；取消就保持原值，不把空串写回去 */
  async function pickCwd(): Promise<void> {
    setError(null);
    try {
      const picked = await window.cmddeck.pickDirectory({
        title: "选择工作目录",
        defaultPath: cwd.trim() === "" ? undefined : cwd.trim(),
      });
      if (picked !== null) setCwd(picked);
    } catch (err) {
      setError(errText(err));
    }
  }

  async function save(): Promise<void> {
    setError(null);
    setConflict(false);
    const body = payload();
    if (String(body.id).trim() === "") { setError("id 不能为空"); return; }
    if (String(body.cmd).trim() === "") { setError("cmd 不能为空"); return; }
    if (String(body.cwd).trim() === "") { setError("cwd 不能为空"); return; }

    setSaving(true);
    try {
      // 先跑一遍后端校验：分组/依赖引用不存在这类问题在这里就拦住，不留坏 YAML 到磁盘
      const check = await rpc.validate(body);
      if (!check.ok) { setError(check.errors.join("\n")); return; }
      await rpc.upsertCommand(body, configMtime);
      onSaved();
    } catch (err) {
      const msg = errText(err);
      if (/修改|conflict|mtime/i.test(msg)) { setConflict(true); return; }
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="empty">读取命令…</p>;

  return (
    <div className="form">
      <div className="editor-bar">
        <span className="editor-path">{isNew ? "新建命令" : `编辑 ${commandId}`}</span>
        <span className="spacer" />
        <button className="btn ghost" onClick={onCancel}>取消</button>
        <button className="btn primary" disabled={saving} onClick={() => { void save(); }}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
      {/* 头部固定，内容区自己滚：字段多的时候「保存」不会跟着飘走 */}
      <div className="form-body">

      {conflict && (
        <div className="banner warn">
          配置已被外部修改，本次保存不会覆盖磁盘内容。请先重新加载配置再改。
        </div>
      )}
      {error !== null && <div className="banner bad" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}

      <div className="form-grid">
        <label>
          <span>id</span>
          <input value={id} onChange={(e) => { setId(e.target.value); }} disabled={!isNew} placeholder="my-api" />
        </label>
        <label>
          <span>名称</span>
          <input value={name} onChange={(e) => { setName(e.target.value); }} placeholder="留空则用 id" />
        </label>
        <label className="wide">
          <span>命令</span>
          <textarea
            className="mono"
            rows={3}
            value={cmd}
            onChange={(e) => { setCmd(e.target.value); setPasteHint(null); }}
            placeholder="pnpm dev --port {port}"
          />
          <span className="hint">
            支持 {"{var}"} 与 {"{env:NAME}"}。整条粘贴 <code>cd /x &amp;&amp; run</code> 后点右侧按钮可自动拆分。
            <button className="mini" onClick={applyPaste}>解析粘贴</button>
          </span>
          {pasteHint !== null && <span className="hint ok">{pasteHint}</span>}
        </label>

        <div className="field wide">
          <span>工作目录 cwd</span>
          <div className="field-row">
            <input value={cwd} onChange={(e) => { setCwd(e.target.value); }} placeholder="~/Works/my-app" />
            <button type="button" className="btn" onClick={() => { void pickCwd(); }}>选择…</button>
          </div>
        </div>

        <label>
          <span>类型</span>
          <select value={kind} onChange={(e) => { setKind(e.target.value); }}>
            <option value="daemon">daemon（常驻）</option>
            <option value="task">task（一次性）</option>
          </select>
        </label>
        <label>
          <span>io</span>
          <select value={io} onChange={(e) => { setIo(e.target.value); }}>
            <option value="pty">pty（终端）</option>
            <option value="pipe">pipe（普通管道）</option>
          </select>
        </label>

        <label>
          <span>分组</span>
          <select value={group} onChange={(e) => { setGroup(e.target.value); }}>
            <option value="">（无）</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            {/* 命令引用了一个没在 groups 里声明的 id：保留原值，别一保存就被清空 */}
            {group !== "" && !groups.some((g) => g.id === group) && (
              <option value={group}>{group}（未在 groups 里声明）</option>
            )}
          </select>
        </label>
        <label>
          <span>依赖 dependsOn</span>
          <input value={dependsOn} onChange={(e) => { setDependsOn(e.target.value); }} placeholder="db, api/worker" />
        </label>

        <label className="wide">
          <span>环境变量（每行 KEY=VALUE）</span>
          <textarea className="mono" rows={3} value={envText} onChange={(e) => { setEnvText(e.target.value); }} placeholder="NODE_ENV=development" />
        </label>

        <label className="wide">
          <span>profiles（逗号分隔的 id）</span>
          <input value={profilesRaw} onChange={(e) => { setProfilesRaw(e.target.value); }} placeholder="default, worker" />
        </label>

        <label className="wide">
          <span>备注文件 notesFile</span>
          <input value={notesFile} onChange={(e) => { setNotesFile(e.target.value); }} placeholder="留空则用默认路径" />
        </label>
      </div>

      <div className="preview">
        <div className="preview-head">预览</div>
        <pre className="preview-body">{preview.text === "" ? "（还没写命令）" : preview.text}</pre>
        {preview.missing.length > 0 && (
          <div className="hint warn">这些变量没定义：{preview.missing.join(", ")}</div>
        )}
      </div>
      </div>
    </div>
  );
}
