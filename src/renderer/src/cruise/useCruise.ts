import { useEffect, useRef, useState } from "react";
import type { CruiseDisclosure, CruiseMode, CruiseSettings, CruiseStatusView } from "../../../domain/cruise";
import { cruiseErrorMessage } from "./cruiseError";

export function useCruise(projectId: string | undefined, onStatus: (status: CruiseStatusView) => void) {
  const [settings, setSettings] = useState<CruiseSettings | null>(null);
  const [status, setStatus] = useState<CruiseStatusView | null>(null);
  const [disclosure, setDisclosure] = useState<CruiseDisclosure | null>(null);
  const [dialog, setDialog] = useState<"consent" | "interval" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  function receive(next: CruiseStatusView) {
    if (next.projectId !== projectId) return;
    setStatus(next);
    onStatus(next);
  }

  function refresh() {
    if (!projectId) return;
    const id = ++request.current;
    setBusy(false);
    setError(null);
    setDialog(null);
    setDisclosure(null);
    void Promise.all([
      window.hobbes.getCruiseSettings({ projectId }),
      window.hobbes.getCruiseStatus({ projectId })
    ]).then(([result, next]) => {
      if (id !== request.current) return;
      setSettings(result.settings);
      setDisclosure(result.disclosure);
      receive(next);
    }).catch(() => undefined);
  }

  useEffect(() => {
    setSettings(null);
    setStatus(null);
    if (!projectId) return;
    refresh();
    const stop = window.hobbes.onCruiseStatus(receive);
    return () => {
      request.current++;
      stop();
    };
  }, [projectId]);

  async function update(mode: CruiseMode, change: { confirmed: boolean } | { intervalMinutes: number }) {
    if (!projectId || busy) return;
    const id = ++request.current;
    setError(null);
    setBusy(true);
    try {
      const next = await window.hobbes.updateCruiseSettings({
        projectId, mode, ...change, expectedModelRevision: disclosure?.configurationRevision
      });
      if (id !== request.current) return;
      setSettings(next);
      setDialog(null);
      const nextStatus = await window.hobbes.getCruiseStatus({ projectId });
      if (id === request.current) receive(nextStatus);
    } catch (cause) {
      const fallback = "confirmed" in change ? "巡航设置更新失败，请重试。" : "无法更新阅读间隔，请稍后重试。";
      if (id === request.current) setError(cruiseErrorMessage(cause, fallback));
    } finally {
      if (id === request.current) setBusy(false);
    }
  }

  function selectMode(mode: CruiseMode) {
    if (mode === "quiet" && !settings?.confirmedAt) setDialog("consent");
    else void update(mode, { confirmed: false });
  }

  return {
    settings, status, disclosure, dialog, busy, error, refresh, selectMode,
    openInterval: () => setDialog("interval"),
    dismiss: () => setDialog(null),
    dismissError: () => setError(null),
    confirm: () => update("quiet", { confirmed: true }),
    saveInterval: (intervalMinutes: number) => settings && update(settings.mode, { intervalMinutes })
  };
}
