import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processIdentity } from "./identity.ts";
import type { ProcessIdentity } from "./identity.ts";

/** 已有一个活着的 supervisor 持有锁（这是正常的「已在运行」，不是错误） */
export class AlreadyRunningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlreadyRunningError";
  }
}

export interface LockInfo {
  pid: number;
  startTime: string;
  heldSince: string;
}

export interface Lock {
  dir: string;
  info: LockInfo;
  release(): Promise<void>;
}

const LOCK_DIR_NAME = "supervisor.lock";
const OWNER_FILE = "owner.json";
// 目录存在但 owner.json 迟迟没写出：超过这个年龄才认定是崩溃留下的半成品
const STALE_AFTER_MS = 10_000;
const POLL_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** 读 owner.json；缺失、损坏、字段不全一律返回 null（由调用方按「尚未写出」处理） */
function readOwner(ownerPath: string): LockInfo | null {
  let text: string;
  try {
    text = readFileSync(ownerPath, "utf8");
  } catch {
    return null;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const pid = raw.pid;
    const startTime = raw.startTime;
    if (typeof pid !== "number" || !Number.isInteger(pid)) return null;
    if (typeof startTime !== "string") return null;
    const heldSince = typeof raw.heldSince === "string" ? raw.heldSince : "";
    return { pid, startTime, heldSince };
  } catch {
    return null;
  }
}

/**
 * release：先读回 owner 确认仍是自己，再 rename 到唯一名后删除。
 * 全程不用 unlink(lockDir)：unlink 之后到 mkdir 之间是空的，别的进程此刻新建的锁会被连带删掉。
 */
async function releaseLock(lockDir: string, ownerPath: string, info: LockInfo): Promise<void> {
  // 1. 读不到 owner（缺失或损坏）就不动
  const current = readOwner(ownerPath);
  if (current === null) return;
  // 2. 不是我的锁一概不动
  if (current.pid !== info.pid || current.startTime !== info.startTime) return;
  // 3. rename 是原子的：只有一个人能把当前目录取走
  const trashPath = `${lockDir}.released.${randomUUID()}`;
  try {
    renameSync(lockDir, trashPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  // 4. 再读一次：读 owner 到 rename 之间别人可能已接管
  const after = readOwner(join(trashPath, OWNER_FILE));
  if (after === null || after.pid !== info.pid || after.startTime !== info.startTime) {
    try {
      renameSync(trashPath, lockDir); // 尽力复原
    } catch {
      // 复原失败也不删：留下的 trash 目录不影响互斥正确性
    }
    return;
  }
  // 5. 确认是自己的才删
  rmSync(trashPath, { recursive: true, force: true });
}

/**
 * 抢目录锁 <dir>/supervisor.lock/。
 * - mkdir 原子创建，成功即持锁；
 * - 目录存在但 owner.json 未写出 = 别人的写入窗口，只等不抢；
 * - 取走陈旧锁一律 rename 到唯一名，绝不 unlink 可能已被别人重建的路径；
 * - 超时抛普通 Error（不是 AlreadyRunningError）：调用方据此 exit(1) 而不是 exit(0)。
 */
export async function acquireLock(
  dir: string,
  opts: { timeoutMs?: number; identity?: (pid: number) => ProcessIdentity | null } = {},
): Promise<Lock> {
  const lockDir = join(dir, LOCK_DIR_NAME);
  const ownerPath = join(lockDir, OWNER_FILE);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const identify = opts.identity ?? processIdentity;

  // 自身身份惰性 + 记忆化：拿不到就绝不写 owner.json（缺 pid/startTime 的锁等于没有锁）
  let self: ProcessIdentity | null = null;
  const getSelf = (): ProcessIdentity => {
    if (self !== null) return self;
    let id: ProcessIdentity | null;
    try {
      id = identify(process.pid);
    } catch (err) {
      rmSync(lockDir, { recursive: true, force: true });
      throw err;
    }
    if (id === null) {
      rmSync(lockDir, { recursive: true, force: true });
      throw new Error(`无法确认自身进程身份（pid ${process.pid}），拒绝写锁`);
    }
    self = id;
    return id;
  };

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(`抢锁超时 ${timeoutMs}ms：${lockDir} 存在但无法确认持有者`);
    }

    // a. 试创建：mkdir 是原子的
    let created = false;
    try {
      mkdirSync(lockDir);
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    if (created) {
      const me = getSelf();
      const info: LockInfo = { pid: me.pid, startTime: me.startTime, heldSince: new Date().toISOString() };
      try {
        writeFileSync(ownerPath, JSON.stringify(info), "utf8");
      } catch (err) {
        // 绝不能留下一个空目录把自己的下次启动卡死
        rmSync(lockDir, { recursive: true, force: true });
        throw err;
      }
      return { dir: lockDir, info, release: () => releaseLock(lockDir, ownerPath, info) };
    }

    // b. EEXIST：读 owner 判活
    const owner = readOwner(ownerPath);
    if (owner !== null) {
      let id: ProcessIdentity | null;
      try {
        id = identify(owner.pid);
      } catch {
        // 「无法确认」绝不能被当成「已死」，否则活锁会被抢走
        await sleep(POLL_MS);
        continue;
      }
      if (id !== null && id.startTime === owner.startTime) {
        throw new AlreadyRunningError(`已有 supervisor 在运行（pid ${owner.pid}）`);
      }
      // id === null（持有者已死）或启动时间不同（PID 被复用）→ 陈旧锁，进入 c
    } else {
      // owner.json 还没写出或已损坏：按目录年龄区分「写入窗口」与「崩溃半成品」
      let ageMs: number;
      try {
        ageMs = Date.now() - statSync(lockDir).mtimeMs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // 刚被别人清掉
        throw err;
      }
      if (ageMs < STALE_AFTER_MS) {
        await sleep(POLL_MS);
        continue;
      }
    }

    // c. 取走陈旧锁：rename 是原子的，多个竞争者只有一个成功，其余拿到 ENOENT 后重试
    const stalePath = `${lockDir}.stale.${getSelf().pid}.${randomUUID()}`;
    try {
      renameSync(lockDir, stalePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    rmSync(stalePath, { recursive: true, force: true });
    continue;
  }
}
