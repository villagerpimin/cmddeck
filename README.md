# CmdDeck

macOS 桌面端的命令调度台：把常驻进程、一次性任务和它们的配置文件放到一个地方管理。

## 解决什么

- 命令和启动参数没地方记，每次要翻代码
- 一堆终端窗口分不清谁是谁
- 常驻进程悄悄死了不知道
- 改配置要回终端用 vim

## 结构

```
Electron UI  ──Unix socket / JSON-RPC──  supervisor（可注册到 launchd 保活）
     │                                        │
  React renderer                          命令进程（进程组）
```

- **supervisor**：进程池、PTY / pipe 两种 IO、日志、健康检查、重启退避、reconcile
- **UI**：命令树、状态、概览、日志、启停

supervisor 是**纯 Node 进程**，不依赖 Electron。UI 关闭、崩溃、升级都不影响正在跑的命令。

## 安装

```bash
git clone git@github.com:villagerpimin/cmddeck.git
cd cmddeck
npm install          # postinstall 会修 node-pty 的 spawn-helper 执行位
```

要求 Node >= 24（直接跑 TypeScript，无需构建）。

## 配置

数据目录：`~/Library/Application Support/CmdDeck/`（可用 `CMDECK_HOME` 覆盖）。
日志目录：`~/Library/Logs/CmdDeck/`（可用 `CMDECK_LOG_HOME` 覆盖）。

`commands.yaml` 最小示例：

```yaml
version: 1

defaults:
  shell: ["/bin/zsh", "-lc"]

commands:
  - id: demo
    name: 存活演示
    cmd: "while :; do date; sleep 5; done"
    cwd: "/tmp"
    restart: { policy: on-failure, maxRestarts: 3 }
```

一条命令可以有多个 profile（各自的参数与关联文件，独立启停）：

```yaml
  - id: frpc
    name: frpc
    cmd: "./frpc -c {config}"
    cwd: "/Users/you/Works/Frp"
    profiles:
      - { id: gallery, name: 图库穿透, vars: { config: "./frpc.toml" } }
      - { id: nas,     name: 家里 NAS, vars: { config: "./frpc.nas.toml" } }
```

实例 ID 形如 `frpc/gallery`。

## 启动

### 1. supervisor

```bash
npm run supervisor          # 前台
# 或常驻：
nohup node src/supervisor/main.ts > /tmp/cmddeck-supervisor.log 2>&1 &
```

注册到 launchd（登录自启 + 崩溃自动拉起）：

```bash
node src/cli/main.ts install
```

### 2. GUI

```bash
npm run dev                 # 开发模式（HMR）
npm run build && npm start  # 生产构建后预览
```

关掉窗口命令继续跑；supervisor 与命令都不受影响。

## 命令行（cmddeckctl）

```bash
node src/cli/main.ts list [--json]
node src/cli/main.ts start   <instanceId>
node src/cli/main.ts stop    <instanceId> [--force]
node src/cli/main.ts restart <instanceId>
node src/cli/main.ts logs    <instanceId> [--follow]
node src/cli/main.ts install [--dry-run]
node src/cli/main.ts uninstall
```

## 已经做好的行为

- **进程身份只认 `pid + 启动时间`**：`zsh -lc` 会 exec 成目标程序（`ps` 里命令行会变），所以命令行只进日志、不作判据。
- **按进程组启停**：`kill(-pgid)` 前强制校验 `pgid > 1`，`kill(-1)` / `kill(0)` 这类会打穿全机的路径被挡死。
- **单实例互斥用目录锁**：`supervisor.lock/` + `owner.json`，`mkdir` 原子创建、陈旧锁用 `rename` 取走（绝不 `unlink`）、读不到持有者身份时只等待不抢锁。
- **状态每次变更立即原子落盘**（`tmp` + `rename`），落盘失败只降级告警、不中断进程管理。
- **崩溃恢复**：`pty` 实例重启前必先确认旧进程组消失；`pipe` 实例按 `pid + 启动时间 + 日志 fd` 四项校验接管。
- **不误杀别人的进程**：不归本 supervisor 的进程组一个信号都不发；身份无法确认时宁可报错不启动。
- **健康检查**：`tcp` / `http` / `process`，连续失败标 `unhealthy`，只标注不自动重启。

## 开发

```bash
npm test          # 154 条测试（supervisor 149 + GUI bridge 5）
npm run typecheck # supervisor 与 app 两套 tsconfig
./scripts/acceptance.sh   # 端到端验收：真启停一个实例、检查无残留进程组
```

## 里程碑

| 阶段 | 状态 |
|---|---|
| M0 仓库骨架 | ✅ |
| M1a supervisor 核心（配置/锁/PTY/日志/状态/IPC/CLI） | ✅ |
| M1b 恢复能力（pipe/reconcile/健康/launchd） | ✅ |
| M2 GUI（命令树/状态/概览/日志/启停） | ✅ |
| M3 命令 CRUD、粘贴解析 | ⬜ |
| M4 配置编辑（CodeMirror）、外部变更检测 | ⬜ |
| M5 备注、分组编排、托盘、全局快捷键 | ⬜ |
| M6 分发打包、alias 导入 | ⬜ |

设计与计划：[docs/specs/](docs/specs/) · [docs/superpowers/plans/](docs/superpowers/plans/)
