# CmdDeck 设计文档

> 一个常驻 macOS 桌面的命令调度台：管常驻进程、跑一次性任务、在 GUI 里改关联配置。
> 状态：待人工确认（草稿）

---

## 1. 意图与来由

当前这台机器上的"命令库"实际是 `~/.zshrc` 里 54 行 alias 加上散落在各个项目里的启动脚本。它们已经在跑，但没有地方记录、没有地方观察：

- `frpc -c frpc.toml`（pid 77197，手工在某个终端里跑的）
- `python server.py`（mac-tts，pid 31280）
- `brew services` 管的 php-fpm、redis、mysql（launchd 托管）
- Comfy Desktop 自己管的 3 GB python 进程
- `toggle-awake.sh`、备份、构建、抓取脚本这类跑完就结束的

由此产生四个具体痛点：

1. **记不住启动参数**，每次要翻代码或翻历史记录才知道怎么启动；也没有地方写"这条命令是干什么的"。
2. **开一堆终端窗口分不清谁是谁**，窗口标题全是 `zsh`。
3. **常驻进程是否存活要人工检查**，静默死掉很久才发现。
4. **改配置要回到终端用 vim**，不熟练，容易改坏。

目标不是再做一个终端模拟器，而是把"命令"变成可管理的一等对象：有说明、有参数、有关联配置、有生命周期状态。

### 反目标（做到也不算成功）

- 变成一个通用终端替代品，日常 shell 工作都搬进来。
- 变成一个 CI / 部署平台，承担跨机器编排。
- 靠猜来自动发现和管理所有进程，导致和 `brew services` 互相 kill。

---

## 2. 目标 / 非目标

### 目标

- 命令的**增删改全部在 GUI 完成**，不需要手写 YAML；同时 YAML 保持人类可读、可进 git。
- 每条命令可挂**多个 profile**，每个 profile 是一组可独立启停的配置（一个命令模板 + N 份配置文件）。
- 常驻类命令有**真实生命周期管理**：启动、停止、重启、退出码、重启策略、健康状态。
- 关联配置文件**在应用内编辑**，带语法高亮和外部修改检测。
- 每条命令有 **Markdown 备注**（profile 可覆盖），可写启动步骤、端口、踩坑记录。
- 关闭窗口后进程继续运行；重开应用能恢复全部状态。

### 非目标

- cron 式定时任务（v1 不做，数据结构预留）。
- 远程 / 多机管理、团队共享。
- Windows / Linux 首发支持（架构不排斥，v1 只做 macOS arm64）。
- 交互式 TUI 应用（htop、vim）的完整终端体验；日志面板只做"看 + 受限输入"。

---

## 3. 约束

| 项 | 事实 |
|---|---|
| 机器 | macOS 27.2.1，arm64（M5 Pro），48 GB，磁盘余 460 GB |
| 已装工具链 | Node 24.16、npm 11、Bun 1.3、Docker 29、Xcode CLT；**无 Rust** |
| 已占端口 | 80（nginx/valet）、3306（mysql）、6379（redis） |
| 环境变量来源 | `~/.zshrc`：nvm、`~/.local/bin`、`/opt/homebrew/bin`、proxy、`JAVA_HOME`、`CPPFLAGS` |
| 已有多套托管方式 | launchd（brew services）、手工前台进程、App 自带（Comfy Desktop） |
| 分发预期 | 自用为主；后期可能分发给他人（macOS 签名/公证） |

**最关键的一条约束**：GUI 进程拿不到登录 shell 的环境。所有命令必须通过 `/bin/zsh -lc` 执行，否则 nvm 装的 node、`~/.local/bin` 里的工具都会 `command not found`。

---

## 4. 方案选择

### 4.1 壳：Electron vs Tauri 2 vs 无壳 Web UI

考虑过三条：

| | Electron 45 | Tauri 2.12 | Bun + 本地 Web UI |
|---|---|---|---|
| 渲染 | 自带 Chromium | 系统 WKWebView | 浏览器 |
| 体积 | 90–120 MB | 5–12 MB | ~0 |
| 空载内存 | 120–200 MB | 40–90 MB | ~0 |
| 日志面板（xterm.js） | 最佳环境 | 长日志易掉帧 | 同 Chromium |
| 改核心代码反馈 | 秒级热更新 | 编译 5–30 s | 秒级 |
| 桌面感 | 完整 | 完整且更原生 | 最弱 |

**选择 Electron**，理由：

1. 48 GB 内存、460 GB 磁盘的机器上，100 MB 和 0.5 秒启动不构成决策依据；当前 ComfyUI 单进程就占 3 GB。
2. 四个痛点里有三个是前端体验问题（配置编辑、日志可读、备注渲染），Chromium DevTools 和成熟组件生态直接决定迭代速度。
3. 核心逻辑与壳解耦，将来换 Tauri 不影响业务代码。
4. 无 Rust 工具链，Tauri 的编译反馈会拖慢"不断加命令和功能"的主线。

