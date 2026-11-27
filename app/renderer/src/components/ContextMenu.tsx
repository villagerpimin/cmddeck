import { useEffect } from "react";

/** 菜单的估算尺寸：只用来把弹窗夹回可视区，实际宽度由内容撑开 */
const MENU_W = 184;
const MENU_H = 104;

export interface ContextMenuItem {
  label: string;
  onSelect: () => void;
}

export interface ContextMenuProps {
  /** 视口坐标，来自 contextmenu 事件的 clientX/clientY */
  x: number;
  y: number;
  /** 菜单顶部显示的对象名，避免右键后不知道在操作哪一条 */
  title: string;
  items: ContextMenuItem[];
  onClose: () => void;
}

/**
 * 列表右键菜单。
 *
 * 用自绘而不是 Electron 原生菜单：主题、字号和侧栏的「⋯」菜单保持一致，
 * 也不需要在主进程再加一条 IPC。遮罩负责「点别处关闭」，Esc 同样关闭。
 */
export default function ContextMenu({ x, y, title, items, onClose }: ContextMenuProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); };
  }, [onClose]);

  // 贴着窗口右下角右键时菜单会跑出可视区：向内夹回，并留 8px 边距
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_W - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - MENU_H - 8));

  return (
    <>
      <div
        className="ctx-backdrop"
        onMouseDown={onClose}
        onContextMenu={(e) => { e.preventDefault(); onClose(); }}
      />
      <div className="ctx-menu" role="menu" style={{ left, top }}>
        <div className="ctx-title" title={title}>{title}</div>
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            onClick={() => { item.onSelect(); onClose(); }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
