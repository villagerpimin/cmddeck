import { execFileSync } from "node:child_process";

/** 一条进程的采样结果：rss 的单位是 1024 字节（macOS/Linux 的 ps 都是这个约定） */
export interface ProcessSample {
  pid: number;
  pgid: number;
  rssKb: number;
}

/**
 * ps 的输出解析。
 *
 * 为什么不是按组查：macOS 的 `ps -g <pgid>` 只保证列出组长，
 * 「组长已退出、组里还挂着子进程」的常驻任务会读出 0；
 * 而 `pgrep -g` 又只给 pid、不给 rss。扫全表一次再按 pgid 过滤是最省事也最准的。
 */
export function parsePsSamples(stdout: string): ProcessSample[] {
  const samples: ProcessSample[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (match === null) continue;
    samples.push({ pid: Number(match[1]), pgid: Number(match[2]), rssKb: Number(match[3]) });
  }
  return samples;
}

/**
 * 扫一遍全机进程表；ps 本身失败（被限制、超时、输出不可解析）时返回 null，
 * 让调用方保留上一次读数——内存读数偶尔缺一轮不值得把界面清零。
 */
export function sampleProcesses(): ProcessSample[] | null {
  let stdout: string;
  try {
    stdout = execFileSync("ps", ["-axo", "pid=,pgid=,rss="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
      // ps 挂住会把 supervisor 的事件循环整个卡住（连停机看门狗都跑不了），必须有硬超时
      timeout: 3000,
      killSignal: "SIGKILL",
    });
  } catch {
    return null;
  }
  if (stdout.trim() === "") return null;
  const samples = parsePsSamples(stdout);
  // 一台机器上不可能一个进程都解析不出来：空结果只可能是 ps 输出格式变了。
  // 按失败处理（保留上一轮读数），否则每个组都会被判成「已消失」而把界面清零。
  return samples.length === 0 ? null : samples;
}

/**
 * 按 pgid 汇总整组 RSS（字节）。
 * 只统计调用方点名的组；结果里没有某个 pgid 就说明这个组已经不在了，
 * 调用方据此把读数清成 null，而不是继续挂着上一轮的数字。
 */
export function sumGroupMemory(samples: ProcessSample[], pgids: Iterable<number>): Map<number, number> {
  const wanted = new Set<number>();
  for (const pgid of pgids) {
    // 非法 pgid 不参与：0 / 负数 / 非整数在信号层面会被理解成「整机」或「自己这一组」
    if (Number.isInteger(pgid) && pgid > 1) wanted.add(pgid);
  }
  const sums = new Map<number, number>();
  for (const sample of samples) {
    if (!wanted.has(sample.pgid)) continue;
    sums.set(sample.pgid, (sums.get(sample.pgid) ?? 0) + sample.rssKb * 1024);
  }
  return sums;
}
