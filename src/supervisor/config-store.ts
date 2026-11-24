import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Document } from "yaml";
import { ConfigError, parseConfig } from "../shared/schema.ts";
import type { Config } from "../shared/types.ts";
import {
  ConflictError,
  loadDoc,
  readDocFile,
  removeCommand,
  removeGroup,
  reorderCommands,
  upsertCommand,
  upsertGroup,
  writeDocFile,
} from "../shared/yaml-doc.ts";

// 冲突检测是 yaml-doc 的职责，这里只做一次转出：调用方只依赖 config-store 即可
export { ConflictError };

export interface ConfigStoreOptions {
  configPath: string;
  /** 配置被成功替换后回调：自己写的和外部改的都走这里（main.ts 据此重建实例） */
  onReload?: (config: Config) => void;
  /** 外部改动带来的语法/校验错误：保留上一份可用配置，只回报不写盘 */
  onError?: (err: Error) => void;
  /**
   * 首次 load 就失败时的兜底配置。
   * GUI 场景下配置坏掉不该让进程退出——否则界面连不上，用户也没地方修。
   */
  initialConfig?: Config;
  watch?: boolean;
  debounceMs?: number;
}

/** spec §6.1.1：外部改动防抖 300 ms */
const DEFAULT_DEBOUNCE_MS = 300;
/** mtime 差值容忍度，与 yaml-doc 的写盘检测保持一致 */
const MTIME_TOLERANCE_MS = 1;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * commands.yaml 的读写中心。
 *
 * 三条保证：
 * 1. 每次写盘都走「改 Document → 序列化 → parseConfig 校验 → 通过才落盘」，
 *    校验失败时磁盘上一个字节都没动，绝不把坏 YAML 留在磁盘上；
 * 2. 写操作串行（queue）：并发的 upsert 如果各自 stat 到同一份 mtime，两个都会成功，
 *    串行之后第二个必然撞上 mtime 冲突；
 * 3. 外部改动防抖重载，自己写自己不算外部改动（writing 标志 + mtime 比对双保险）。
 */
export class ConfigStore {
  private readonly configPath: string;
  private readonly onReload: ((config: Config) => void) | undefined;
  private readonly onError: ((err: Error) => void) | undefined;
  private readonly debounceMs: number;
  private readonly shouldWatch: boolean;

  private watcher: FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private closed = false;

  /** 写盘期间为 true：watcher 回调据此忽略「自己写自己」 */
  private writing = false;
  /** 写操作串行队列：前一个失败不阻断后一个 */
  private queue: Promise<unknown> = Promise.resolve();

  private config: Config | null = null;
  private mtimeMs = 0;

  constructor(opts: ConfigStoreOptions) {
    this.configPath = opts.configPath;
    // 兜底配置：首次 load 失败时 fail() 会回退到它，而不是把错往上抛让进程退出
    this.config = opts.initialConfig ?? null;
    this.onReload = opts.onReload;
    this.onError = opts.onError;
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.shouldWatch = opts.watch ?? true;
  }

  /** 当前生效的配置；还没 load 就取是编程错误 */
  current(): Config {
    if (this.config === null) throw new ConfigError(`配置尚未加载：${this.configPath}`);
    return this.config;
  }

  /** 当前生效配置对应的磁盘 mtime，供 UI 做冲突检测 */
  mtime(): number {
    return this.mtimeMs;
  }
  async load(): Promise<Config> {
    try {
      const snapshot = await readDocFile(this.configPath);
      this.config = this.parse(snapshot.text);
      this.mtimeMs = snapshot.mtimeMs;
    } catch (err) {
      // 读不到或解析不了：有 initialConfig 就回退到它（否则照旧往上抛）。
      // mtime 归零，watcher 一看到文件变化就会重载——用户在界面外把文件改好能自动恢复。
      this.mtimeMs = 0;
      this.fail(err);
    }
    if (this.shouldWatch && this.watcher === null) this.startWatch();
    const config = this.config;
    if (config === null) throw new Error(`配置从未成功加载：${this.configPath}`);
    return config;
  }

  /** 外部改动后重载：语法/校验错时保留上一份可用配置并回报错误 */
  async reload(): Promise<Config> {
    try {
      const snapshot = await readDocFile(this.configPath);
      const config = this.parse(snapshot.text);
      this.config = config;
      this.mtimeMs = snapshot.mtimeMs;
      this.emitReload(config);
      return config;
    } catch (err) {
      return this.fail(err);
    }
  }

  upsert(input: Record<string, unknown>, expectedMtime?: number): Promise<Config> {
    return this.mutate((doc) => upsertCommand(doc, input), expectedMtime);
  }