**可逆设计**（代价很小，必须做）：supervisor 是独立进程，只通过 `Unix socket + JSON-RPC` 对外；前端只有一个 `bridge.ts` 知道对端是谁。换壳 = 重写 supervisor + 换 UI 适配层。

### 4.2 进程模型：UI 内 vs 独立 supervisor

**选择独立 supervisor 进程**，由 `launchd` 保活。UI 关闭、崩溃、升级都不影响命令运行；UI 打开时连接 socket 取全量状态。

supervisor 是一个**纯 Node 进程**，由系统 Node（v24）执行 `supervisor/main.js`，不使用 `ELECTRON_RUN_AS_NODE`。

理由：node-pty 是 native 模块，按 Node ABI 编译后，单元测试（`node:test`）和 `cmddeckctl` CLI 都能直接加载；如果挂在 Electron ABI 上，测试和 CLI 都得借 Electron 二进制启动，M1 的开发循环会很难受。Electron 只是另一个 socket 客户端。代价是分发时需要目标机器装 Node——自用阶段不构成问题，分发前作为 M6 的一项补齐（Node SEA 或 bun compile 出单文件）。

#### 启动者归属（消除双实例竞态）

- **launchd 是唯一的生产启动者**：`RunAtLoad=true`，登录即起。GUI 启动时**只做客户端**；socket 连不上时提示"supervisor 未运行，[启动] / [看日志]"，不静默 spawn。
- **单实例靠 socket bind 互斥**：启动前先 `connect` 探测，能连上就说明已有实例，直接退出。不要用 pid 文件做锁——崩溃残留的 pid 文件会造成假死。
- **开发模式**：`npm run dev:supervisor` 直接跑 `node supervisor/main.js`，`CMDECK_HOME=./.dev-data`，socket 独立，不干扰生产实例；`npm run dev` 的 Electron 指向这个 socket。
- **升级重写 plist 会杀掉 supervisor 及其下所有子进程**（`bootout` → `bootstrap`）。这不是静默操作：应用内先弹确认、列出将被重启的实例，用户确认后才执行。

### 4.3 排除的方案

- **pm2 / supervisor / foreman**：能管进程，但没有配置编辑、没有备注、没有 GUI 命令 CRUD，且 pm2 自带一套生态和端口。
- **Raycast / Alfred script commands**：一行命令一个条目，无 profile、无进程状态、无日志。
- **复用 PI-Desktop 插件**：插件运行在宿主进程里，宿主关闭即停，无法满足"关窗后继续常驻"；且插件市场会覆盖本地改动。

---

## 5. 架构总览

```
┌─────────────────────────────┐
│ Electron main               │
│  · 窗口 / 托盘 / 全局快捷键    │
│  · 连接 / 重连 supervisor      │
│  · socket 客户端 + 事件转发    │
└──────────────┬──────────────┘
               │ Unix socket (JSON-RPC 2.0, NDJSON)
┌──────────────┴──────────────┐        ┌──────────────────┐
│ supervisor (launchd 保活)    │        │ commands.yaml    │
│  · 命令定义加载 / 校验        │◄──────►│ state.json       │
│  · 进程池 + PTY              │        │ notes/*.md       │
│  · 健康检查 / 重启退避        │        │ logs/*.log       │
│  · 日志轮转                  │        └──────────────────┘
└──────────────┬──────────────┘
               │ spawn（进程组）
        ┌──────┴───────┬──────────────┐
     frpc          server.py      docker compose
```

数据流：

- 启动命令：UI → `instances.start` → supervisor 解析模板 → spawn → 状态事件回推 UI。
- 日志：PTY 输出 → 内存环形缓冲（2000 行）+ 落盘 → 事件推送给订阅者。
- 配置编辑：UI → `files.read` → CodeMirror → `files.write`（原子写）→ supervisor 收到 fs 变更后提醒"该命令需要重启才生效"。

---

## 6. 数据模型

### 6.1 定义文件 `commands.yaml`

位置：`~/Library/Application Support/CmdDeck/commands.yaml`。可用环境变量 `CMDECK_HOME` 覆盖整个目录（便于放 git 仓库同步）。

