import { webFrame } from "electron";

const preference = "hobbes.windowZoomPercent";
let percent = 100;
window.addEventListener("DOMContentLoaded", () => {
  try {
    const stored = Number(localStorage.getItem(preference));
    if (Number.isInteger(stored) && stored >= 60 && stored <= 200) {
      percent = stored;
      webFrame.setZoomFactor(percent / 100);
    }
  } catch { /* Keep the default zoom if storage is unavailable. */ }
}, { once: true });

function zoom(event: KeyboardEvent | WheelEvent, step: number) {
  event.preventDefault();
  event.stopPropagation();
  percent = step === 0 ? 100 : Math.min(200, Math.max(60, percent + step * 10));
  webFrame.setZoomFactor(percent / 100);
  try {
    localStorage.setItem(preference, String(percent));
  } catch { /* Keep zoom working for this session. */ }
}

window.addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
  if (["+", "="].includes(event.key) || event.code === "NumpadAdd") zoom(event, 1);
  else if (event.key === "-" || event.code === "NumpadSubtract") zoom(event, -1);
  else if (event.key === "0" || event.code === "Numpad0") zoom(event, 0);
}, true);

window.addEventListener("wheel", (event) => {
  if (!event.ctrlKey || event.altKey || !event.deltaY) return;
  zoom(event, -Math.sign(event.deltaY));
}, { capture: true, passive: false });
