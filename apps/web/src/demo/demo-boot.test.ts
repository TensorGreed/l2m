import { describe, expect, it } from "vitest";
import { presetRecordedRunInputs } from "./demo-boot";
import { demoFixtures } from "./fixtures";
import { loadRunInput, saveRunInput } from "../lib/run-input";

describe("the demo's Run input", () => {
  it("starts as each recorded workflow's recorded question, and keeps what a visitor typed", () => {
    const stored = new Map<string, { prompt: string; systemPrompt: string }>([["wf-demo-research-swarm", { prompt: "my own question", systemPrompt: "" }]]);
    const preset = presetRecordedRunInputs(
      demoFixtures.runs,
      (id) => stored.get(id) ?? { prompt: "", systemPrompt: "" },
      (id, input) => void stored.set(id, input)
    );
    expect(preset).toContain("wf-demo-support-agent");
    expect(preset).toContain("wf-mcp-agent-quickstart");
    expect(preset).not.toContain("wf-demo-research-swarm");
    expect(stored.get("wf-demo-support-agent")!.prompt).toBe(demoFixtures.runs["wf-demo-support-agent"]!.prompt);
    expect(stored.get("wf-demo-research-swarm")!.prompt).toBe("my own question");
  });

  it("is preset when the demo boots, in the storage the editor reads", () => {
    // Importing demo-boot ran the preset against this test's localStorage.
    expect(loadRunInput("wf-demo-support-agent").prompt).toMatch(/^A customer on the Team plan has 49 seats/);
    saveRunInput("wf-demo-support-agent", { prompt: "", systemPrompt: "" });
  });
});
