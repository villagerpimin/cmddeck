#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
HOME_DIR=$(mktemp -d); LOG_DIR=$(mktemp -d)
cp "$ROOT/test/fixtures/acceptance/commands.yaml" "$HOME_DIR/commands.yaml"
export CMDECK_HOME="$HOME_DIR" CMDECK_LOG_HOME="$LOG_DIR"
ctl() { node "$ROOT/src/cli/main.ts" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

node "$ROOT/src/supervisor/main.ts" & SUP=$!
trap 'kill $SUP 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 100); do [ -S "$HOME_DIR/supervisor.sock" ] && break; sleep 0.1; done
[ -S "$HOME_DIR/supervisor.sock" ] || fail "supervisor 未在 10s 内就绪"

ctl list | grep -q "sleeper/default" || fail "list 缺 sleeper/default"
ctl start sleeper/default
ctl list | grep -q "sleeper/default *running" || fail "sleeper 未 running"
PGID=$(ctl list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=Object.values(j.instances).find((x)=>x.pgid);process.stdout.write(String(v?v.pgid:0))})')
[ -n "$PGID" ] && [ "$PGID" != "0" ] || fail "取不到 pgid"
ctl logs sleeper/default | grep -q . || fail "logs 无输出"
ctl stop sleeper/default
for _ in $(seq 50); do pgrep -g "$PGID" >/dev/null || break; sleep 0.1; done
pgrep -g "$PGID" >/dev/null && fail "停止后仍有残留进程组 $PGID"

ctl start once/default
sleep 1
ctl list | grep -q "once/default *stopped" || fail "once 未落 stopped"
ctl logs once/default | grep -q done || fail "once 日志缺 done"

# launchd 只验渲染，不真注册（真注册会写 ~/Library/LaunchAgents）
export CMDECK_LAUNCHD_DIR="$HOME_DIR/LaunchAgents"
ctl install --dry-run | grep -q 'KeepAlive' || fail "install --dry-run 输出缺 KeepAlive"
ctl install --dry-run | grep -q 'SuccessfulExit' || fail "install --dry-run 输出缺 SuccessfulExit"
[ -f "$CMDECK_LAUNCHD_DIR/com.local.cmddeck.supervisor.plist" ] && fail "--dry-run 不该写 plist"
ctl install >/dev/null || fail "install 失败"
[ -f "$CMDECK_LAUNCHD_DIR/com.local.cmddeck.supervisor.plist" ] || fail "install 没写出 plist"
ctl uninstall >/dev/null || fail "uninstall 失败"
[ -f "$CMDECK_LAUNCHD_DIR/com.local.cmddeck.supervisor.plist" ] && fail "uninstall 没删掉 plist"

kill "$SUP"; wait "$SUP" || fail "supervisor SIGTERM 退出码非 0（优雅停机必须是 0）"
echo "ACCEPTANCE OK"
