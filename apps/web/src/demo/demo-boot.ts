import { loadRunInput, saveRunInput } from "../lib/run-input";
import { demoFixtures, type DemoFixtures } from "./fixtures";

/**
 * The editor's Run input of each recorded workflow starts as its recorded question, so Run replays the recording on
 * the first click instead of asking a question the demo has no answer for. Input a visitor typed is kept.
 */
export function presetRecordedRunInputs(
  runs: DemoFixtures["runs"],
  load: (workflowId: string) => { prompt: string; systemPrompt: string } = loadRunInput,
  save: (workflowId: string, input: { prompt: string; systemPrompt: string }) => void = saveRunInput
): string[] {
  const preset: string[] = [];
  for (const [workflowId, run] of Object.entries(runs)) {
    if (!run.frames.length || !run.prompt.trim()) continue;
    const current = load(workflowId);
    if (current.prompt.trim()) continue;
    save(workflowId, { prompt: run.prompt, systemPrompt: current.systemPrompt });
    preset.push(workflowId);
  }
  return preset;
}

// Runs before the studio boots. The tour introduces the demo, so the studio's
// own first-visit welcome stays closed.
try {
  if (!window.localStorage.getItem("l2m:welcome-dismissed")) window.localStorage.setItem("l2m:welcome-dismissed", "1");
} catch {
  // Blocked storage: the welcome shows as it would anywhere else.
}
presetRecordedRunInputs(demoFixtures.runs);
