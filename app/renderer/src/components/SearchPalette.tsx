import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { CommandInfo } from "../types.ts";
import { instanceLabel } from "../lib/instance-label.ts";

export interface SearchPaletteProps {
  commands: CommandInfo[];
  /** 选中某条命令（可能带 profile）后关闭 */
  onSelect: (instanceId: string) => void;
  onClose: () => void;
}

/**
 * Cmd+K 命令面板：输入即过滤，↑↓ 选，Enter 跳转，Esc 关。
 * 按子序列匹配（`apiw` 能匹配 `api/worker`），日常跳转比精确匹配好用。
 */
export default function SearchPalette({ commands, onSelect, onClose }: SearchPaletteProps) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement | null>(null);
  const listBox = useRef<HTMLDivElement | null>(null);

  useEffect(() => { input.current?.focus(); }, []);

  /** 展开成实例级条目：同一命令的多个 profile 都能单独跳 */
  const items = useMemo(() => {
    const out: Array<{ instanceId: string; label: string; hint: string }> = [];
    for (const cmd of commands) {
      for (const profile of cmd.profiles) {
        out.push({
          instanceId: `${cmd.id}/${profile}`,
          label: cmd.name,
          // 跟侧栏同一套规则：单 profile 且名为 default 时不显示 /default 后缀
          hint: `${instanceLabel(cmd.id, profile, cmd.profiles)}${cmd.group === null ? "" : ` · ${cmd.group}`}`,
        });
      }
    }
    return out;
  }, [commands]);

  const matched = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === "") return items;
    // 子序列匹配：字符按顺序出现即可，允许中间跳过
    return items.filter((it) => {
      const hay = `${it.label} ${it.instanceId}`.toLowerCase();
      let i = 0;
      for (const ch of q) {
        i = hay.indexOf(ch, i);
        if (i === -1) return false;
        i += 1;
      }
      return true;
    });
  }, [items, query]);

  // 过滤结果变了就把光标收回第一项，避免停在越界位置
  useEffect(() => { setCursor(0); }, [query]);

  // 光标移动后把它滚进视口
  useEffect(() => {
    const box = listBox.current;
    if (box === null) return;
    const active = box.querySelector<HTMLElement>(".palette-item.active");
    active?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>): void {
    if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => (matched.length === 0 ? 0 : (c + 1) % matched.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => (matched.length === 0 ? 0 : (c - 1 + matched.length) % matched.length));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const hit = matched[cursor];
      if (hit !== undefined) onSelect(hit.instanceId);
    }
  }

  return (
    <div className="palette-mask" onClick={onClose}>
      <div className="palette" onClick={(e) => { e.stopPropagation(); }}>
        <input
          ref={input}
          className="palette-input"
          value={query}
          placeholder="搜索命令…"
          onChange={(e) => { setQuery(e.target.value); }}
          onKeyDown={onKeyDown}
        />
        <div className="palette-list" ref={listBox}>
          {matched.length === 0 && <p className="empty">没有匹配的命令</p>}
          {matched.map((it, i) => (
            <button
              key={it.instanceId}
              className={`palette-item ${i === cursor ? "active" : ""}`}
              onMouseEnter={() => { setCursor(i); }}
              onClick={() => { onSelect(it.instanceId); }}
            >
              <span className="palette-label">{it.label}</span>
              <span className="palette-hint">{it.hint}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
