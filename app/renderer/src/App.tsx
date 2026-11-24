import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommandInfo, InstanceStatus } from "./types.ts";

type ConnStatus = "connected" | "disconnected";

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

export default function App() {
  const [status, setStatus] = useState<ConnStatus>("disconnected");
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [instances, setInstances] = useState<Record<string, InstanceStatus>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [log, setLog] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const logBox = useRef<HTMLPreElement | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const c = await window.cmddeck.request<{ commands: CommandInfo[] }>("commands.list");
      const i = await window.cmddeck.request<{ instances: Record<string, InstanceStatus> }>("instances.list");
      setCommands(c.commands);
      setInstances(i.instances);
      setError(null);
      setSelected((prev) => prev ?? firstInstanceId(c.commands));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void window.cmddeck.status().then(setStatus);
    const offStatus = window.cmddeck.onStatus(setStatus);
    return offStatus;
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    void refresh();
  }, [status, refresh]);

  useEffect(() => {
    const off = window.cmddeck.onEvent((e) => {
      const type = e.type;
      if (type === "state" && typeof e.instanceId === "string") {
        const id = e.instanceId;
        setInstances((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), ...(e as Partial<InstanceStatus>) } as InstanceStatus }));
        return;
      }
      if (type === "log" && typeof e.instanceId === "string" && typeof e.data === "string") {
        const id = e.instanceId;
        if (id !== selected) return;
        setLog((prev) => (prev + decodeLog(e.data as string)).slice(-200_000));
        return;
      }
      if (type === "health" && typeof e.instanceId === "string") {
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

  // 选中实例后先拉一次历史日志，再靠事件增量
  useEffect(() => {
    if (selected === null || status !== "connected") return;
    setLog("");
    void window.cmddeck
      .request<{ offset: number; data: string }>("logs.tail", { instanceId: selected })
      .then((r) => { setLog(decodeLog(r.data)); })
      .catch(() => { setLog(""); });
  }, [selected, status]);

  useEffect(() => {
    const el = logBox.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [log]);

  const act = useCallback(async (method: string, id: string): Promise<void> => {
    setBusy(id);
    setError(null);
    try {
      await window.cmddeck.request(method, { instanceId: id });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  const rows = useMemo(() => {
    const out: Array<{ id: string; cmd: CommandInfo; profile: string }> = [];
    for (const cmd of commands) {
      for (const profile of cmd.profiles) out.push({ id: `${cmd.id}/${profile}`, cmd, profile });
    }
    return out;
  }, [commands]);

  const sel = selected !== null ? instances[selected] : undefined;

  return (
    <div className="app">
      <header className="titlebar">
        <span className="brand">CmdDeck</span>
        <span className={`conn ${status}`}>{status === "connected" ? "已连接" : "supervisor 未运行"}</span>
      </header>

      <div className="body">
        <aside className="sidebar">
          {rows.length === 0 && <p className="empty">没有命令。先写好 commands.yaml。</p>}
          {rows.map((row) => {
            const st = instances[row.id];
            return (
              <button
                key={row.id}
                className={`row ${selected === row.id ? "active" : ""}`}
                onClick={() => { setSelected(row.id); }}
              >
                <span className={`dot ${stateTone(st)}`} />
                <span className="row-name">{row.cmd.name}</span>
                <span className="row-profile">{row.profile}</span>
                <span className="row-state">{stateLabel(st)}</span>
              </button>
            );
          })}
        </aside>

        <main className="detail">
          {selected === null ? (
            <p className="empty">选左边的命令看状态和日志。</p>
          ) : (
            <>
              <div className="head">
                <h1>{selected}</h1>
                <div className="actions">
                  <button disabled={busy === selected} onClick={() => void act("instances.start", selected)}>启动</button>
                  <button disabled={busy === selected} onClick={() => void act("instances.restart", selected)}>重启</button>
                  <button disabled={busy === selected} onClick={() => void act("instances.stop", selected)}>停止</button>
                </div>
              </div>

              {error !== null && <p className="error">{error}</p>}

              <dl className="facts">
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

              <pre className="log" ref={logBox}>{log === "" ? "（暂无日志）" : log}</pre>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function firstInstanceId(commands: CommandInfo[]): string | null {
  const first = commands[0];
  if (first === undefined) return null;
  const profile = first.profiles[0];
  return profile === undefined ? null : `${first.id}/${profile}`;
}
