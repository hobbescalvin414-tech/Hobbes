export type EditorPreferences = {
  font: "serif" | "system";
  fontSize: "small" | "standard" | "large";
  lineHeight: "compact" | "comfortable" | "loose";
  width: "narrow" | "standard" | "wide";
};

export const defaultEditorPreferences = (): EditorPreferences => ({
  font: "serif",
  fontSize: "standard",
  lineHeight: "comfortable",
  width: "standard"
});
