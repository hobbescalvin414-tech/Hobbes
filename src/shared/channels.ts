export const channels = {
  openProject: "project:open",
  saveDocument: "document:save",
  closeRequested: "window:close-requested",
  closeReady: "window:close-ready",
  addTag: "tag:add",
  deleteTag: "tag:delete",
  startStuck: "stuck:start",
  replyStuck: "stuck:reply",
  cancelStuck: "stuck:cancel",
  saveStuck: "stuck:save",
  discardStuck: "stuck:discard",
  stuckActivity: "stuck:activity",
  correctMemory: "memory:correct",
  forgetMemory: "memory:forget",
  clearMemory: "memory:clear",
  undoMemory: "memory:undo"
} as const;