```yaml
version: 1

defaults:
  shell: ["/bin/zsh", "-lc"]      # 数组形式，避免引号转义问题
  env: {}

groups:
  - id: tunnel
    name: 内网穿透
    order: sequential              # sequential | parallel

commands:
  - id: frpc
    name: frpc
    description: 内网穿透客户端
    kind: daemon                   # daemon | task
    cmd: "./frpc -c {config}"      # 支持 {var} 占位符
    cwd: "~/Works/Frp"
    shell: null                    # 覆盖 defaults
    env:
      FRP_LOG_LEVEL: info
    group: tunnel
    dependsOn: []
    restart:
      policy: on-failure           # never | on-failure | always
      maxRestarts: 0               # 0 = 不限
      backoff:
        initialMs: 1000
        maxMs: 60000
      resetAfterMs: 60000          # 稳定运行多久后重置退避
    health:
      type: tcp                    # process | tcp | http | none
      target: "127.0.0.1:7000"
      intervalMs: 5000
      timeoutMs: 2000
      failures: 3
    io: pty                         # pty（默认）| pipe，见 8.1.1
    maxStartWaitMs: 30000           # starting 状态最长等待
    notesFile: "notes/frpc.md"      # 以 CMDECK_HOME 为基准
    profiles:
      - id: comfy-gallery
        name: 图库穿透
        vars:
          config: "./frpc.toml"
        files:                      # 关联的可编辑配置文件
          - "./frpc.toml"
      - id: nas-home
        name: 家里 NAS
        vars:
          config: "./frpc.nas.toml"
        files:
          - "./frpc.nas.toml"
```

字段说明见第 7、8 节。

### 6.1.1 写入策略

- **GUI 保存必须保住注释**：用 `yaml` 的 Document API 做原位改写（改节点、不动其他节点），不做 parse → 全量 dump。代价是增删改各要写一小段文档操作，收益是这份文件始终可手改、可 review、可进 git。
- **未知字段原样保留**：旧版 GUI 不认识的字段不得丢弃（新版本加字段、旧版打开再保存会静默毁掉配置）。schema 校验用宽松模式：未知键保留并告警，不阻断保存。
- **版本迁移**：`version` 只接受 `1`；遇到更大版本拒绝启动并在 UI 明示"配置由更新版本创建"，不猜、不降级写回。
- **外部改动**：`fs.watch` 监听 `commands.yaml`（防抖 300 ms），重载后 reconcile。语法错误时保留上一份可用配置、UI 顶部常驻告警，**不覆盖磁盘文件**。

### 6.2 运行时状态 `state.json`

唯一写者是 supervisor。原子写（临时文件 + rename）。启动时用于 reconcile。

```json
{
  "version": 1,
  "instances": {
    "frpc/comfy-gallery": {
      "pid": 77197,
      "pgid": 77197,
      "desiredState": "running",
      "state": "running",
      "startedAt": "2026-11-24T05:57:12.000Z",
      "restarts": 0,
      "lastExit": null
    }
  }
}
```

`desiredState` 只有 `running` / `stopped`。区别在于：`state` 描述当下，`desiredState` 描述意图。supervisor 重启后按 `desiredState=running` 恢复，`stopped` 的不动。

### 6.3 实例标识

`instanceId = "<commandId>/<profileId>"`。一个 command 必须有至少一个 profile；没有显式创建时自动生成 `default`。

**同一个 profile 同时最多一个运行实例**。想同时跑两份同配置，就再建一个 profile（可复用同一份 config 文件）——这也是"一对多"的另一种用法。

### 6.4 目录布局

```
~/Library/Application Support/CmdDeck/
├── commands.yaml
├── state.json
├── notes/frpc.md
├── supervisor.sock        # 权限 0600
└── supervisor.pid

~/Library/Logs/CmdDeck/
└── frpc/
    ├── comfy-gallery.log
    ├── comfy-gallery.log.1
    └── ...
```

---

## 7. 命令模板与 profile：一对多的正确抽象

用户原始需求是"某些命令关联配置文件，且可能一对多"。直接理解成"命令上挂一个配置文件列表"会漏掉两种情况：同一命令用不同参数同时跑；同一命令在不同环境用不同配置。

采用的抽象是：**命令是一条带占位符的模板，profile 是占位符的一组取值 + 关联文件**。

```
命令：  ./frpc -c {config}
profile A: { config: "./frpc.toml" }      → ./frpc -c ./frpc.toml
profile B: { config: "./frpc.nas.toml" }  → ./frpc -c ./frpc.nas.toml
```

好处：

- 一个命令模板，N 份配置，新增配置只加 profile，不改命令。
- profile 可独立启停，天然支持"同时跑两份"。
- UI 里的"配置切换器"就是这个 profile 列表。

### 占位符规则

| 写法 | 含义 |
|---|---|
| `{name}` | 取当前 profile 的 `vars.name`；缺失则**校验失败**（不静默替换成空串） |
| `{env:NAME}` | 取进程环境变量；缺失替换为空串 |
| `{{` / `}}` | 字面量花括号 |

