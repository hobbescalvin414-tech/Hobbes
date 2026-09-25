import { useEffect, useRef } from "react";

export function ErrorToast({ message, onDismiss, transient = false }: {
  message: string;
  onDismiss(): void;
  transient?: boolean;
}): React.JSX.Element {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (!transient) return;
    const timer = setTimeout(() => dismiss.current(), 8_000);
    return () => clearTimeout(timer);
  }, [message, transient]);

  return <div className="error-toast" role="alert">
    <span>{message}</span>
    <button type="button" aria-label="关闭提示" onClick={onDismiss}>×</button>
  </div>;
}
