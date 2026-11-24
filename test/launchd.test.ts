import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LABEL, install, plistPath, renderPlist, uninstall } from "../src/supervisor/launchd.ts";
import { mkTmpDir } from "./helpers.ts";

/** 把 plist 目录指到临时目录：测试绝不能碰真实的 ~/Library/LaunchAgents */
async function withTmpLaunchdDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = join(await mkTmpDir(), "LaunchAgents");
  const original = process.env.CMDECK_LAUNCHD_DIR;
  process.env.CMDECK_LAUNCHD_DIR = dir;
  try {
    await fn(dir);
  } finally {
    if (original === undefined) delete process.env.CMDECK_LAUNCHD_DIR;
    else process.env.CMDECK_LAUNCHD_DIR = original;
  }
}

test("renderPlist 写死 RunAtLoad / KeepAlive.SuccessfulExit / ThrottleInterval 与路径", () => {
  const plist = renderPlist({
    nodePath: "/usr/local/bin/node",
    scriptPath: "/opt/cmddeck/src/supervisor/main.ts",
    home: "/tmp/cmddeck-home",
    logPath: "/tmp/cmddeck-logs/supervisor.log",
  });
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/opt\/cmddeck\/src\/supervisor\/main\.ts<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/tmp\/cmddeck-logs\/supervisor\.log<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/tmp\/cmddeck-logs\/supervisor\.log<\/string>/);
  assert.match(plist, new RegExp(`<string>${LABEL}</string>`));
});

test("plistPath 落在 ~/Library/LaunchAgents/<label>.plist", () => {
  const original = process.env.CMDECK_LAUNCHD_DIR;
  delete process.env.CMDECK_LAUNCHD_DIR;
  try {
    assert.equal(plistPath(), join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`));
  } finally {
    if (original !== undefined) process.env.CMDECK_LAUNCHD_DIR = original;
  }
});

test("install --dry-run 只返回内容，不写文件", async () => {
  await withTmpLaunchdDir(async () => {
    const r = await install({ dryRun: true });
    assert.equal(r.written, false);
    assert.match(r.plist, /KeepAlive/);
    assert.equal(existsSync(plistPath()), false);
  });
});

test("install 幂等：重复调用内容一致且都能写成功", async () => {
  await withTmpLaunchdDir(async () => {
    const first = await install();
    assert.equal(first.written, true);
    assert.equal(existsSync(plistPath()), true);
    const second = await install();
    assert.equal(second.written, true);
    assert.equal(second.plist, first.plist);
    assert.equal(readFileSync(plistPath(), "utf8"), second.plist);
  });
});

test("uninstall 对不存在的 plist 静默成功，存在时删掉", async () => {
  await withTmpLaunchdDir(async () => {
    await assert.doesNotReject(() => uninstall());   // 本来就不存在
    await install();
    assert.equal(existsSync(plistPath()), true);
    await uninstall();
    assert.equal(existsSync(plistPath()), false);
    await assert.doesNotReject(() => uninstall());   // 再删一次也不抛
  });
});