替换只做**纯文本替换 + 单层引号包裹**：`{path}` 的值在拼接前用 `shQuote()` 处理（单引号包裹并转义内部单引号），避免路径里有空格或 `$` 时命令被拆坏。

不做的是：**不解析 shell 语法**。`{config}` 之外的一切按用户原样交给 `zsh -lc`。这样 `&&`、管道、重定向、`$(...)` 都自然可用，代价是无法做静态分析——校验只做到"能替换、能定位可执行文件"这一层。

### 路径基准

路径写错会同时破坏「配置编辑」和「写权限白名单」两件事，所以全部写死：

| 字段 | 基准 | 是否替换 `{var}` |
|---|---|---|
| `cwd` | 绝对路径，或以 `commands.yaml` 所在目录为基准的相对路径 | 否 |
| `files[]` | 以该命令的 `cwd` 为基准；绝对路径原样使用 | 是 |
| `notesFile` | 以 `CMDECK_HOME` 为基准 | 是 |
| `health.target` | 无（`host:port` 或 URL） | 是 |

`CMDECK_HOME` 覆盖数据目录（`commands.yaml`、`state.json`、`notes/`、`supervisor.sock`、`supervisor.pid`）；**但 `~/Library/Logs/CmdDeck/` 与 launchd plist 路径不跟着走**——日志是系统约定位置，plist 必须能被 launchd 稳定找到。

`files[]` 同时充当写操作的允许清单。两个 profile 共享同一份 config 时，UI 把「已修改，需重启」提示映射到**所有引用该文件的运行实例**，而不是只有当前 profile。这条映射关系在加载时算一次存进内存，别在渲染时现算。

---

## 8. 进程模型

### 8.1 执行

```
spawn(shell[0], ["-lc", resolvedCmd], {
  cwd, env: {...process.env, ...defaults.env, ...command.env, ...profile.env},
  detached: true,        // 新进程组，便于整组信号
  stdio: pty ? "pty" : "pipe"
})
```

- 默认走 `node-pty` 分配 PTY：docker、pip、npm 这类工具在非 TTY 下会关掉颜色和进度条，PTY 让输出和终端里一致。
- `io: pipe` 可选：个别命令在 PTY 下会因行缓冲表现为"没有输出"，或需要完全独立于 supervisor 存活（见 8.1.1），此时用 pipe 模式。
- PTY 下 stdout/stderr 合并（终端本来如此）。落盘时剥离 ANSI 转义；推给 UI 的流保留原始字节，由 xterm 渲染颜色。
- `detached: true` 让子进程成为进程组组长。停止时 `kill(-pgid, SIGTERM)`，等 5 秒，再 `kill(-pgid, SIGKILL)`。**按进程组杀是避免孤儿的唯一可靠办法**，尤其对 `npm run dev` 这类会再 fork 的命令。

### 8.1.1 IO 模式与 supervisor 崩溃的语义

`io` 字段二选一：

| 值 | 实现 | 得到 | 失去 |
|---|---|---|---|
| `pty`（默认） | node-pty | 颜色、进度条、可发送输入 | 子进程的 master fd 握在 supervisor 手里 |
| `pipe` | `spawn` + **stdout/stderr 直接重定向到该实例的日志文件**（fd，不经 supervisor 管道） | 进程完全独立、supervisor 崩溃后仍能继续写日志、可被安全接管 | 无 TTY；实时推送靠 tail 文件（约 100 ms 延迟）；不能交互 |

**supervisor 崩溃时**，两种模式的语义不同，必须写死：

- `pty` 实例：master 关闭 → 子进程收到 SIGHUP 退出 → `KeepAlive` 拉起 supervisor 后按 `desiredState` 重启，**重启前必须确认旧进程组已消失**（忽略 SIGHUP 或用 `nohup`/`setsid` 的进程要被回收，否则同一 profile 会变成两个并发实例），日志记一条"supervisor 异常退出，N 个实例被重启"。
- `pipe` 实例：子进程继续跑，日志仍在写文件（fd 直连，不依赖 supervisor）。supervisor 重启后按 **pid + 命令行 + 进程启动时长 + 仍持有该日志 fd** 四项校验重新接管；任一不符视为已死，**先确认旧进程组已消失**再走重启策略。**绝不用 `kill -0 pgid` 单独判定**——PID/PGID 会被系统复用，误判会把信号发给无关进程组。

`KeepAlive` 必须配 `ThrottleInterval: 10`。supervisor 自身 10 分钟内启动失败 3 次，写 `supervisor.failed` 标记并停止自动拉起；UI 读到该标记时显式提示，避免崩溃循环把整机拖住。

### 8.2 状态机

```
stopped ──start──> starting ──running──> running
                       │                  │
                       │ 超时/进程退出      ├─stop─> stopping ──> stopped
                       ▼                  │
                    crashed <─────────── 退出 ─┘
                       │
                       └─ policy 允许 ─> backoff ──> starting
```

