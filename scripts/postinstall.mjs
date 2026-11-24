import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
// node-pty 的 prebuild 分发包里 spawn-helper 权限是 0644，缺执行位；不修则 pty.spawn 报 posix_spawnp failed
const helper = join("node_modules", "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
if (existsSync(helper)) { chmodSync(helper, 0o755); console.log(`chmod 0755 ${helper}`); }
