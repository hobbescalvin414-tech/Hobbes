import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react(), {
      name: "production-renderer-network-boundary",
      apply: "build",
      transformIndexHtml(html) {
        return html.replace("connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*", "connect-src 'none'");
      }
    }]
  }
});
