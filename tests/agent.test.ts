import { describe, expect, it } from "vitest";
import { AgentCore } from "../src/agent/AgentCore";
import { MockModel } from "../src/agent/mockModel";
import { stuckProfile } from "../src/agent/stuckProfile";
import { createTools } from "../src/agent/tools";
import { ToolRegistry } from "../src/agent/ToolRegistry";
import { MemoryStore } from "../src/storage/MemoryStore";

describe("AgentCore", () => {
  it("uses only the Stuck task read tools before returning a question", async () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const agent = new AgentCore(new MockModel(), createTools());
    const result = await agent.run(
      stuckProfile,
      { stage: "start" },
      {
        store,
        document,
        anchor: {
          documentId: document.id,
          revision: document.revision,
          from: 1,
          to: 5,
          quote: "从这里开始"
        }
      }
    );

    expect(result.steps).toBe(2);
    expect(result.tools).toEqual(["readSelection", "readNearbyText", "readAuthorNotes"]);
    expect(result.output.question).toContain("最需要确定");
    expect(stuckProfile.permissions.writeDocument).toBe(false);
  });

  it("enforces tool permissions in addition to the allowlist", () => {
    const store = new MemoryStore();
    const document = store.openProject().documents[0];
    const tools = new ToolRegistry();
    tools.add({ name: "write", permission: "writeDocument", run: () => null });

    expect(() =>
      tools.run(
        { id: "write-1", name: "write", input: null },
        ["write"],
        { readDocument: true, writeDocument: false },
        {
          store,
          document,
          anchor: { documentId: document.id, revision: 1, from: 1, to: 2, quote: "从" }
        }
      )
    ).toThrow("Tool permission is not allowed");
  });
});
