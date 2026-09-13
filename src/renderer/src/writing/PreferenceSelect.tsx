import { useEffect, useId, useRef, useState } from "react";

export function PreferenceSelect<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const selected = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    control.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')?.focus();
    const close = (event: PointerEvent): void => {
      if (!control.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  return <div className="preference-control" ref={control} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (event.key === "Escape" && open) {
      event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus();
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }
  }}>
    <span>{label}</span>
    <button
      className="preference-trigger"
      type="button"
      ref={trigger}
      aria-label={`${label}：${selected.label}`}
      aria-controls={open ? menuId : undefined}
      aria-expanded={open}
      aria-haspopup="listbox"
      onClick={() => setOpen((current) => !current)}
    >
      <span>{selected.label}</span><span aria-hidden="true">⌄</span>
    </button>
    {open && <div id={menuId} className="preference-menu" role="listbox" aria-label={label}>
      {options.map((option) => <button
        className={option.value === value ? "preference-option selected" : "preference-option"}
        aria-selected={option.value === value}
        key={option.value}
        role="option"
        type="button"
        tabIndex={-1}
        onClick={() => { onChange(option.value); setOpen(false); trigger.current?.focus(); }}
      >{option.label}</button>)}
    </div>}
  </div>;
}
