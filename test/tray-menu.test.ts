import test from "node:test";
import assert from "node:assert/strict";
import { buildTrayMenu, hasAlert, trayTooltip } from "../app/main/tray-menu.ts";

test("只列 running / unhealthy 的实例，并带 stop: 前缀的 id", () => {
  const items = buildTrayMenu({
    windowVisible: true,
    instances: [
      { instanceId: "a/default", label: "a", state: "running" },
      { instanceId: "b/default", label: "b", state: "stopped" },
      { instanceId: "c/default", label: "c", state: "unhealthy" },
    ],
  });
  const ids = items.filter((i) => i.type === "normal").map((i) => i.id);
  assert.deepEqual(ids, ["stop:a/default", "stop:c/default", "show", "quit"]);
  const labels = items.filter((i) => i.type === "normal").map((i) => i.label);
  assert.ok(labels.includes("c ⚠"));
});

test("没有活跃实例时不出现实例段与多余分隔符", () => {
  const items = buildTrayMenu({ windowVisible: false, instances: [] });
  assert.deepEqual(items.map((i) => i.id), ["show", undefined, "quit"]);
  assert.equal(items.find((i) => i.id === "show")?.label, "显示 CmdDeck");
});

test("crashed / failed 触发红点，其余不触发", () => {
  assert.equal(hasAlert([{ instanceId: "a/d", label: "a", state: "crashed" }]), true);
  assert.equal(hasAlert([{ instanceId: "a/d", label: "a", state: "failed" }]), true);
  assert.equal(hasAlert([{ instanceId: "a/d", label: "a", state: "running" }]), false);
});

test("tooltip 汇总运行数与异常数", () => {
  const tip = trayTooltip({
    windowVisible: true,
    instances: [
      { instanceId: "a/d", label: "a", state: "running" },
      { instanceId: "b/d", label: "b", state: "crashed" },
    ],
  });
  assert.equal(tip, "CmdDeck · 1 个运行中 · 1 个异常");
});
