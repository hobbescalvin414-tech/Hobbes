import { z, type ZodType } from "zod";
import type { JsonObject } from "../shared/json";

export type ParseResult<T> =
  | { success: true; data: T }
  | { success: false; issues: readonly { path: string; message: string }[] };

export interface Schema<T> {
  readonly version: string;
  parse(value: unknown): T;
  safeParse(value: unknown): ParseResult<T>;
  jsonSchema(): JsonObject;
}

export function defineSchema<T>(version: string, value: ZodType<T>): Schema<T> {
  return {
    version,
    parse(input) {
      return value.parse(input);
    },
    safeParse(input) {
      const result = value.safeParse(input);
      if (result.success) return result;
      return {
        success: false,
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message
        }))
      };
    },
    jsonSchema() {
      return z.toJSONSchema(value) as JsonObject;
    }
  };
}
