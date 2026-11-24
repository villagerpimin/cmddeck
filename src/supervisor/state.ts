import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { InstanceId, InstanceStateRecord } from "../shared/types.ts";

export interface StateFile {
  version: 1;
  instances: Record<InstanceId, InstanceStateRecord>;
}

/** 空状态文件结构 */
function emptyState(): StateFile {
  return { version: 1, instances: {} };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 状态文件读写。
 *
 * 两条不变量：
 * 1. `set()` 自己落盘（`${file}.tmp` → `rename`），不挂在节流上——kill -9 时丢最后几次变更等于撒谎；
 * 2. 串行写队列的尾部**永不 reject**：一次写盘失败若毒化队列，之后每次 set 都 reject，
 *    而调用点只 console.warn，state.json 会永久冻结在失败那一刻的内容，静默撒谎且没有出口。
 */
export class StateStore {
  private readonly filePath: string;
  private file: StateFile = emptyState();
  private loaded = false;
  // 串行写队列：所有写按调用顺序排队，flush 等它排空
  private tail: Promise<void> = Promise.resolve();
  private degradedFlag = false;
  private lastError: unknown = null;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** 读状态文件；不存在返回空结构，损坏则备份为 .corrupt 后返回空结构 */
  async load(): Promise<StateFile> {
    if (this.loaded) return this.file;
    this.loaded = true;
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf8");
    } catch (err) {
      // ENOENT 是正常情况（首次启动），不备份；其他读错误也退化成空结构
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`[state] 读取状态文件失败，按空状态处理（${this.filePath}）：${errorMessage(err)}`);
      }
      this.file = emptyState();
      return this.file;
    }
    try {
      const raw = JSON.parse(text) as Partial<StateFile>;
      this.file = { version: 1, instances: raw.instances ?? {} };
    } catch (err) {
      // 损坏的 JSON：先备份再返回空，绝不静默覆盖用户的最后一份现场
      try {
        renameSync(this.filePath, `${this.filePath}.corrupt`);
      } catch (renameErr) {
        console.warn(`[state] 备份损坏状态文件失败（${this.filePath}）：${errorMessage(renameErr)}`);
      }
      console.warn(`[state] 状态文件损坏，已备份为 .corrupt（${this.filePath}）：${errorMessage(err)}`);
      this.file = emptyState();
    }
    return this.file;
  }

  /** 写入一条记录并立即原子落盘 */
  async set(id: InstanceId, rec: InstanceStateRecord): Promise<void> {
    await this.load();
    this.file.instances[id] = rec;
    return this.enqueue();
  }

  /** 删除一条记录并立即原子落盘 */
  async delete(id: InstanceId): Promise<void> {
    await this.load();
    delete this.file.instances[id];
    return this.enqueue();
  }

  /** 等队列排空（停机前必须 await，否则最后几次变更会随进程一起消失） */
  async flush(): Promise<void> {
    return this.tail;
  }

  /** 是否处于降级状态（最近一次落盘失败且尚未恢复） */
  degraded(): boolean {
    return this.degradedFlag;
  }

  /** 最近一次落盘失败的错误 */
  lastFailure(): unknown {
    return this.lastError;
  }

  /**
   * 把一次落盘排进串行队列。
   * catch 挂在链尾：失败只置降级标记，队尾仍然 resolve，后续 set 照常尝试落盘。
   */
  private enqueue(): Promise<void> {
    this.tail = this.tail.then(() => this.writeNow()).catch((err: unknown) => {
      this.degradedFlag = true;
      this.lastError = err;
      console.warn(`[state] 状态落盘失败（降级，不中断进程管理）（${this.filePath}）：${errorMessage(err)}`);
    });
    return this.tail;
  }

  /** 原子写：tmp 文件 + rename；成功即恢复非降级 */
  private writeNow(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.file, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
    this.degradedFlag = false;
    this.lastError = null;
  }
}
