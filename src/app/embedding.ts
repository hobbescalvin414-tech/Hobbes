import { z } from "zod";
import { createHash } from "node:crypto";

export interface Embedding {
  model: string;
  label?: string;
  embed(texts: string[], signal: AbortSignal): Promise<number[][]>;
}

export function configuredEmbedding(): Embedding | undefined {
  const { HOBBES_EMBEDDING_URL: endpoint, HOBBES_EMBEDDING_KEY: key, HOBBES_EMBEDDING_MODEL: model } = process.env;
  return embeddingEndpoint(endpoint,model,key);
}

export function embeddingEndpoint(endpoint?:string,model?:string,key?:string): Embedding | undefined {
  if (!endpoint || !model || !URL.canParse(endpoint)) return;
  const url = new URL(endpoint);
  if (url.username || url.password || (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return;
  return {
    label: model + " · " + url.host,
    model: model + "/" + createHash("sha256").update(endpoint).digest("hex").slice(0, 16),
    async embed(texts, signal) {
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += 10) {
        const input = texts.slice(i, i + 10);
        const response = await fetch(url, {
          method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
          headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
          body: JSON.stringify({ model, input })
        });
        if (!response.ok) throw new Error("语义索引服务不可用 (" + response.status + ")");
        const rows = z.object({ data: z.array(z.object({
          index: z.number().int(), embedding: z.array(z.number().finite()).min(1)
        })).length(input.length) }).parse(await response.json()).data.sort((a,b) => a.index - b.index);
        for (const [n, row] of rows.entries()) {
          if (row.index !== n || (vectors.length && row.embedding.length !== vectors[0].length)) throw new Error("向量格式不一致");
          vectors.push(row.embedding);
        }
      }
      return vectors;
    }
  };
}