- `starting`：进程已 spawn，还没被判活。判活条件 = 进程存活 1.5 秒，或健康检查首次通过（`health.type != none` 时以健康检查为准，最多等 `maxStartWaitMs` 默认 30 秒）。
- `crashed`：非用户发起、非 0 退出码。
- `unhealthy`：健康检查连续失败达阈值。只标注，**不自动重启**（v1）。理由：端口探活抖动导致重启风暴的代价远大于晚发现几分钟。

### 8.3 重启策略

| policy | 行为 |
|---|---|
| `never` | 退出后保持 `stopped/crashed` |
| `on-failure` | 仅非 0 退出码重启 |
| `always` | 任何退出（含 0）都重启，除非是用户发起停止 |

退避：`initialMs * 2^n`，封顶 `maxMs`，稳定运行超过 `resetAfterMs` 后清零。`maxRestarts > 0` 时达到上限置 `failed`，不再重试，UI 显式提示。

**用户发起的停止永不被重启策略推翻**：`stopping` 状态下收到的退出一律记为 `stopped`。

### 8.4 健康检查

| type | 判据 |
|---|---|
| `none` | 只看进程存活 |
| `process` | `kill(pid, 0)` 成功 |
| `tcp` | 对 `host:port` 发起连接并在 `timeoutMs` 内成功 |
| `http` | `GET target`，状态码 < 500 视为健康（3xx 也算，便于跟随后端重定向） |

`target` 支持 `{var}` 占位符（例如某 profile 换了端口），解析失败直接标 `unhealthy` 并记日志。

### 8.5 与外部托管的共存

这是本工具最容易造成事故的地方。三条硬规则：

1. **v1 不接管任何外部进程**。不做 `launchctl` 自动发现（标签解析不稳定，误判后果是互相 kill），改为两条受控的辅助路径：
   - 启动前检查目标端口是否被非本工具进程占用（`lsof -nP -iTCP:port -sTCP:LISTEN`），命中则在 UI 弹"端口 80 被 nginx（pid 856）占用"，只给两个选项：取消，或**停止该进程并启动这条命令**（执行 `kill -TERM <pid>`，仅此一次，不记住、不自动重试）。
   - 第一次纳管手工启动的同一条命令时（例如当前已在跑的 `frpc` pid 77197），UI 显示"检测到疑似同一进程，命令行与模板匹配"，提供一键停止并纳管。匹配依据是命令行前缀 + cwd + 启动用户，三项都要对；对不上就只报端口冲突，不猜。
2. **不做全局进程清理**。只操作自己 spawn 出来的 pgid，绝不用 `pkill -f` 这类匹配。
3. **不写入别人的配置**。编辑范围限定在命令 profile 声明的 `files` 之内；越界路径允许读，写操作要求显式确认。

---

## 9. 日志

- 路径：`~/Library/Logs/CmdDeck/<commandId>/<profileId>.log`
- 轮转：单文件 10 MB，保留 5 份（`.1` … `.5`）。每次 start 追加一段分隔头（时间、pid、解析后的命令、profile）。
- 双流：
  - **磁盘**：剥离 ANSI 的纯文本，供事后查阅和 `grep`。
  - **实时**：原始字节（base64）经 socket 推给订阅者，xterm 渲染颜色。
- 内存：每个实例保留最近 2000 行的环形缓冲，UI 首次连接时先发快照再发增量，避免打开就卡在 10 MB 历史。
- 输入：日志面板默认只读。点"接管输入"后 `onData` 经 `instances.input` 转发到 PTY（应对 `Continue? [y/N]` 这类交互）。输入不写日志（只记一条"收到用户输入 N 字节"）。

---

## 10. 编排

v1 的"编排"限定为**分组 + 依赖顺序**，不做条件触发和定时：

- `groups[].order: sequential | parallel`：sequential 时按组内顺序启动，前一个进入 `running` 才启动下一个，单步超时 60 秒；超时即中止整组并报出卡住的那一条。一个命令有多个 profile 时，`groups.start` 启动它的**全部 profile**，按 profile 声明顺序。
- `commands[].dependsOn: [commandId 或 instanceId]`：写 `commandId` 表示"该命令任一 profile 处于 running/healthy 即可"，写 `instanceId`（`cmd/profile`）表示精确依赖那个实例。等待超时 60 秒则本次启动失败，提示"依赖 X 未就绪"。停止时按依赖逆序。
- 批量操作：`groups.start` / `groups.stop` 只做上述逻辑的封装，不引入额外语义。
- 拓扑排序在加载时按 **instanceId** 展开后算一次；发现环直接拒绝保存，并提示完整链路。

