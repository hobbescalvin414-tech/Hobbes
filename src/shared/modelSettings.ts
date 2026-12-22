import { z } from "zod";

export const providerIds = ["deepseek", "openai", "qwen", "doubao", "anthropic"] as const;
export type ModelProvider = typeof providerIds[number];
export const contextModeSchema = z.enum(["classic", "folding"]);
export type ContextMode = z.infer<typeof contextModeSchema>;
export const modelDraftSchema = z.object({
  contextMode: contextModeSchema.optional(),
  provider: z.enum(providerIds),
  baseURL: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().max(4096).optional(),
  authentication: z.enum(["api-key", "none"]).optional(),
  customEndpointConfirmed: z.boolean().optional()
}).strict();
export type ModelDraft = z.infer<typeof modelDraftSchema>;
export const saveModelSettingsSchema = modelDraftSchema.extend({ expectedRevision: z.number().int().nonnegative() });
export type SaveModelSettingsInput = z.infer<typeof saveModelSettingsSchema>;
export const modelTestSchema = modelDraftSchema.extend({
  requestId: z.string().min(1).max(100), expectedRevision: z.number().int().nonnegative(), confirmed: z.literal(true),
  saveOnSuccess: z.boolean().optional()
});
export type ModelTestInput = z.infer<typeof modelTestSchema>;
export const modelRequestSchema = z.object({ requestId: z.string().min(1).max(100) }).strict();
export const modelRevisionSchema = z.object({ expectedRevision: z.number().int().nonnegative() }).strict();
export type ModelOption = { id: string; label: string; supported: boolean };
export type ProviderOption = { id: ModelProvider; label: string; baseURL: string; models: ModelOption[] };
export type ModelSettingsView = {
  contextMode?: ContextMode;
  revision: number;
  provider: ModelProvider;
  baseURL: string;
  model: string;
  configured: boolean;
  authentication?: "api-key" | "none";
  customEndpointConfirmed?: boolean;
  keyHint: string;
  status: "unconfigured" | "unverified" | "ready" | "storage-error";
  message?: string;
  verifiedAt?: string;
  providers: ProviderOption[];
};
export type ModelTestResult = { ok: boolean; message: string; checkedAt: string; checks: string[]; settings?: ModelSettingsView };
export type ModelListResult = { models: ModelOption[]; message?: string };

export interface ModelSettingsApi {
  getModelSettings(): Promise<ModelSettingsView>;
  saveModelSettings(input: SaveModelSettingsInput): Promise<ModelSettingsView>;
  deleteModelKey(input: { expectedRevision: number }): Promise<ModelSettingsView>;
  listModels(input: ModelDraft): Promise<ModelListResult>;
  testModelSettings(input: ModelTestInput): Promise<ModelTestResult>;
  cancelModelTest(input: { requestId: string }): Promise<void>;
}