  remove(id: string, expectedMtime?: number): Promise<Config> {
    return this.mutate((doc) => removeCommand(doc, id), expectedMtime);
  }

  reorder(group: string | null, ids: string[], expectedMtime?: number): Promise<Config> {
    return this.mutate((doc) => reorderCommands(doc, group, ids), expectedMtime);
  }

  upsertGroup(input: Record<string, unknown>, expectedMtime?: number): Promise<Config> {
    return this.mutate((doc) => upsertGroup(doc, input), expectedMtime);
  }

  removeGroup(id: string, expectedMtime?: number): Promise<Config> {
    return this.mutate((doc) => removeGroup(doc, id), expectedMtime);
  }

  /** 关 watcher 与定时器；之后不再有任何回调 */
  close(): void {
    this.closed = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const watcher = this.watcher;
    this.watcher = null;
    watcher?.close();
  }

  /**
   * 一次写盘：读快照 → 校验 mtime → 改 Document → 序列化 → parseConfig → 原子写。
   * 全程串行，且 writing 标志覆盖整段（含 rename 之后到 mtime 更新之间）。
   */
  private async mutate(apply: (doc: Document.Parsed) => void, expectedMtime?: number): Promise<Config> {
    const task = async (): Promise<Config> => {
      this.writing = true;
      try {
        // expectedMtime 校验放在读快照之后立刻做：早失败，别等改完 Document 才报
        const snapshot = await readDocFile(this.configPath);
        if (expectedMtime !== undefined && Math.abs(snapshot.mtimeMs - expectedMtime) > MTIME_TOLERANCE_MS) {
          throw new ConflictError(
            `配置已被外部修改（期望 mtime ${expectedMtime}，磁盘上是 ${snapshot.mtimeMs}），本次不覆盖；` +
              `请重新加载后再保存`,
          );
        }
        const doc = loadDoc(snapshot.text);
        apply(doc);
        // 先校验再落盘：失败时磁盘上那份文件一个字节都没动，天然就是「原文本」
        const config = this.parse(doc.toString());
        // 传快照的 mtime：写盘前再查一次，缩小与外部改动竞争的窗口
        this.mtimeMs = await writeDocFile(this.configPath, doc, snapshot.mtimeMs);
        this.config = config;
        this.emitReload(config);
        return config;
      } finally {
        this.writing = false;
      }
    };
    const next = this.queue.then(task, task);
    // 队列自身不能因一个失败就断掉：吞掉异常，只把结果交给调用方
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** 解析 + 校验；语法错误与 schema 错误统一包成 ConfigError */
  private parse(text: string): Config {
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch (err) {
      throw new ConfigError(`YAML 解析失败（${this.configPath}）：${errorMessage(err)}`);
    }
    return parseConfig(raw, dirname(this.configPath));
  }

  /** 保留旧配置、回报错误；从未加载成功过就继续把错往上抛 */
  private fail(err: unknown): Config {
    const error = err instanceof Error ? err : new Error(String(err));
    this.report(error);
    if (this.config === null) throw error;
    return this.config;
  }

  private report(err: Error): void {
    if (this.onError !== undefined) {
      this.onError(err);
      return;
    }
    console.warn(`配置错误（${this.configPath}）：${err.message}`);
  }

  private emitReload(config: Config): void {
    this.onReload?.(config);
  }

  /**
   * 监听目录而不是文件：我们自己的原子写是 tmp + rename，rename 会换掉 inode，
   * 直接 watch 文件的话，自写一次之后监听就永久失效了。
   */
  private startWatch(): void {
    const dir = dirname(this.configPath);
    const name = basename(this.configPath);
    try {
      this.watcher = watch(dir, (_event, filename) => {
        if (this.closed) return;
        if (filename !== null && String(filename) !== name) return;
        this.onWatchEvent();
      });
      this.watcher.on("error", (err: Error) => this.report(err));
    } catch (err) {
      this.report(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onWatchEvent(): void {
    // 自己写自己：写盘期间的事件一律忽略
    if (this.writing) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.reloadIfChanged();
    }, this.debounceMs);
  }

  /** 防抖到期后比对 mtime：与最后加载/写入的一致就不是外部改动，不重载 */
  private async reloadIfChanged(): Promise<void> {
    if (this.closed || this.writing) return;
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(this.configPath)).mtimeMs;
    } catch {
      // 文件被临时移走 / 删掉：等下一次事件，不把配置清空
      return;
    }
    if (Math.abs(mtimeMs - this.mtimeMs) <= MTIME_TOLERANCE_MS) return;
    await this.reload();
  }
}
