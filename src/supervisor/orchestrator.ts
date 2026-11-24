import type { CommandDef, GroupDef, InstanceId, InstanceState } from "../shared/types.ts";

/**
 * 编排（spec §10）：分组启动/停止 + dependsOn 依赖顺序。
 *
 * 只做「顺序」这一件事，不引入定时与条件触发：
 * - sequential：前一个进入 running 才启动下一个，单步超时 60 s，超时即中止整组；
 * - parallel：同一批同时启动；
 * - dependsOn：`commandId` 表示任一 profile 处于 running 即可，`instanceId` 精确依赖；
 *   停止一律按依赖逆序。
 */

/** 依赖等待与单步启动的超时（spec §10：60 秒） */
const STEP_TIMEOUT_MS = 60_000;

/**
 * 编排只需要实例的这三个方法，所以这里声明成窄接口：
 * 生产代码传 `Map<InstanceId, Instance>`，测试可以注入记录调用的假实例。
 */
export interface OrchestratableInstance {
  start(): Promise<unknown>;
  stop(force?: boolean): Promise<void>;
  state(): { state: InstanceState };
}

/** 展开后的实例依赖图 */
export interface OrchestratorDeps {
  instances: Map<InstanceId, OrchestratableInstance>;
  groups: GroupDef[];
  commands: CommandDef[];
  waitRunning: (id: InstanceId, timeoutMs: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

/** groups.start 的结果：成功启动的与失败的（失败要带原因，UI 直接展示） */
export interface StartGroupResult {
  started: InstanceId[];
  failed: Array<{ id: InstanceId; error: string }>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 命令 × profile 展开成实例 id，profile 顺序即声明顺序 */
export function expandInstances(commands: CommandDef[]): InstanceId[] {
  const out: InstanceId[] = [];
  for (const command of commands) {
    for (const profile of command.profiles) out.push(`${command.id}/${profile.id}`);
  }
  return out;
}

/** 取实例 id 对应的命令定义 */
function commandOf(commands: CommandDef[], id: InstanceId): CommandDef | undefined {
  const commandId = id.slice(0, id.indexOf("/"));
  return commands.find((c) => c.id === commandId);
}

/**
 * 把一条 dependsOn 展开成具体实例 id：
 * - `cmd/profile` 精确指向那一个实例；
 * - 裸命令名展开成该命令的全部 profile（任一 running 即算满足）。
 */
function resolveDep(commands: CommandDef[], dep: string): InstanceId[] {
  if (dep.includes("/")) return [dep as InstanceId];
  return expandInstances(commands.filter((c) => c.id === dep));
}

/**
 * 拓扑排序（按 instanceId 展开后算一次）。
 * 有环直接抛错，message 里列出完整链路——UI 拿它直接提示用户。
 */
export function topoOrder(commands: CommandDef[], ids: InstanceId[]): InstanceId[] {
  const wanted = new Set(ids);
  // 只在本次范围内的依赖参与排序：范围外由启动前的 waitRunning 兜住
  const deps = new Map<InstanceId, InstanceId[]>();
  for (const id of ids) {
    const list: InstanceId[] = [];
    for (const dep of commandOf(commands, id)?.dependsOn ?? []) {
      for (const candidate of resolveDep(commands, dep)) {
        // 依赖自己不算依赖：否则任何自称 dependsOn 自己的配置都会被判成环
        if (candidate === id || !wanted.has(candidate) || list.includes(candidate)) continue;
        list.push(candidate);
      }
    }
    deps.set(id, list);
  }

  const ordered: InstanceId[] = [];
  const done = new Set<InstanceId>();
  while (ordered.length < ids.length) {
    // 同层按声明顺序取，保证结果可复现
    const next = ids.find((id) => !done.has(id) && deps.get(id)!.every((d) => done.has(d)));
    if (next === undefined) throw new Error(`依赖成环：${cycleChain(ids, deps, done).join(" -> ")}`);
    ordered.push(next);
    done.add(next);
  }
  return ordered;
}

/** 在剩余节点里 DFS 找一条环，返回环上的完整链路（首尾同一个节点） */
function cycleChain(
  ids: InstanceId[],
  deps: Map<InstanceId, InstanceId[]>,
  done: Set<InstanceId>,
): InstanceId[] {
  const state = new Map<InstanceId, "visiting" | "done">();
  const stack: InstanceId[] = [];

  const visit = (id: InstanceId): InstanceId[] | null => {
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      if (done.has(dep)) continue;
      const seen = state.get(dep);
      if (seen === "visiting") return [...stack.slice(stack.indexOf(dep)), dep];
      if (seen === undefined) {
        const found = visit(dep);
        if (found !== null) return found;
      }
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };

  for (const id of ids) {
    if (done.has(id) || state.get(id) !== undefined) continue;
    const found = visit(id);
    if (found !== null) return found;
  }
  // 理论上不可达：报个空链路也比抛别的东西强
  return [];
}

/**
 * 启动一组命令。
 * 每个实例：先等它声明的 dependsOn 就绪 → 启动 → 等它自己进入 running，全程 60 s 超时。
 */
export async function startGroup(deps: OrchestratorDeps, groupId: string): Promise<StartGroupResult> {
  const group = deps.groups.find((g) => g.id === groupId);
  if (group === undefined) throw new Error(`未知分组 ${groupId}`);
  const members = expandInstances(deps.commands.filter((c) => c.group === groupId)).filter((id) =>
    deps.instances.has(id),
  );
  const ordered = topoOrder(deps.commands, members);

  const started: InstanceId[] = [];
  const failed: Array<{ id: InstanceId; error: string }> = [];

  const startOne = async (id: InstanceId): Promise<void> => {
    const command = commandOf(deps.commands, id);
    for (const dep of command?.dependsOn ?? []) await waitDep(deps, dep);
    const inst = deps.instances.get(id);
    if (inst === undefined) throw new Error(`未知实例 ${id}`);
    await inst.start();
    // spawn 返回不等于可用：必须等到 running（看门狗超时就是「卡住的那一条」）
    await deps.waitRunning(id, STEP_TIMEOUT_MS);
  };

  if (group.order === "parallel") {
    // allSettled：一个失败不能拖死同批其它实例，失败原因逐条收集
    const results = await Promise.allSettled(
      ordered.map(async (id) => {
        await startOne(id);
        return id;
      }),
    );
    results.forEach((result, i) => {
      if (result.status === "fulfilled") started.push(result.value);
      else failed.push({ id: ordered[i], error: errorMessage(result.reason) });
    });
  } else {
    for (const id of ordered) {
      try {
        await startOne(id);
        started.push(id);
      } catch (err) {
        // sequential：一步卡住就中止整组，报出卡住的那一条
        failed.push({ id, error: errorMessage(err) });
        break;
      }
    }
  }
  return { started, failed };
}

/** 等一条 dependsOn 就绪；超时/失败统一改写成「依赖 X 未就绪」 */
async function waitDep(deps: OrchestratorDeps, dep: string): Promise<void> {
  const candidates = resolveDep(deps.commands, dep);
  if (candidates.length === 0) throw new Error(`依赖 ${dep} 未就绪（配置里没有这个命令）`);
  try {
    if (candidates.length === 1) {
      await deps.waitRunning(candidates[0], STEP_TIMEOUT_MS);
    } else {
      // 任一 profile running 即可：Promise.any 的失败分支只在全部落空时触发
      await Promise.any(candidates.map((id) => deps.waitRunning(id, STEP_TIMEOUT_MS)));
    }
  } catch (err) {
    throw new Error(`依赖 ${dep} 未就绪（${errorMessage(err)}）`);
  }
}

/** 停止一组命令：按依赖逆序，单个失败不阻断其余，最后统一报错 */
export async function stopGroup(deps: OrchestratorDeps, groupId: string): Promise<void> {
  const group = deps.groups.find((g) => g.id === groupId);
  if (group === undefined) throw new Error(`未知分组 ${groupId}`);
  const members = expandInstances(deps.commands.filter((c) => c.group === groupId)).filter((id) =>
    deps.instances.has(id),
  );
  const ordered = topoOrder(deps.commands, members);

  const errors: string[] = [];
  for (const id of [...ordered].reverse()) {
    const inst = deps.instances.get(id);
    if (inst === undefined) continue;
    try {
      await inst.stop();
    } catch (err) {
      errors.push(`${id}: ${errorMessage(err)}`);
    }
  }
  if (errors.length > 0) throw new Error(`停止分组 ${groupId} 时出错：${errors.join("; ")}`);
}
