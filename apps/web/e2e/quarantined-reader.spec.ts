import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * The Quarantined Reader in the editor: an admin defines closed fields, switches on "Output counts as the user's",
 * saves (the server binds it to the fields), runs the workflow with the built-in Echo model (no prefix, so the
 * document is the answer) and sees the typed fields; then an open field shows why the output stays outside content.
 * Everything it makes is removed at the end.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "ChangeThisPassword123!";
const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR ?? path.join("test-results", "quarantined-reader");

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

test.describe("quarantined reader", () => {
  test.setTimeout(180_000);

  test("an admin allows a closed reader; the run outputs only the typed fields; an open field keeps it outside content", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openStudio(page);
    const stamp = Date.now();
    const workflowId = `wf-e2e-reader-${stamp}`;
    try {
      const created = await page.request.post("/api/workflows", {
        data: {
          id: workflowId,
          name: `E2E Reader ${stamp}`,
          schemaVersion: "1.0.0",
          workflowVersion: 1,
          nodes: [
            { id: "hook", type: "webhook_input", name: "Ticket hook", position: { x: 80, y: 180 }, config: { path: `e2e-reader-${stamp}`, method: "POST" } },
            {
              id: "reader",
              type: "quarantined_reader",
              name: "Ticket reader",
              position: { x: 380, y: 180 },
              config: {
                inputKey: "user_prompt",
                instructions: "Triage the support ticket.",
                fields: [
                  { name: "category", type: "choice", options: ["billing", "shipping", "other"], required: true },
                  { name: "urgent", type: "yes_no", required: true }
                ],
                maxRetries: 0,
                provider: { providerId: "echo", model: "echo", prefix: "" }
              }
            },
            { id: "out", type: "output", name: "Output", position: { x: 680, y: 180 }, config: { responseTemplate: "{{fields.category}}", outputKey: "result" } }
          ],
          edges: [
            { id: "e1", source: "hook", target: "reader" },
            { id: "e2", source: "reader", target: "out" }
          ]
        }
      });
      expect(created.ok()).toBeTruthy();
      await page.reload();
      await page.getByLabel("Workflow", { exact: true }).selectOption(workflowId);
      await sidebarItem(page, "Editor").click();

      await page.locator(".react-flow__node").filter({ hasText: "Ticket reader" }).first().dblclick();
      const inspector = page.getByRole("dialog", { name: /^Inspect / });
      const status = inspector.getByTestId("reader-status");
      await expect(status).toHaveText(/Every field is closed/);
      await inspector.getByTestId("reader-fields").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, "01-reader-fields.png") });

      const trust = inspector.getByTestId("reader-trust-field");
      await expect(trust.getByTestId("reader-trust-state")).toHaveText("Off.");
      await trust.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, "02-reader-off.png") });
      // The admin allows it on the server, for the fields as saved.
      await trust.getByRole("button", { name: "Allow for these fields" }).click();
      await expect(trust.getByTestId("reader-trust-state")).toHaveText("On for these fields.");
      await expect(status).toHaveText(/an admin allowed it for these fields/);
      await expect
        .poll(async () => {
          const saved = (await (await page.request.get(`/api/workflows/${workflowId}`)).json()) as { nodes: Array<{ id: string; config: Record<string, unknown> }> };
          const reader = saved.nodes.find((node) => node.id === "reader")?.config ?? {};
          return [reader.readerOutputTrust, typeof (reader.readerOutputTrustFor as { schemaHash?: unknown } | undefined)?.schemaHash];
        }, { timeout: 30_000 })
        .toEqual(["user", "string"]);
      await inspector.getByRole("button", { name: "Save changes" }).click();
      // An editor save keeps it.
      const hud = page.getByRole("banner");
      await hud.getByRole("button", { name: "Save", exact: true }).click();

      // A run: the document is a valid answer, so Echo's answer passes; the output holds only the fields.
      const run = await page.request.post(`/webhook/e2e-reader-${stamp}`, { data: { user_prompt: JSON.stringify({ category: "shipping", urgent: true }) } });
      expect(run.status()).toBeLessThan(300);
      expect(JSON.stringify(await run.json())).toContain("shipping");

      // Reopened after the save: still on.
      await page.locator(".react-flow__node").filter({ hasText: "Ticket reader" }).first().dblclick();
      await expect(inspector.getByTestId("reader-status")).toHaveText(/an admin allowed it for these fields/);
      await inspector.getByTestId("reader-status").scrollIntoViewIfNeeded();
      await inspector.getByTestId("reader-trust-field").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, "03-reader-active.png") });

      // An open field: the status names it.
      await inspector.getByRole("button", { name: "Add field" }).click();
      await inspector.getByLabel("field_3 type").selectOption("text");
      await expect(inspector.getByTestId("reader-status")).toHaveText(/Output stays outside content because of: field_3 \(text\)/);
      await inspector.getByTestId("reader-status").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOT_DIR, "04-reader-open-field.png") });
    } finally {
      await page.request.delete(`/api/workflows/${workflowId}`);
    }
  });
});