场景校验：`docker` → `nginx` → `frpc` 这类链路能正确串起来；`frpc` 的 profile A、B 互不依赖，可并行。

---

## 11. IPC 协议

- 传输：Unix domain socket `~/Library/Application Support/CmdDeck/supervisor.sock`，文件权限 `0600`，不监听任何 TCP 端口。
- 编码：NDJSON（一行一个 JSON-RPC 2.0 消息）。
- 鉴权：仅靠文件权限（单用户本机）。不做 token，因为任何能读该 socket 的进程已经有该用户的权限。
- 连接与订阅：客户端连上后发 `subscribe {sinceSeq?}`，服务端返回 `{snapshot, seq}`，之后持续推带 `seq` 的事件。`seq` 是服务端单调递增整数，进程内不复位。客户端发现 `seq` 跳号（例如 1026 直接跳到 1031）就丢弃本地状态、重新 `subscribe` 拉快照——不重放事件，简单且不会漏。
- 日志事件额外带 `offset`（日志文件字节偏移）与 `stream`（`stdout`/`stderr`，仅 `pipe` 模式）。`seq` 只保证投递顺序，`offset` 用于 UI 去重和历史定位，两者不要混用。

### 方法表

| 方法 | 参数 | 说明 |
|---|---|---|
| `subscribe` | `sinceSeq?` | 返回 `{snapshot, seq}`，之后持续推带 `seq` 的事件 |
| `commands.list` | — | 返回 commands + groups + 运行时状态 |
| `commands.upsert` | `command, expectedMtime?` | 新增/更新（含 profile）；`expectedMtime` 与磁盘不符时返回冲突，不覆盖 |
| `commands.delete` | `commandId` | 运行中则拒绝，除非 `force` |
| `commands.reorder` | `group, [commandId]` | 拖拽排序 |
| `groups.upsert` / `groups.delete` | — | 分组管理 |
| `instances.start` | `instanceId` | 异步返回（状态经事件推送） |
| `instances.stop` | `instanceId, force?` | 同上 |
| `instances.restart` | `instanceId` | — |
| `instances.input` | `instanceId, dataBase64` | PTY 输入 |
| `instances.resize` | `instanceId, cols, rows` | — |
| `logs.tail` | `instanceId, offsetBytes?` | 历史读取（分页） |
| `files.read` / `files.write` | `path, expectedMtime?` | 关联配置读写；写为原子写，mtime 不匹配返回冲突 |
| `files.stat` | `path` | 修改时间/大小，用于外部变更检测 |
| `validate` | `command` | 只校验不保存，供表单实时提示 |

### 事件

```json
{"jsonrpc":"2.0","method":"events","params":{"seq":1024,
  "type":"state","instanceId":"frpc/comfy-gallery","state":"running","pid":77197}}
{"jsonrpc":"2.0","method":"events","params":{"seq":1025,
  "type":"log","instanceId":"frpc/comfy-gallery","stream":"stdout","offset":18342,"data":"<base64>"}}
{"jsonrpc":"2.0","method":"events","params":{"seq":1026,
  "type":"health","instanceId":"frpc/comfy-gallery","healthy":false,"detail":"connect ECONNREFUSED 127.0.0.1:7000"}}
```

---

## 12. 界面

### 12.1 布局

```
┌─ 命令 ───────────────┬─ frpc ─────────────────────────────────┐
│ ▾ 内网穿透            │ ~/Works/Frp                │
│   ● frpc      2h14m  │ ./frpc -c {config}                     │
│ ▾ 本地服务            │ ── profile ─────────────────────────── │
│   ○ valet    launchd │ ▸ 图库穿透   mac_comfy_gallery  ● 运行  │
│   ○ comfy    app     │ ▸ 家里 NAS   nas-home                  │
│ ▾ 一次性              │ ── 概览 / 配置 / 日志 ───────────────── │
│   ○ backup-db exit 0 │ 端口 7000 → 20010   [启动][重启][停止]  │
└──────────────────────┴────────────────────────────────────────┘
```

- 左栏：分组树 + 命令；状态点（运行/停止/异常/外部托管）、运行时长、一次性任务的最后退出码。
- 右侧三 tab：**概览**（解析后的完整命令、env、cwd、健康、重启记录、Markdown 备注）、**配置**（profile 关联文件的 CodeMirror 编辑器，多文件 tab）、**日志**（xterm.js）。
- 顶部：`Cmd+K` 全局搜索，输入即过滤命令，回车启动/聚焦。
- 托盘：图标随全局状态变色（有异常则红点）；菜单列出运行中的命令，可快速停止。

### 12.2 加命令（核心流程，必须顺手）

按钮"新建命令"打开表单，字段即数据模型字段。三个降低录入成本的设计：

