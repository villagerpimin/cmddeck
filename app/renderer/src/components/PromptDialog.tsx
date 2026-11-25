import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

/** 一次输入请求的配置；validate 返回错误文案表示不通过，返回 null 表示通过 */
export interface PromptOptions {
  title: string;
  /** 标题下面的补充说明 */
  hint?: string;
  label?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmText?: string;
  cancelText?: string;
  validate?: (value: string) => string | null;
}

interface PendingPrompt extends PromptOptions {
  resolve: (value: string | null) => void;
}

export type PromptFn = (options: PromptOptions) => Promise<string | null>;

/**
 * window.prompt 的替代。
 *
 * Electron 的渲染进程禁用了 prompt()（调用直接抛 "prompt() is not supported."），
 * 老写法在点击后是静默失败：async handler 里抛出，界面什么也不显示。
 * 这里用原生 <dialog> + showModal() 做输入框，把结果包成 Promise<string | null>，
 * null 表示取消/Esc/点击遮罩。
 */
export function usePrompt(): [PromptFn, ReactNode] {
  const [queue, setQueue] = useState<PendingPrompt[]>([]);

  const prompt = useCallback<PromptFn>(
    (options) => new Promise<string | null>((resolve) => {
      setQueue((prev) => [...prev, { ...options, resolve }]);
    }),
    [],
  );

  const current = queue[0];
  const finish = useCallback((value: string | null): void => {
    setQueue((prev) => prev.slice(1));
    current?.resolve(value);
  }, [current]);

  // key 带上队列长度：连续两次 prompt（先 id 后显示名）时强制重挂载，输入框不会带上一轮的值
  const dialog = current === undefined
    ? null
    : <PromptDialog key={`${String(queue.length)}:${current.title}`} options={current} onDone={finish} />;

  return [prompt, dialog];
}

interface PromptDialogProps {
  options: PromptOptions;
  /** 提交值或 null（取消）后由调用方出队 */
  onDone: (value: string | null) => void;
}

function PromptDialog({ options, onDone }: PromptDialogProps) {
  const titleId = useId();
  const errorId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 通过校验的值；Esc、遮罩、取消都保持 null */
  const committed = useRef<string | null>(null);
  const valueRef = useRef(options.defaultValue ?? "");
  const [error, setError] = useState<string | null>(null);

  // onDone 每次父组件渲染都是新函数，用 ref 固定住，避免 effect 重跑把已打开的对话框关掉
  const doneRef = useRef(onDone);
  useEffect(() => { doneRef.current = onDone; }, [onDone]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const handleClose = (): void => { doneRef.current(committed.current); };
    dialog.addEventListener("close", handleClose);
    dialog.returnValue = "";
    dialog.showModal();
    inputRef.current?.select();
    return () => {
      dialog.removeEventListener("close", handleClose);
      if (dialog.open) dialog.close();
    };
  }, []);

  function submit(e: FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    const value = valueRef.current.trim();
    const problem = value === "" ? "不能为空" : (options.validate?.(value) ?? null);
    if (problem !== null) {
      setError(problem);
      inputRef.current?.focus();
      return;
    }
    committed.current = value;
    dialogRef.current?.close();
  }

  function cancel(): void {
    dialogRef.current?.close();
  }

  return (
    <dialog
      ref={dialogRef}
      className="prompt-dialog"
      aria-labelledby={titleId}
      // closedby 尚未进 React 的属性类型；Chromium 支持点击遮罩关闭，缺省时 Esc 仍然有效
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <form className="prompt-form" method="dialog" onSubmit={submit}>
        <h1 className="prompt-title" id={titleId}>{options.title}</h1>
        {options.hint !== undefined && <p className="prompt-hint">{options.hint}</p>}
        <label className="prompt-field">
          {options.label !== undefined && <span className="prompt-label">{options.label}</span>}
          <input
            ref={inputRef}
            className="prompt-input"
            defaultValue={options.defaultValue ?? ""}
            placeholder={options.placeholder ?? ""}
            autoFocus
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : errorId}
            onChange={(e) => {
              valueRef.current = e.target.value;
              if (error !== null) setError(null);
            }}
          />
        </label>
        {/* 固定占位：报错出现时按钮不会跳动，避免误点 */}
        <p className={`prompt-error${error === null ? "" : " show"}`} id={errorId} role="alert">
          {error ?? "\u00a0"}
        </p>
        <div className="prompt-actions">
          <button type="button" className="btn" onClick={cancel}>{options.cancelText ?? "取消"}</button>
          <button type="submit" className="btn primary">{options.confirmText ?? "确定"}</button>
        </div>
      </form>
    </dialog>
  );
}
