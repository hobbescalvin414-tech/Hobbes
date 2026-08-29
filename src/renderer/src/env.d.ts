import type { HobbesApi } from "../../shared/ipc";

declare global {
  interface Window {
    hobbes: HobbesApi;
  }
}

export {};