1. **粘贴即解析**：把 `cd ~/Works/Frp && ./frpc -c frpc.toml` 粘进命令框，自动拆出 `cwd` 和 `cmd`，并把 `frpc.toml` 预填为一个 profile 的关联文件。解析失败就原样保留，不阻断。
2. **实时预览**：表单下方始终显示"将执行的命令"，随输入更新，占位符替换后的结果一目了然。
3. **保存前校验**：`cwd` 是否存在、`vars` 是否覆盖了全部占位符、关联文件是否可读、命令首个 token 能否解析到可执行文件。校验失败**不阻断保存**（允许先存草稿），但列表项标黄并给出原因。

### 12.3 配置文件编辑

- CodeMirror 6，按扩展名加载：`toml` / `yaml` / `json` / `ini` / `conf` / `env` / `md`。
- 打开时记录 `mtime`，外部变更时顶部提示"文件已在外部修改，[重新加载] / [保留当前]"。
- 保存走 `files.write` 原子写；保存后若该实例正在运行，提示"配置已保存，需要重启才生效"并给一键重启。
- 不做的：不做实时协同、不做版本历史（依赖 git）。

### 12.4 备注

- 每个命令一份 Markdown，路径 `notes/<commandId>.md`（YAML 里 `notesFile` 字段记录，可改）。
- 概览 tab 渲染预览，双击进入编辑；支持 `Cmd+S` 保存。
- 备注里支持 `[[commandId]]` 形式的内部链接，点击跳转到对应命令——用来写"启动顺序说明"这类跨命令笔记。

---

## 13. 生命周期与恢复

| 事件 | 行为 |
|---|---|
| 关闭窗口 | 窗口隐藏、Dock 图标收起（降到 accessory，只剩菜单栏图标；Cmd-Tab 里也不再出现），supervisor 与命令继续运行；托盘保留，点托盘或 `Cmd+K` 恢复窗口并把 Dock 图标带回来 |
| 退出应用（Cmd+Q） | 仅退出 UI；除非选择"退出并停止全部命令" |
| UI 崩溃 | 不影响 supervisor |
| supervisor 崩溃 | `KeepAlive={SuccessfulExit:false}`（`ThrottleInterval: 10`）拉起：`pty` 实例随 SIGHUP 退出后按 `desiredState` 重启，**重启前先确认旧进程组已消失**；`pipe` 实例按 pid + 命令行 + 启动时长 + 日志 fd 四项身份重新接管，任一不符则标 `crashed` 走重启策略；10 分钟内连续失败 3 次写 `supervisor.failed` 并停止自动拉起 |
| 机器重启 | launchd 拉起 supervisor，按 `desiredState` reconcile |
| 磁盘满 | 日志写入失败只记一条告警，不阻断进程管理 |
| 配置被删 | 启动时报错并在 UI 标红，不静默失败 |

**launchd 注册**：首次启动时由 app 写入 `~/Library/LaunchAgents/com.local.cmddeck.supervisor.plist`，`RunAtLoad=true`、`KeepAlive={SuccessfulExit: false}`（正常退出不重拉、崩溃才重拉）、`ThrottleInterval=10`、`StandardOutPath` 指向 `~/Library/Logs/CmdDeck/supervisor.log`。app 升级导致路径变化时重写 plist 并 `launchctl bootout/bootstrap`。

---

## 14. 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 壳 | Electron 45.x | 主进程只做窗口/托盘/快捷键/转发 |
| 构建 | Vite 8 + electron-builder | 打包 dmg，arm64 |
| UI | React 19 + TypeScript | — |
| 编辑器 | CodeMirror 6 | 配置 + 备注 |
| 终端 | @xterm/xterm 6 | 日志渲染，支持 ANSI |
| PTY | node-pty 1.1 | 按 Node ABI 编译；supervisor 是纯 Node 进程，Electron 侧不加载它 |
| 校验 | zod | YAML 加载与 IPC 参数校验 |
| YAML | yaml（eemeli） | 保留注释与格式 |
| 状态 | 无框架，JSON 原子写 | supervisor 是唯一写者 |
| 测试 | `node:test` + 假命令 fixtures | supervisor 核心 |

打包与分发：electron-builder 出 dmg。**自用**可 ad-hoc 签名；**分发**需要 Apple Developer Program（$99/年）+ 公证，否则对方要右键打开或手动去 quarantine 属性。Electron 完全支持这套流程，自动更新用 electron-updater（配 GitHub Releases 或静态服务器）。

---

## 15. 安全边界

- 本工具本质是"本机任意命令执行器"，安全边界等于"持有该 macOS 用户权限的人"。因此：
  - socket 权限 `0600`，不监听 TCP，不做远程访问。
  - 不实现任何形式的命令内容白名单（会变成安全剧场，且用户加命令的自由度是核心需求）。
