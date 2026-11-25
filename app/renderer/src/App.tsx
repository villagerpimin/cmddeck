import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import type { CommandInfo, ConfigFileEntry, InstanceStatus, SupervisorInfo } from "./types.ts";
import type { CommandsListResult } from "./lib/api.ts";
import { errText, rpc } from "./lib/api.ts";
import CommandForm from "./components/CommandForm.tsx";
import FileEditor from "./components/FileEditor.tsx";
import Notes from "./components/Notes.tsx";
import SearchPalette from "./components/SearchPalette.tsx";
import { usePrompt } from "./components/PromptDialog.tsx";
import { validateGroupName, validateNewGroupName, validateNewConfigPath } from "./lib/input-rules.ts";
import { canStart, startBlockedReason } from "./lib/instance-actions.ts";

type ConnStatus = "connected" | "disconnected";
type Tab = "overview" | "config" | "notes" | "log";

/** base64 → utf8 文本；日志事件里 data 是 base64 */
function decodeLog(data: string): string {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function stateLabel(s: InstanceStatus | undefined): string {
  if (s === undefined) return "未加载";
  if (s.state === "unhealthy") return "不健康";
  if (s.state === "crashed") return "已崩溃";
  if (s.state === "failed") return "已放弃";
  if (s.state === "running") return "运行中";
  if (s.state === "starting") return "启动中";
  if (s.state === "stopping") return "停止中";
  return "已停止";
}

function stateTone(s: InstanceStatus | undefined): string {
  if (s === undefined) return "idle";
  switch (s.state) {
    case "running": return "ok";
    case "starting":
    case "stopping": return "busy";
    case "unhealthy": return "warn";
    case "crashed":
    case "failed": return "bad";
    default: return "idle";
  }
}

function uptime(startedAt: string | null): string {
  if (startedAt === null) return "—";
  const ms = Date.now() - new Date(startedAt).getTime();
  if (ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${s % 60}s`;
  return `${s}s`;
}

function firstInstanceId(commands: CommandInfo[]): string | null {
  const first = commands[0];
  if (first === undefined) return null;
  const profile = first.profiles[0];
  return profile === undefined ? null : `${first.id}/${profile}`;
}

const EMPTY: CommandsListResult = { commands: [], groups: [], mtime: 0, configError: null };

export default function App() {
  const [status, setStatus] = useState<ConnStatus>("disconnected");
  const [data, setData] = useState<CommandsListResult>(EMPTY);
  const [instances, setInstances] = useState<Record<string, InstanceStatus>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [log, setLog] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** undefined = 不在编辑；null = 新建；string = 编辑该命令 */
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  /** 展开「⋯」操作的分组 id */
  const [groupMenu, setGroupMenu] = useState<string | null>(null);
  /** 正在拖的命令 id：ref 给 dragover 同步读，state 只用来给同一命令的所有行加样式 */
  const dragCommandRef = useRef<string | null>(null);
  const [dragCommand, setDragCommand] = useState<string | null>(null);
  /** 当前悬停的分组 id；null = 没有目标，"" = 未分组 */
  const [dropGroup, setDropGroup] = useState<string | null>(null);
  const [configFiles, setConfigFiles] = useState<ConfigFileEntry[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [sup, setSup] = useState<SupervisorInfo | null>(null);
  const [supBusy, setSupBusy] = useState(false);
  /** 一次性提示（复制成功等），2 秒后自动消失 */
  const [flash, setFlash] = useState<string | null>(null);
  /** 输入对话框：window.prompt 在 Electron 里会抛错，统一走这个 */
  const [prompt, promptDialog] = usePrompt();

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const c = await rpc.commands();
      const i = await rpc.instances();
      setData(c);
      setInstances(i);
      setError(null);
      setSelected((prev) => prev ?? firstInstanceId(c.commands));
    } catch (err) {
      setError(errText(err));
    }
  }, []);

  useEffect(() => {
    void window.cmddeck.status().then(setStatus);
    return window.cmddeck.onStatus(setStatus);
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    void refresh();
  }, [status, refresh]);

  useEffect(() => {
    const off = window.cmddeck.onEvent((e) => {
      if (e.type === "state" && typeof e.instanceId === "string") {
        const id = e.instanceId;
        setInstances((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), ...(e as Partial<InstanceStatus>) } as InstanceStatus }));
        return;
      }
      if (e.type === "log" && typeof e.instanceId === "string" && typeof e.data === "string") {
        if (e.instanceId !== selected) return;
        const chunk = decodeLog(e.data);
        setLog((prev) => (prev + chunk).slice(-200_000));
        return;
      }
      if (e.type === "health" && typeof e.instanceId === "string") {
        const id = e.instanceId;
        setInstances((prev) => {
          const cur = prev[id];
          if (cur === undefined) return prev;
          return { ...prev, [id]: { ...cur, health: { healthy: e.healthy === true, detail: typeof e.detail === "string" ? e.detail : undefined } } };
        });
      }
    });
    return off;
  }, [selected]);

  useEffect(() => {
    if (selected === null || status !== "connected") return;
    setLog("");
    void rpc.tail(selected).then((r) => { setLog(decodeLog(r.data)); }).catch(() => { setLog(""); });
  }, [selected, status]);

  // supervisor 进程状态轮询：启动要经历「未运行 → 启动中 → 已连接」，光靠 status 事件看不到中间态
  useEffect(() => {
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const info = await window.cmddeck.supervisorInfo();
        if (alive) setSup(info);
      } catch { /* 主进程还没装好 handler 时忽略 */ }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  useEffect(() => {
    /** 模态输入框开着时不叠搜索面板：dialog 在 top layer，面板会被压在下面看不见 */
    const modalOpen = (): boolean => document.querySelector("dialog[open]") !== null;
    const off = window.cmddeck.onFocusSearch(() => { if (!modalOpen()) setPaletteOpen(true); });
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (modalOpen()) return;
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => { off(); window.removeEventListener("keydown", onKey); };
  }, []);

  // flash 自动消失
  useEffect(() => {
    if (flash === null) return;
    const timer = setTimeout(() => { setFlash(null); }, 1800);
    return () => { clearTimeout(timer); };
  }, [flash]);

  const commandId = selected === null ? null : selected.split("/")[0] ?? null;
  const command = useMemo(
    () => (commandId === null ? undefined : data.commands.find((c) => c.id === commandId)),
    [commandId, data.commands],
  );

  /** 配置 tab 的数据：profile.files（只读）+ 命令级 configFiles（带备注、可增删） */
  const reloadFiles = useCallback(async (): Promise<void> => {
    if (commandId === null) return;
    try {
      const r = await rpc.getCommand(commandId);
      setConfigFiles(r.files);
      setActiveFile((prev) => (prev !== null && r.files.some((f) => f.path === prev) ? prev : null));
    } catch {
      setConfigFiles([]);
    }
  }, [commandId]);

  useEffect(() => {
    if (tab !== "config") return;
    void reloadFiles();
  }, [tab, reloadFiles, data.mtime]);

  /** 写回命令级 configFiles：只带 id + configFiles，其他字段由 writeFields 原样保留 */
  const saveConfigFiles = useCallback(async (next: Array<{ path: string; note: string | null }>): Promise<boolean> => {
    if (commandId === null) return false;
    setError(null);
    try {
      await rpc.upsertCommand({ id: commandId, configFiles: next }, data.mtime);
      await refresh();
      await reloadFiles();
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    }
  }, [commandId, data.mtime, refresh, reloadFiles]);

  const startSupervisor = useCallback(async (): Promise<void> => {
    setSupBusy(true);
    setError(null);
    try {
      const r = await window.cmddeck.startSupervisor();
      if (r.error !== null) setError(r.error);
      setSup(await window.cmddeck.supervisorInfo());
    } catch (err) {
      setError(errText(err));
    } finally {
      setSupBusy(false);
    }
  }, []);

  const stopSupervisor = useCallback(async (): Promise<void> => {
    if (!window.confirm("停止 supervisor？它管的常驻命令都会一起停掉。")) return;
    setSupBusy(true);
    setError(null);
    try {
      const r = await window.cmddeck.stopSupervisor();
      if (r.error !== null) setError(r.error);
      setSup(await window.cmddeck.supervisorInfo());
      await refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setSupBusy(false);
    }
  }, [refresh]);

  const restartSupervisor = useCallback(async (): Promise<void> => {
    if (!window.confirm("重启 supervisor？它管的常驻命令会停掉，随后按配置自动恢复，期间短暂中断。")) return;
    setSupBusy(true);
    setError(null);
    try {
      const r = await window.cmddeck.restartSupervisor();
      if (!r.restarted) setError(r.error ?? "重启 supervisor 失败");
      // 连接状态由主进程轮询回推，断开→重连后 useEffect 会自己刷新列表，这里不硬刷
      setSup(await window.cmddeck.supervisorInfo());
    } catch (err) {
      setError(errText(err));
    } finally {
      setSupBusy(false);
    }
  }, []);

  const act = useCallback(async (method: string, id: string): Promise<void> => {
    setBusy(id);
    setError(null);
    try {
      await window.cmddeck.request(method, { instanceId: id });
      await refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  /** 分组树：先按配置里 groups 的顺序，再把配置外的分组补在后面 */
  const tree = useMemo(() => {
    const byGroup = new Map<string, CommandInfo[]>();
    for (const c of data.commands) {
      const key = c.group ?? "";
      const arr = byGroup.get(key);
      if (arr === undefined) byGroup.set(key, [c]); else arr.push(c);
    }
    const known = data.groups.map((g) => g.id);
    const extra = [...byGroup.keys()].filter((k) => k !== "" && !known.includes(k));
    const sections = [...known, ...extra].map((gid) => ({
      id: gid,
      name: data.groups.find((g) => g.id === gid)?.name ?? gid,
      commands: byGroup.get(gid) ?? [],
      isGroup: true,
    }));
    const loose = byGroup.get("");
    if (loose !== undefined) sections.push({ id: "", name: "未分组", commands: loose, isGroup: false });
    return sections.filter((s) => s.commands.length > 0 || s.isGroup);
  }, [data.commands, data.groups]);

  const sel = selected !== null ? instances[selected] : undefined;
  const busyOrIdle = busy !== null;
  /** 进程还在的实例「启动」要置灰：重复点只会撞上 supervisor 的守卫，纯属误导 */
  const startable = canStart(sel);
  const startTitle = startBlockedReason(sel);

  // ===== 拖动换分组 =====

  /** 拖动一行 = 移动它所在的整条命令（group 是命令级字段，多 profile 一起走） */
  function beginDrag(e: ReactDragEvent<HTMLButtonElement>, commandId: string): void {
    dragCommandRef.current = commandId;
    setDragCommand(commandId);
    e.dataTransfer.effectAllowed = "move";
    // 不设 data，部分平台不会启动拖拽
    e.dataTransfer.setData("text/plain", commandId);
  }

  function endDrag(): void {
    dragCommandRef.current = null;
    setDragCommand(null);
    setDropGroup(null);
  }

  function overGroup(e: ReactDragEvent<HTMLDivElement>, groupId: string): void {
    if (dragCommandRef.current === null) return;
    // 不 preventDefault 浏览器就不允许 drop
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropGroup !== groupId) setDropGroup(groupId);
  }

  function leaveGroup(e: ReactDragEvent<HTMLDivElement>): void {
    // 子元素之间移动也会触发 dragleave；relatedTarget 还在容器里就不算真的离开
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    setDropGroup(null);
  }

  async function dropOnGroup(e: ReactDragEvent<HTMLDivElement>, groupId: string): Promise<void> {
    e.preventDefault();
    const commandId = dragCommandRef.current ?? e.dataTransfer.getData("text/plain");
    endDrag();
    await moveCommandToGroup(commandId, groupId === "" ? null : groupId);
  }

  /** 把命令挪到目标分组；目标组为 null 表示未分组 */
  async function moveCommandToGroup(commandId: string, group: string | null): Promise<void> {
    if (commandId === "") return;
    const target = data.commands.find((c) => c.id === commandId);
    if (target === undefined || (target.group ?? null) === group) return;
    setError(null);
    try {
      await rpc.upsertCommand({ id: commandId, group }, data.mtime);
      await refresh();
      const label = group === null ? "未分组" : (data.groups.find((g) => g.id === group)?.name ?? group);
      setFlash(`已移到「${label}」`);
    } catch (err) {
      setError(errText(err));
    }
  }

  function toggleGroup(gid: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid); else next.add(gid);
      return next;
    });
  }

  async function removeCommand(id: string): Promise<void> {
    if (!window.confirm(`删除命令 ${id}？正在运行时会一并停掉。`)) return;
    setBusy(id);
    setError(null);
    try {
      await rpc.deleteCommand(id, true, data.mtime);
      setEditing(undefined);
      await refresh();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  }

  // ===== 分组 CRUD =====

  async function createGroup(): Promise<void> {
    // 侧栏里已经显示的分组名都算占用（含命令引用了但没在 groups 里声明的）
    const takenNames = tree.filter((s) => s.isGroup).map((s) => s.name);
    const name = await prompt({
      title: "新建分组",
      label: "分组名称",
      placeholder: "例如 生产环境",
      validate: (value) => validateNewGroupName(value, takenNames),
    });
    if (name === null) return;
    try {
      // 只传 name：id 由 supervisor 按名称生成并保证不与现有分组冲突
      await rpc.upsertGroup({ name }, data.mtime);
      setGroupMenu(null);
      await refresh();
      setFlash(`已创建分组 ${name}`);
    } catch (err) {
      setError(errText(err));
    }
  }

  /** 整组启动 / 停止：菜单点完就收起，错误走顶部错误条 */
  function startGroup(id: string): void {
    setGroupMenu(null);
    void rpc.startGroup(id).then(refresh).catch((e: unknown) => { setError(errText(e)); });
  }

  function stopGroup(id: string): void {
    setGroupMenu(null);
    void rpc.stopGroup(id).then(refresh).catch((e: unknown) => { setError(errText(e)); });
  }

  async function renameGroup(id: string, current: string): Promise<void> {
    const name = await prompt({
      title: "重命名分组",
      label: "新的显示名",
      hint: `分组 id：${id}`,
      defaultValue: current,
      validate: validateGroupName,
    });
    if (name === null) return;
    try {
      await rpc.upsertGroup({ id, name }, data.mtime);
      setGroupMenu(null);
      await refresh();
    } catch (err) {
      setError(errText(err));
    }
  }

  async function deleteGroup(id: string): Promise<void> {
    if (!window.confirm(`删除分组 ${id}？组内命令不会被删，只会变成未分组。`)) return;
    try {
      await rpc.deleteGroup(id, data.mtime);
      setGroupMenu(null);
      await refresh();
    } catch (err) {
      setError(errText(err));
    }
  }

  // ===== 配置文件 =====

  async function addConfigFile(): Promise<void> {
    const existing = configFiles
      .filter((f) => f.from === "command")
      .map((f) => ({ path: f.path, note: f.note }));
    const path = await prompt({
      title: "添加配置文件",
      label: "配置文件路径",
      hint: "相对 cwd、绝对路径或 ~/x 都行",
      placeholder: "例如 config/app.yaml",
      validate: (value) => validateNewConfigPath(value, existing.map((f) => f.path)),
    });
    if (path === null) return;
    const saved = await saveConfigFiles([...existing, { path, note: null }]);
    if (saved) setFlash("已添加配置文件");
  }

  async function removeConfigFile(path: string): Promise<void> {
    if (!window.confirm(`把 ${path} 从这条命令的配置文件列表里移除？（只是取消登记，不动磁盘文件）`)) return;
    const existing = configFiles
      .filter((f) => f.from === "command" && f.path !== path)
      .map((f) => ({ path: f.path, note: f.note }));
    await saveConfigFiles(existing);
    setActiveFile((prev) => (prev === path ? null : prev));
  }

  async function saveFileNote(path: string, note: string): Promise<void> {
    const current = configFiles.find((f) => f.path === path);
    if (current === undefined || current.note === note) return;
    const next = configFiles
      .filter((f) => f.from === "command")
      .map((f) => ({ path: f.path, note: f.path === path ? note : f.note }));
    await saveConfigFiles(next);
  }

  // ===== 日志 =====

  async function clearLog(): Promise<void> {
    if (selected === null) return;
    if (!window.confirm("清空这条实例的日志文件？")) return;
    setError(null);
    try {
      await rpc.clearLog(selected);
      setLog("");
      setFlash("日志已清空");
    } catch (err) {
      setError(errText(err));
    }
  }

  async function copyCommand(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setFlash("命令已复制");
    } catch (err) {
      setError(`复制失败：${errText(err)}`);
    }
  }

  return (
    <div className="app">
      <header className="titlebar">
        <span className="brand">CmdDeck</span>
        <span className={`conn ${status}`}>
          {status === "connected"
            ? (sup?.managedPid != null ? `已连接 · pid ${sup.managedPid}` : "已连接")
            : (sup?.starting === true ? "supervisor 启动中…" : "supervisor 未运行")}
        </span>
        {status !== "connected" && (
          <button
            className="btn sm"
            disabled={supBusy || sup?.starting === true}
            onClick={() => { void startSupervisor(); }}
            title={sup?.logFile ?? undefined}
          >
            {supBusy || sup?.starting === true ? "启动中…" : "启动 supervisor"}
          </button>
        )}
        {status === "connected" && (
          <button
            className="btn sm"
            disabled={supBusy}
            onClick={() => { void restartSupervisor(); }}
            title="停掉当前 supervisor 再拉起：让后端代码/配置彻底重载，期间受管命令会短暂中断"
          >
            {supBusy ? "处理中…" : "重启 supervisor"}
          </button>
        )}
        {status === "connected" && sup?.managedPid != null && (
          <button className="btn sm" disabled={supBusy} onClick={() => { void stopSupervisor(); }}>
            停止 supervisor
          </button>
        )}
        <span className="spacer" />
        {flash !== null && <span className="flash">{flash}</span>}
        <button className="btn sm ghost" onClick={() => { setPaletteOpen(true); }} title="Cmd+K">搜索</button>
        <button className="btn sm" onClick={() => { setEditing(null); }}>新建命令</button>
      </header>

      {data.configError !== null && (
        <div className="banner bad">
          commands.yaml 有错误，沿用的还是上一份可用配置：{data.configError}
          <button onClick={() => { void rpc.reloadConfig().then(refresh); }}>重新加载</button>
        </div>
      )}
      {error !== null && <div className="banner bad">{error}</div>}

      <div className="body">
        <aside className="sidebar">
          {tree.length === 0 && <p className="empty">没有命令。点右上「新建命令」或直接编辑 commands.yaml。</p>}
          {tree.map((section) => (
            <div
              key={section.id === "" ? "__loose" : section.id}
              className={`group ${dropGroup === section.id ? "drop-target" : ""}`}
              onDragOver={(e) => { overGroup(e, section.id); }}
              onDragLeave={leaveGroup}
              onDrop={(e) => { void dropOnGroup(e, section.id); }}
            >
              <div className="group-head">
                <button className="twisty" onClick={() => { toggleGroup(section.id); }}>
                  {collapsed.has(section.id) ? "▸" : "▾"}
                </button>
                <span className="group-name">{section.name}</span>
                {section.isGroup && (
                  <button
                    className="mini"
                    title="分组操作"
                    onClick={() => { setGroupMenu((prev) => (prev === section.id ? null : section.id)); }}
                  >
                    ⋯
                  </button>
                )}
              </div>
              {groupMenu === section.id && section.isGroup && (
                <div className="group-menu">
                  <button className="btn sm" onClick={() => { void startGroup(section.id); }}>启动</button>
                  <button className="btn sm" onClick={() => { void stopGroup(section.id); }}>停止</button>
                  <button className="btn sm" onClick={() => { void renameGroup(section.id, section.name); }}>重命名</button>
                  <button className="btn sm danger" onClick={() => { void deleteGroup(section.id); }}>删除分组</button>
                </div>
              )}
              {!collapsed.has(section.id) && section.commands.map((cmd) =>
                cmd.profiles.map((profile) => {
                  const iid = `${cmd.id}/${profile}`;
                  const st = instances[iid];
                  return (
                    <button
                      key={iid}
                      className={`row ${selected === iid ? "active" : ""} ${dragCommand === cmd.id ? "dragging" : ""}`}
                      draggable
                      onDragStart={(e) => { beginDrag(e, cmd.id); }}
                      onDragEnd={endDrag}
                      onClick={() => { setSelected(iid); setEditing(undefined); }}
                      onContextMenu={(e) => {
                        // 右键直接复制命令：从列表拿命令比去详情页翻更快
                        e.preventDefault();
                        void copyCommand(cmd.cmd);
                      }}
                      title={`${cmd.cmd}\n（右键复制命令 · 拖动可换分组）`}
                    >
                      <span className={`dot ${stateTone(st)}`} />
                      <span className="row-name">{cmd.name}</span>
                      <span className="row-profile">{profile}</span>
                      <span className="row-state">{stateLabel(st)}</span>
                    </button>
                  );
                }),
              )}
            </div>
          ))}
          <button className="btn sm ghost group-add" onClick={() => { void createGroup(); }}>+ 新建分组</button>
        </aside>

        <main className="detail">
          {editing !== undefined ? (
            <CommandForm
              commandId={editing}
              groups={data.groups}
              configMtime={data.mtime}
              onSaved={() => { setEditing(undefined); void refresh(); }}
              onCancel={() => { setEditing(undefined); }}
            />
          ) : selected === null ? (
            <p className="empty">选左边的命令看状态、配置、备注和日志。</p>
          ) : (
            <>
              <div className="head">
                <h1>{command?.name ?? commandId}</h1>
                <div className="actions">
                  <button
                    className="primary"
                    disabled={busyOrIdle || !startable}
                    title={startTitle}
                    onClick={() => void act("instances.start", selected)}
                  >
                    启动
                  </button>
                  <button disabled={busyOrIdle} onClick={() => void act("instances.restart", selected)}>重启</button>
                  <button disabled={busyOrIdle} onClick={() => void act("instances.stop", selected)}>停止</button>
                  <span className="sep" />
                  <button className="ghost" onClick={() => { if (command !== undefined) void copyCommand(command.cmd); }}>复制命令</button>
                  <button className="ghost" onClick={() => { setEditing(commandId); }}>编辑命令</button>
                  <button className="danger" onClick={() => { if (commandId !== null) void removeCommand(commandId); }}>删除</button>
                </div>
              </div>

              <div className="tabs">
                {(["overview", "config", "notes", "log"] as Tab[]).map((t) => (
                  <button key={t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => { setTab(t); }}>
                    {{ overview: "概览", config: "配置", notes: "备注", log: "日志" }[t]}
                  </button>
                ))}
              </div>

              {tab === "overview" && (
                <div className="pane">
                  <dl className="facts">
                    <dt>实例</dt><dd>{selected}</dd>
                    <dt>状态</dt><dd>{stateLabel(sel)}</dd>
                    <dt>期望</dt><dd>{sel?.desiredState ?? "—"}</dd>
                    <dt>pid / pgid</dt><dd>{sel?.pid ?? "—"} / {sel?.pgid ?? "—"}</dd>
                    <dt>运行时长</dt><dd>{uptime(sel?.startedAt ?? null)}</dd>
                    <dt>重启次数</dt><dd>{sel?.restarts ?? 0}</dd>
                    <dt>退出码</dt><dd>{sel?.exitCode ?? "—"}</dd>
                    <dt>健康</dt>
                    <dd>{sel?.health === undefined || sel.health === null ? "—" : sel.health.healthy ? "正常" : `异常：${sel.health.detail ?? ""}`}</dd>
                    {sel?.lastError != null && (<><dt>最近错误</dt><dd className="err-text">{sel.lastError}</dd></>)}
                  </dl>
                </div>
              )}

              {tab === "config" && (
                <div className="pane fill">
                  {configFiles.length === 0 ? (
                    <p className="empty">
                      还没有配置文件。点下面「添加配置文件」指定一个路径，
                      或者在这条命令的 <code>profiles[].files</code> 里登记。
                    </p>
                  ) : (
                    <div className="cfglist">
                      {configFiles.map((f) => (
                        <div
                          key={f.path}
                          className={`cfgrow ${activeFile === f.path ? "active" : ""}`}
                          onClick={() => { setActiveFile(f.path); }}
                        >
                          <span className="cfg-name">{f.path.split("/").pop()}</span>
                          <span className="cfg-path" title={f.path}>{f.path}</span>
                          {f.from === "command" ? (
                            <input
                              className="cfg-note"
                              defaultValue={f.note ?? ""}
                              placeholder="备注…"
                              onClick={(e) => { e.stopPropagation(); }}
                              onBlur={(e) => { void saveFileNote(f.path, e.target.value); }}
                            />
                          ) : (
                            <span className="cfg-note ro">来自 profile.files</span>
                          )}
                          <button
                            className="btn sm"
                            onClick={(e) => { e.stopPropagation(); setActiveFile(f.path); }}
                          >
                            编辑
                          </button>
                          {f.from === "command" && (
                            <button
                              className="btn sm danger"
                              onClick={(e) => { e.stopPropagation(); void removeConfigFile(f.path); }}
                            >
                              移除
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="cfg-actions">
                    <button className="btn sm" onClick={() => { void addConfigFile(); }}>+ 添加配置文件</button>
                  </div>
                  {activeFile !== null ? (
                    <FileEditor
                      key={activeFile}
                      path={activeFile}
                      instanceRunning={sel?.state === "running"}
                      onRequestRestart={() => { void act("instances.restart", selected); }}
                    />
                  ) : (
                    <p className="empty">选一个文件开始编辑。</p>
                  )}
                </div>
              )}

              {tab === "notes" && commandId !== null && (
                <div className="pane fill">
                  <Notes
                    commandId={commandId}
                    onNavigate={(cid) => {
                      const target = data.commands.find((c) => c.id === cid);
                      const profile = target?.profiles[0];
                      if (target !== undefined && profile !== undefined) setSelected(`${target.id}/${profile}`);
                    }}
                  />
                </div>
              )}

              {tab === "log" && (
                <>
                  <div className="log-bar">
                    <span className="hint">共 {log.length} 字符</span>
                    <span className="spacer" />
                    <button className="btn sm" onClick={() => { void clearLog(); }}>清空日志</button>
                  </div>
                  <pre className="log" ref={(el) => { if (el !== null) el.scrollTop = el.scrollHeight; }}>
                    {log === "" ? "（暂无日志）" : log}
                  </pre>
                </>
              )}
            </>
          )}
        </main>
      </div>

      {paletteOpen && (
        <SearchPalette
          commands={data.commands}
          onSelect={(iid) => { setSelected(iid); setEditing(undefined); setPaletteOpen(false); }}
          onClose={() => { setPaletteOpen(false); }}
        />
      )}

      {promptDialog}
    </div>
  );
}
