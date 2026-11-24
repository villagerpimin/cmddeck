import { homedir } from "node:os";
import { join } from "node:path";
import type { InstanceId } from "./types.ts";

/** 数据根目录：CMDECK_HOME 优先，否则 ~/Library/Application Support/CmdDeck */
export function dataHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CMDECK_HOME ?? join(homedir(), "Library", "Application Support", "CmdDeck");
}

/** 日志根目录：CMDECK_LOG_HOME 优先，否则 ~/Library/Logs/CmdDeck */
export function logHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CMDECK_LOG_HOME ?? join(homedir(), "Library", "Logs", "CmdDeck");
}

/** 实例日志路径：<logRoot>/<commandId>/<profileId>.log */
export function instanceLogPath(logRoot: string, id: InstanceId): string {
  const cut = id.indexOf("/");
  const commandId = cut === -1 ? id : id.slice(0, cut);
  const profileId = cut === -1 ? "default" : id.slice(cut + 1);
  return join(logRoot, commandId, `${profileId}.log`);
}