- 危险操作二次确认：删除命令、停止全部、`SIGKILL`、写非 `files` 声明的路径。
- 不静默执行任何东西：所有 spawn 都由用户显式点击触发，或由用户显式配置的重启策略触发（启动时 UI 会显示"3 条命令按策略自动恢复"）。

---

## 16. 里程碑

每个里程碑结束都应有一个能用的产物。

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 | 仓库骨架、TS/Vite/Electron 跑通 | 能开窗口，`npm start` 可用 |
| M1 | supervisor：YAML 加载、PTY spawn、进程组信号、状态机、日志落盘、IPC 服务；配一个 `cmddeckctl` CLI | 命令行能 start/stop/log 一个 `sleep` 与一个假 daemon，重连后状态正确 |
| M2 | UI 只读 + 启停：命令树、状态、概览、日志面板 | 能看见真实 frpc 的状态并启停 |
| M3 | 命令 CRUD：表单、粘贴解析、实时预览、校验 | 不碰 YAML 文件就能新增一条命令并跑起来 |
| M4 | profile 与配置：profile 切换器、CodeMirror、外部变更检测、重启提示 | 能在 GUI 里给 frpc 加第二个 profile 并编辑其 toml |
| M5 | 备注 + 编排 + 健壮性：Markdown 备注、groups、dependsOn、健康检查、重启退避、托盘、全局快捷键、launchd 注册 | 关窗后命令继续跑；机器重启后自动恢复；`cmd+k` 可唤起 |
| M6（可选） | 导入 `~/.zshrc` alias 批量生成命令草稿；分发打包（Node SEA / bun compile 出 supervisor 单文件 + 签名与公证） | 一条命令把现有 alias 导入为草稿；dmg 在另一台 Mac 上双击可开 |

M1 完成前不写任何 UI 业务代码——supervisor 的进程语义是这个工具唯一"错了就难改"的部分。

---

## 17. 测试策略

- **supervisor 单元/集成**（`node:test`）：
  - 假命令 fixtures：`trap-loop.sh`（响应 SIGTERM）、`crash-once.sh`（第一次退出 1，第二次长跑）、`forker.sh`（fork 子进程，验证按进程组杀干净）、`noisy.sh`（大流量输出，验证轮转与背压）。
  - 断言状态机迁移、`state.json` 落盘、重启退避时间、日志轮转、pgid 清理（`ps -o pgid` 校验无残留）。
- **IPC 契约测试**：对每个方法做请求/响应快照，防止 UI 与 supervisor 协议漂移。
- **UI**：M2 起用 Playwright 跑冒烟（打开、列表渲染、启动假命令、看到日志），不做像素级断言。
- **手工清单**：关窗后进程存活、机器重启恢复、外部修改配置文件提示、端口冲突提示、launchd 重复注册。

---

## 18. 我的判断（可作为修正点）

以下是设计里由我决定、但你可能想改的地方：

1. **"编排"= 分组 + 依赖顺序 + 批量启停**，不含定时和条件触发。如果你的"可编排"指的是"早上 9 点自动跑备份"，那要加调度器，数据结构已预留但工期 +2 天。
2. **定义文件用 YAML + 独立 notes 目录**，而不是全塞进 SQLite。理由：你能直接看、能进 git、坏了能手修；GUI 仍然是主要入口。
3. **v1 不自动发现、也不长期接管外部托管进程**，只做端口占用提示 + 「疑似同一进程」的一次性停止并纳管（必须用户确认）。自动发现的误判代价太高。
4. **命令执行一律走 `zsh -lc`**。代价是每条命令多 100–300 ms 启动开销（加载 `.zshrc`），换来的是 alias、nvm、PATH 全部可用。可对单条命令覆盖成 `/bin/zsh -c`。
5. **项目名暂定 CmdDeck**，目录建议 `~/Works/project/cmddeck`（当前文档暂放 `learning/docs/specs/`，确认后随仓库迁走）。

---

## 19. 留给实现者的决定

- UI 组件库（建议不引入重型组件库，手写 + 少量 headless primitives 即可）。
- 状态管理（React 19 的 `use` + 一个轻量 store 足够，不建议 Redux）。
- 日志渲染的批处理节奏（建议按 16 ms 合并日志块，状态事件立即发），以不掉帧为准。
- CodeMirror 语言包按需加载的具体拆分方式。
- 托盘图标的具体视觉方案。
- `pipe` 模式下 stdout/stderr 是两个独立流，UI 是否分色显示（建议 stderr 标红，仅 `pipe` 模式具备这个信息）。
- `cmddeckctl` CLI 的子命令命名与输出格式（建议 `list / start / stop / restart / logs`，`--json` 可机读）。
