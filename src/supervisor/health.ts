import { connect } from "node:net";
import { MissingVarError } from "../shared/template.ts";
import type { HealthDef } from "../shared/types.ts";

export type HealthResult = { healthy: true } | { healthy: false; detail: string };

const VAR_RE = /\{([A-Za-z0-9_]+)\}/g;

/** 把一条失败结果拼成 detail */
function fail(detail: string): HealthResult {
  return { healthy: false, detail };
}

/**
 * 解析 target 里的 {var} 占位符（spec §8.4）。
 * 注意：**不能**用 template.resolveTemplate——那里为了拼 shell 命令会给每个值套单引号，
 * 套在 URL/端口上会把 "127.0.0.1:'8080'" 变成探不通的目标。缺变量报 MissingVarError，与命令模板一致。
 */
export function resolveHealthTarget(target: string, vars: Record<string, string>): string {
  const LEFT = "\u0000L";
  const RIGHT = "\u0000R";
  const out = target.replaceAll("{{", LEFT).replaceAll("}}", RIGHT);
  const filled = out.replace(VAR_RE, (_m, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new MissingVarError(`缺少变量 {${name}}`);
    return value;
  });
  return filled.replaceAll(LEFT, "{").replaceAll(RIGHT, "}");
}

/**
 * 探活（spec §8.4）：
 * - none：只看进程存活（由调用方的 1.5 s 判活窗口负责），这里恒为健康；
 * - process：kill(pid, 0) 成功；
 * - tcp：在 timeoutMs 内连上 host:port；
 * - http：GET target，状态码 < 500 视为健康（3xx/4xx 都算）。
 * 任何异常都折成「不健康 + detail」，绝不抛出：健康检查失败不能打断 supervisor。
 */
export async function checkHealth(def: HealthDef, pid?: number): Promise<HealthResult> {
  switch (def.type) {
    case "none":
      return { healthy: true };
    case "process":
      return checkProcess(pid);
    case "tcp":
      return checkTcp(def);
    case "http":
      return checkHttp(def);
  }
}

/** process 类型：kill(pid, 0) 能发出去就算活着；EPERM 说明存在但没权限，也不算死 */
async function checkProcess(pid?: number): Promise<HealthResult> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) {
    return fail("没有可探活的 pid（进程可能已退出）");
  }
  try {
    process.kill(pid, 0);
    return { healthy: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return { healthy: true };
    return fail(`进程 ${pid} 不存在（${code ?? "未知错误"}）`);
  }
}

/** 把 host:port 拆成两半；拆不出来返回 null */
function parseHostPort(target: string): { host: string; port: number } | null {
  const cut = target.lastIndexOf(":");
  if (cut <= 0) return null;
  const host = target.slice(0, cut);
  const port = Number(target.slice(cut + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

async function checkTcp(def: HealthDef): Promise<HealthResult> {
  if (def.target === null) return fail("tcp 健康检查缺少 target（host:port）");
  const hp = parseHostPort(def.target);
  if (hp === null) return fail(`tcp target 解析失败：${def.target}`);

  return new Promise<HealthResult>((resolve) => {
    const sock = connect({ host: hp.host, port: hp.port });
    let settled = false;
    const settle = (r: HealthResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => {
      settle(fail(`tcp ${hp.host}:${hp.port} 在 ${def.timeoutMs}ms 内未连通`));
    }, def.timeoutMs);
    timer.unref();
    sock.once("connect", () => settle({ healthy: true }));
    sock.once("error", (err: Error) => {
      settle(fail(`tcp ${hp.host}:${hp.port} 连接失败：${err.message}`));
    });
  });
}

async function checkHttp(def: HealthDef): Promise<HealthResult> {
  if (def.target === null) return fail("http 健康检查缺少 target（URL）");
  const url = def.target;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), def.timeoutMs);
  timer.unref();
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: ctrl.signal });
    if (res.status >= 500) return fail(`http ${url} 返回 ${res.status}`);
    return { healthy: true };
  } catch (err) {
    // AbortError 与网络错误都归为不健康，detail 里带上原因
    return fail(`http ${url} 请求失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
