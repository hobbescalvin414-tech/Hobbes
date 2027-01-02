/* global WheelEvent, window, localStorage, setTimeout, document, HTMLTextAreaElement, Event, KeyboardEvent */
// Run with node tests/chatSmoke.mjs after building. Only the model adapter is replaced.
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
const require = createRequire(import.meta.url);
const root = mkdtempSync(resolve("out", "chat-smoke-"));
const entry = join(root, "main.cjs");
const bundle = readFileSync(resolve("out/main/index.js"), "utf8");
const fake = {
  id: "local",
  model: "fixture",
  capabilities() {
    return { contextWindow: 64000, maxOutputTokens: 2000 };
  },
  async countTokens(r) {
    return { inputTokens: JSON.stringify(r).length };
  },
  async *stream(r) {
    yield { type: "response-start" };
    const index = 0;
    if (
      r.messages.at(-1).role !== "tool" &&
      JSON.stringify(r.messages).includes("明确附件") &&
      r.messages.at(-1).content[0].text.includes("谈谈这一处")
    ) {
      yield { type: "block-start", block: "tool-call", index };
      yield { type: "tool-call-start", toolName: "propose_annotation", callId: "note", index };
      yield { type: "tool-arguments-delta", index, raw: JSON.stringify({ text: "保留这处留白" }) };
      yield { type: "block-end", index };
      yield { type: "response-end", finishReason: "tool_calls" };
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
    yield { type: "block-start", block: "text", index };
    for (const text of ["> 隔离引文\n\n", "隔离回复"]) {
      yield { type: "text-delta", text, index };
      await new Promise((r) => setTimeout(r, 80));
    }
    yield { type: "block-end", index };
    yield { type: "response-end", finishReason: "stop" };
  }
};
async function exercise(restart) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const get = (s) => document.querySelector(s);
  const button = (s) =>
    [...document.querySelectorAll("button")].find(
      (b) => b.getClientRects().length && (b.textContent === s || b.getAttribute("aria-label") === s) && !b.disabled
    );
  async function until(test, label) {
    for (let i = 0; i < 150; i++) {
      if (test()) return;
      await wait(70);
    }
    throw Error(label + " " + document.body.innerText.slice(-550));
  }
  async function click(s) {
    await until(() => button(s), s);
    button(s).click();
    await wait(120);
  }
  let lastCaption;
  async function ask(text) {
    const box = get(".chat-panel textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await click("发送");
    const tiger = () => get(".chat-activity.is-live .chat-tiger");
    await until(tiger, "live tiger");
    const motion = tiger();
    if (!motion.matches(".tiger-dance, svg")) throw Error("missing motion");
    if (motion.matches(".tiger-dance") && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
      const url = window.getComputedStyle(motion).backgroundImage.split('"')[1];
      const image = new window.Image();
      image.src = url;
      await image.decode();
    }
    if (!get(".is-live .chat-caption").textContent.startsWith("Hobbes 正在")) throw Error("missing Hobbes activity");
    const caption = get(".is-live .chat-caption").textContent;
    if (caption === lastCaption) throw Error("activity caption did not vary across turns");
    lastCaption = caption;
    await wait(60);
    if (tiger() !== motion) throw Error("motion restarted");
    if (get(".is-live .chat-caption")?.textContent !== caption) throw Error("unstable caption");
    if (get(".chat-panel").innerText.includes("正在阅读")) throw Error("duplicate status");
    await until(() => get(".chat-markdown blockquote") && !button("停止"), "markdown");
    const quote = get(".chat-markdown blockquote");
    if (quote.textContent.trim() !== "隔离引文" || quote.nextElementSibling?.textContent !== "隔离回复")
      throw Error("commentary inside quotation");
  }
  const key = (key) => document.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true }));
  if (!restart) localStorage.setItem("testRatio", String(window.devicePixelRatio));
  const atZoom = (factor) => Math.abs(window.devicePixelRatio / Number(localStorage.getItem("testRatio")) - factor) < 0.005;
  if (restart) {
    await until(() => atZoom(1.1), "restore zoom");
    key("0");
    await until(() => atZoom(1), "reset zoom");
  } else {
    key("+");
    await until(() => atZoom(1.1), "zoom in");
    key("-");
    await until(() => atZoom(1), "zoom out");
    await click("新建全文");
  }
  await until(() => get(".manuscript"), "editor");
  if (!restart) {
    get(".manuscript").focus();
    document.execCommand("insertText", false, "她把信收进口袋");
    await wait(700);
    document.execCommand("selectAll");
    await wait(240);
  }
  if (!get('[title="功能侧边栏"]').matches('[aria-expanded="true"]')) get('[title="功能侧边栏"]').click();
  await click("和 Hobbes 聊聊");
  if (!restart) {
    await click("附上选段");
    await ask("谈谈这一处");
    const activity = get(".chat-activity details");
    if (!activity || activity.open || get(".chat-activity.is-live")) throw Error("activity not settled");
    activity.querySelector("summary").click();
    await until(() => activity.innerText.includes("拟批注"), "activity history");
    activity.querySelector("summary").click();
    await click("定位");
    await click("采用");
    await until(() => document.body.innerText.includes("已采用批注"), "adopted");
    await click("引用");
    await ask("接着说");
    await until(() => document.querySelectorAll(".chat-markdown blockquote").length === 2, "second reply");
  } else {
    await until(() => document.querySelectorAll(".chat-markdown blockquote").length === 2, "restored");
    const box = get(".chat-panel textarea");
    const keys = (target, key, code, ctrlKey = false) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey, bubbles: true, cancelable: true }));
    if (get(".chat-find")) throw Error("search open");
    keys(box, "f", "KeyF", true);
    await until(() => get(".chat-find input"), "search");
    keys(get(".chat-find input"), "Escape", "Escape");
    await until(() => !get(".chat-find") && get(".chat-panel"), "escape");
    await click("删除本轮");
    await click("确认删除");
    get(".chat-menu summary").click();
    await click("清空对话");
    await click("确认删除");
    await until(() => !get(".chat-turns article"), "cleared");
    if (!get(".manuscript").innerText.includes("她把信收进口袋")) throw Error("editor changed");
  }
  if (!restart) {
    get(".chat-panel textarea").dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true }));
    await until(() => atZoom(1.1), "wheel zoom");
  }
  return restart ? "restart delete clear passed" : "send selection annotation reference passed";
}
try {
  const body = bundle.replaceAll("() => modelSettings.provider()", "() => globalThis.fixture");
  if (body === bundle) throw Error("fixture missing");
  for (const restart of [false, true]) {
    const script = "(" + exercise.toString() + ")(" + restart + ")";
    writeFileSync(
      entry,
      `
      const appTest=require('electron').app;
      appTest.setPath("userData",${JSON.stringify(root)});
      globalThis.fixture={id:"local",model:"fixture",${fake.capabilities},${fake.countTokens},${fake.stream}};
      appTest.once("browser-window-created",(_,w)=>{
        w.webContents.once('did-finish-load',async()=>{
          try{ console.log(await w.webContents.executeJavaScript(${JSON.stringify(script)},true)); appTest.exit(0); }
          catch(e){console.error(e);appTest.exit(1);}
        });
      });
      ${body}`
    );
    const result = spawnSync(require("electron"), ["--user-data-dir=" + root, entry], {
      stdio: "inherit",
      timeout: 45000,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RENDERER_URL: "", ELECTRON_RUN_AS_NODE: undefined, DEEPSEEK_API_KEY: "" }
    });
    if (result.status !== 0) throw Error("isolated smoke failed " + result.status);
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
