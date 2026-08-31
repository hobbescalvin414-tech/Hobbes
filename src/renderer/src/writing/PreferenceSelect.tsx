import { useEffect, useRef, useState } from "react";

export function PreferenceSelect<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent): void => {
      if (!control.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  return <div className="preference-control" ref={control}>
    <span>{label}</span>
    <button
      className="preference-trigger"
      aria-expanded={open}
      aria-haspopup="listbox"
      onClick={() => setOpen((current) => !current)}
    >
      <span>{selected.label}</span><span aria-hidden="true">⌄</span>
    </button>
    {open && <div className="preference-menu" role="listbox" aria-label={label}>
      {options.map((option) => <button
        className={option.value === value ? "preference-option selected" : "preference-option"}
        aria-selected={option.value === value}
        key={option.value}
        role="option"
        onClick={() => { onChange(option.value); setOpen(false); }}
      >{option.label}</button>)}
    </div>}
  </div>;
}
