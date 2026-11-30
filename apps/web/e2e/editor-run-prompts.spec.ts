import { expect, test, type Page } from "@playwright/test";

/**
 * The editor's Run sends only what was typed into its Run input (next to Run), and only to workflows that read it:
 * there is no built-in sample prompt or system prompt. A workflow with no model, agent, prompt node or {{user_prompt}}
 * shows no Run input and gets neither; one that names {{user_prompt}} gets the typed prompt.
 * Everything it makes is removed at the end.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "ChangeThisPassword123!";
const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";

function sidebarItem(page: Page, label: string) {
  return page.locator("aside.app-sidebar").getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: label, exact: true });
}

async function openStudio(page: Page): Promise<void> {
  await expect
    .poll(async () => (await page.request.get(`${API_URL}/health`).catch(() => null))?.ok() ?? false, { timeout: 60_000 })
    .toBeTruthy();
  const login = await page.request.post("/api/auth/login", { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  expect(login.ok()).toBeTruthy();
  await page.addInitScript(() => window.localStorage.setItem("l2m:welcome-dismissed", "1"));
  await page.goto("/");
  await expect(page.locator("aside.app-sidebar")).toBeVisible({ timeout: 60_000 });
}

function workflow(id: string, note: string) {
  return {
    id,
    name: `E2E Run prompts ${id}`,
    schemaVersion: "1.0.0",
    workflowVersion: 1,
    nodes: [
      { id: "note", type: "set_node", name: "Note", position: { x: 100, y: 180 }, config: { assignments: [{ key: "copy", valueTemplate: note }] } },
      { id: "out", type: "output", name: "Output", position: { x: 400, y: 180 }, config: {} }
    ],
    edges: [{ id: "e1", source: "note", target: "out" }]
  };
}

async function openInEditor(page: Page, workflowId: string): Promise<void> {
  await page.reload();
  await page.getByLabel("Workflow", { exact: true }).selectOption(workflowId);
  await sidebarItem(page, "Editor").click();
  await expect(page.locator(".react-flow__node").filter({ hasText: "Note" }).first()).toBeVisible();
}

async function runFromEditor(page: Page, workflowId: string, input?: string): Promise<Record<string, unknown>> {
  await openInEditor(page, workflowId);
  const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().includes(`/api/workflows/${workflowId}/execute`));
  if (input === undefined) {
    await page.getByRole("banner").getByRole("button", { name: "Run workflow" }).click();
  } else {
    await page.getByTestId("run-input-toggle").click();
    await page.getByTestId("run-input-prompt").fill(input);
    await page.getByTestId("run-input-run").click();
  }
  const body = (await sent).postDataJSON() as Record<string, unknown>;
  await expect(page.locator(".react-flow__node").filter({ hasText: "Output" }).first().getByTestId("node-run-preview")).toContainText("success", { timeout: 60_000 });
  return body;
}

test.describe("editor run prompts", () => {
  test.setTimeout(120_000);

  test("sends no prompt to a workflow that does not read one, and keeps it for one that does", async ({ page }) => {
    await openStudio(page);
    const stamp = Date.now();
    const plain = `wf-e2e-noprompt-${stamp}`;
    const reads = `wf-e2e-prompt-${stamp}`;
    try {
      expect((await page.request.post("/api/workflows", { data: workflow(plain, "fixed text") })).ok()).toBeTruthy();
      expect((await page.request.post("/api/workflows", { data: workflow(reads, "You asked: {{user_prompt}}") })).ok()).toBeTruthy();

      await openInEditor(page, plain);
      await expect(page.getByTestId("run-input-toggle")).toHaveCount(0);
      const plainBody = await runFromEditor(page, plain);
      expect(plainBody).not.toHaveProperty("user_prompt");
      expect(plainBody).not.toHaveProperty("system_prompt");
      const plainRun = (await (await page.request.get(`/api/executions?workflowId=${plain}&page=1&pageSize=1`)).json()) as { items?: Array<{ id: string }> };
      if (plainRun.items?.[0]) {
        const detail = await (await page.request.get(`/api/executions/${plainRun.items[0].id}`)).text();
        expect(detail).not.toContain("America/Toronto");
      }

      // Nothing typed yet: nothing is sent (no hidden sample prompt).
      const emptyBody = await runFromEditor(page, reads);
      expect(emptyBody).not.toHaveProperty("user_prompt");
      expect(emptyBody).not.toHaveProperty("system_prompt");
      // Typed into the Run input: sent, and remembered for this workflow.
      const readsBody = await runFromEditor(page, reads, "What is MCP?");
      expect(readsBody.user_prompt).toBe("What is MCP?");
      expect(readsBody).not.toHaveProperty("system_prompt");
      await openInEditor(page, reads);
      await expect(page.getByTestId("run-input-toggle")).toContainText("What is MCP?");
    } finally {
      await page.request.delete(`/api/workflows/${plain}`);
      await page.request.delete(`/api/workflows/${reads}`);
    }
  });

  // A webhook or MCP trigger brings nothing to an editor Run: Run opens the Input instead of running on an empty payload.
  test("asks for the input on Run when the workflow's trigger is a webhook or MCP tool", async ({ page }) => {
    await openStudio(page);
    const stamp = Date.now();
    const echo = { id: "llm", type: "llm_call", name: "Echo model", position: { x: 400, y: 380 }, config: { provider: { providerId: "echo", model: "demo" } } };
    const output = { id: "out", type: "output", name: "Output", position: { x: 700, y: 180 }, config: { responseTemplate: "{{answer}}", outputKey: "result" } };
    const edges = [
      { id: "e1", source: "trigger", target: "agent" },
      { id: "e2", source: "agent", target: "out" },
      { id: "e3", source: "agent", sourceHandle: "chat_model", target: "llm" }
    ];
    const flows = [
      {
        id: `wf-e2e-webhook-ask-${stamp}`,
        trigger: { id: "trigger", type: "webhook_input", name: "Webhook", position: { x: 100, y: 180 }, config: { path: `e2e-ask-${stamp}`, method: "POST", passThroughFields: ["user_prompt"] } },
        template: "{{user_prompt}}"
      },
      {
        id: `wf-e2e-mcp-ask-${stamp}`,
        trigger: {
          id: "trigger",
          type: "mcp_server_trigger",
          name: "Expose as MCP Tool",
          position: { x: 100, y: 180 },
          config: { path: `e2e-ask-${stamp}`, toolName: "answer_question", toolDescription: "Answer a question.", inputSchema: { type: "object", properties: { question: { type: "string" } } }, authMode: "public" }
        },
        template: "{{question}}"
      }
    ];
    try {
      for (const flow of flows) {
        const created = await page.request.post("/api/workflows", {
          data: {
            id: flow.id,
            name: `E2E Run asks ${flow.id}`,
            schemaVersion: "1.0.0",
            workflowVersion: 1,
            nodes: [
              flow.trigger,
              { id: "agent", type: "agent_orchestrator", name: "Agent", position: { x: 400, y: 180 }, config: { systemPromptTemplate: "Answer briefly.", userPromptTemplate: flow.template, maxIterations: 2 } },
              echo,
              output
            ],
            edges
          }
        });
        expect(created.ok(), await created.text()).toBeTruthy();

        await page.reload();
        await page.getByLabel("Workflow", { exact: true }).selectOption(flow.id);
        await sidebarItem(page, "Editor").click();
        await expect(page.locator(".react-flow__node").filter({ hasText: "Agent" }).first()).toBeVisible();

        let executed = false;
        const onRequest = (request: { method(): string; url(): string }) => {
          if (request.method() === "POST" && request.url().includes(`/api/workflows/${flow.id}/execute`)) executed = true;
        };
        page.on("request", onRequest);
        await page.getByRole("banner").getByRole("button", { name: "Run workflow" }).click();
        const popover = page.getByTestId("run-input-popover");
        await expect(popover).toBeVisible();
        await expect(popover).toContainText("This workflow works on a prompt");
        await page.waitForTimeout(500);
        expect(executed, flow.id).toBe(false);
        page.off("request", onRequest);

        const sent = page.waitForRequest((request) => request.method() === "POST" && request.url().includes(`/api/workflows/${flow.id}/execute`));
        await page.getByTestId("run-input-prompt").fill("What is MCP?");
        await page.getByTestId("run-input-run").click();
        expect(((await sent).postDataJSON() as Record<string, unknown>).user_prompt).toBe("What is MCP?");
        await expect(page.locator(".react-flow__node").filter({ hasText: "Output" }).first().getByTestId("node-run-preview")).toContainText("success", { timeout: 60_000 });
      }
    } finally {
      for (const flow of flows) await page.request.delete(`/api/workflows/${flow.id}`);
    }
  });
});
