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

- **supervisor**：进程池、PTY / pipe 两种 IO、日志、健康检查、重启退避、reconcile、配置读写（原位改 YAML，保注释）
- **UI**：分组树、四个 tab（概览 / 配置 / 备注 / 日志）、命令增删改、`Cmd+K` 面板、托盘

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

首次启动会自动生成一份最小 `commands.yaml`（`version: 1` + 空 `commands`），
不需要先手工建目录或文件。配置写坏了也不会让 supervisor 退出：
进程照常起来、错误在界面顶部常驻显示，改好文件后自动重载，不用重启。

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

### GUI（推荐）

```bash
npm run dev                 # 开发模式（HMR）
npm run build && npm start  # 生产构建后预览
npm run dist                # 打 dmg → release/CmdDeck-<ver>-arm64.dmg
```

打开窗口就连 supervisor，**没在跑会自动拉起一个**，顶部状态条显示 `已连接 · pid N`。
不需要先开终端挂后台进程。点「停止 supervisor」走它的优雅退出：先停常驻命令、flush 状态、释放锁。
`CMDECK_NO_AUTOSTART=1` 可关掉自动拉起（只想看日志时用）。

顶部还有「重启 supervisor」：停掉再拉起，受管命令短暂中断后按配置恢复。
覆盖安装新版本后旧 supervisor 仍会常驻（升级不会替换它），用这个按钮换到新代码；
不是界面拉起的（launchd / 终端里手动起的）也能重启——界面发一次 `server.shutdown`
请它自己优雅退出，再接手下一次启动，不直接发信号。

GUI 拉起的 supervisor 是**独立进程组**（detached + unref）：关窗、退出应用都不带走它，
常驻任务照跑；下次打开 GUI 直接连上。它只管自己拉起的那个进程——
launchd 或你在终端里起的 supervisor，界面只连不杀。

supervisor 的 stdout/stderr 落在 `~/Library/Logs/CmdDeck/supervisor.log`，
启动失败时窗口顶部会带出路径。

### 终端（可选）

想让 supervisor 在不开 GUI 时也自启，注册到 launchd（登录自启 + 崩溃重拉）：

```bash
node src/cli/main.ts install
npm run supervisor            # 或者前台跑一个
```

界面分四栏 tab：

- **概览**：状态 / pid / 健康 / 运行时长 / 内存；右侧是启动（主按钮）、重启、停止、编辑、删除。
- **配置**：列出这条命令的配置文件（`profiles[].files` 与命令级 `configFiles`）。
  「添加配置文件」直接调 Finder 选文件（存绝对路径，之后改 cwd 也不会失效），
  文件还没创建时可以点「手动输入」敲相对 cwd、绝对路径或 `~/x`，每条能写一句备注；
  点「编辑」在 CodeMirror 里改内容，外部改动会提示冲突。
  编辑命令时「工作目录 cwd」旁的「选择…」也走 Finder 选文件夹。
- **备注**：这条命令的 Markdown 备注，双击编辑，`[[id]]` 可跳转到别的命令。
- **日志**：增量流；右上「清空日志」截断文件（进程还在跑也能清，append 模式不会留空洞）。

左侧每一行是「状态点 + 命令名 + 状态」，第二行右侧显示运行中实例的内存占用
（进程组 RSS 合计，含 shell 下挂的子进程，5 秒采样一次；停止后显示为空）。
单 profile 的命令不再挂一行 `default`——配置文件通常已经写进 `cmd` 里，那个后缀只是噪声；
多 profile 的命令仍然在第二行左侧显示 profile 名。

左侧列表右键命令打开菜单：**复制命令** 把整份配置复制成一条新命令
（id 加 `-copy`、显示名加「副本」，profiles / configFiles / env 等原样带过去，新命令默认停止、不会自动跑）；
**重命名** 只改显示名，id 与运行中的进程都不动（顶部会闪一下结果）。
分组可新建 / 重命名 / 删除：组头「⋯」打开操作，侧栏底部「+ 新建分组」（只填名称，id 由程序生成）。
命令可以拖到别的分组上换组：拖的是命令，多 profile 会一起走；拖到「未分组」区就是移出分组。
`Cmd+K` 打开命令面板；配置保存后若实例在跑，会提示「需要重启才生效」。

## 命令行（cmddeckctl）

```bash
node src/cli/main.ts list [--json]
node src/cli/main.ts start   <instanceId>
node src/cli/main.ts stop    <instanceId> [--force]
node src/cli/main.ts restart <instanceId>
node src/cli/main.ts logs    <instanceId> [--follow]
node src/cli/main.ts add     <file.yaml|->      # 片段写入 commands.upsert，- 表示 stdin
node src/cli/main.ts group-start <groupId>      # 按 dependsOn 顺序启动整组
node src/cli/main.ts group-stop  <groupId>      # 按依赖逆序停止整组
node src/cli/main.ts import-aliases [--write]   # 从 ~/.zshrc 生成草稿；--write 直接写入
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
- **GUI 托管 supervisor 而不接管它**：只拉起、只连、只停自己 spawn 的那个进程；已在跑（launchd / 终端）时只探测不重复启动，也不会给它发任何信号（「重启 supervisor」是例外：走 `server.shutdown` RPC 请它自己退出）。子进程 detached + unref，退出 GUI 不会带走常驻任务。
- **改 YAML 绝不重建文档**：一律在既有 `Document` 上原位改节点，注释与未知字段原样保留；只写调用方显式给出的键，补出来的默认值不落盘。
- **写盘两道闸**：mtime 冲突检测（不对就不覆盖）+ 写前跑一遍 `parseConfig` 校验（不过就一个字节都不写）。
- **文件写入白名单**：只允许写各 profile 的 `files[]` 与 `notesFile`；越界路径**读**可以，**写**一律拒绝。
- **路径支持 `~`**：`cwd`、`profiles[].files`、`notesFile` 里的 `~/x` 都会展开成家目录；相对路径按 `commands.yaml` 所在目录解析。
- **起不来时给原因**：`cwd` 不存在 / 不是目录时启动前就拦下，实例标记 `failed` 并写明原因（pty 自己只会静默 exit 1、零输出，界面会是一片空白）。
- **命令名解析诊断**：裸命令名不在 PATH 里、但 cwd 下有同名可执行文件时，启动前直接提示「改成 ./x」——`frpc -c frpc.toml` 这类写法常见于解压即用的二进制。
- **可写路径来自显式登记**：`profiles[].files` 与命令级 `configFiles` 一起构成写白名单；后者是用户在界面里手动添加的路径。

## 开发

```bash
npm test          # 254 条测试（supervisor / 配置读写 / GUI bridge / 进程拉起 / 纯函数）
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
| M3 命令 CRUD、粘贴解析 | ✅ |
| M4 配置编辑（CodeMirror）、外部变更检测 | ✅ |
| M5 备注、分组编排、托盘、全局快捷键 | ✅ |
| M6 分发打包、alias 导入 | ✅ |

设计与计划：[docs/specs/](docs/specs/) · [docs/superpowers/plans/](docs/superpowers/plans/)
