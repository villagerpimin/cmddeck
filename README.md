# CmdDeck

macOS 桌面端的命令调度台：把常驻进程、一次性任务和它们的配置文件放到一个地方管理。

## 解决什么

- 命令和启动参数没地方记，每次要翻代码
- 一堆终端窗口分不清谁是谁
- 常驻进程悄悄死了不知道
- 改配置要回终端用 vim

## 结构

```
Electron UI  ──Unix socket / JSON-RPC──  supervisor（launchd 保活）
                                              │
                                        命令进程（进程组）
```

- **supervisor**：进程池、PTY、日志、健康检查、重启策略、配置加载
- **UI**：命令库、profile 切换、配置编辑（CodeMirror）、日志（xterm.js）、Markdown 备注

## 文档

- 设计文档：[docs/specs/2026-11-24-cmddeck-design.md](docs/specs/2026-11-24-cmddeck-design.md)
- 实施计划：[docs/superpowers/plans/](docs/superpowers/plans/)

## 状态

设计已确认，实施中。里程碑见设计文档第 16 节。
