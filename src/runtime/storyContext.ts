import { graphReadGrant } from "./graphTools";
import type { ToolGrant } from "./types";

export const storyReadGrants: ToolGrant[] = [
  graphReadGrant,
  { toolName: "read_reader_notes", access: ["reader:read"], allowedEffects: ["none"] }
];

export const storyInstructions = {
  id: "story",
  text: "可按需查阅人物关系图、情节图和模拟读者笔记。图是你整理的理解。留意笔记的阅读进度和此后改动，分清作者意图、正文效果与一位读者的感受。"
};
