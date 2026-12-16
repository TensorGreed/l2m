import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Per-document access for a knowledge base: an admin switches it on the Knowledge page, gives the existing source a
 * list, uploads an HR-only document and edits a list; a builder then sees only the documents open to them, and a
 * builder's upload has to say who may see it. No model is called (the Token embedder is local). Everything it makes
 * is removed at the end.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "ChangeThisPassword123!";
const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR ?? path.join("test-results", "knowledge-document-access");

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await expect
    .poll(async () => (await page.request.get(`${API_URL}/health`).catch(() => null))?.ok() ?? false, { timeout: 60_000 })
    .toBeTruthy();
  const login = await page.request.post("/api/auth/login", { data: { email, password } });
  expect(login.ok(), await login.text()).toBeTruthy();
  await page.addInitScript(() => window.localStorage.setItem("l2m:welcome-dismissed", "1"));
}

function sidebarItem(page: Page, label: string) {
  return page.locator("aside.app-sidebar").getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: label, exact: true });
}

test.describe("knowledge base document access", () => {
  test.setTimeout(180_000);

  test("an admin turns on per-document access, and a builder sees only their documents", async ({ page, browser, baseURL }) => {
    await page.context().route(/:11434(\/|$)/, async (route) => await route.abort());
    await signIn(page, ADMIN_EMAIL, ADMIN_PASSWORD);
    const stamp = Date.now();
    const name = `E2E Handbook ${stamp}`;
    const builderEmail = `kb-builder-${stamp}@example.com`;
    const builderPassword = "Builder-pass-123";
    const created = await page.request.post("/api/knowledge-bases", { data: { name, embedderId: "token-embedder", projectId: "default" } });
    expect(created.ok(), await created.text()).toBeTruthy();
    const kbId = ((await created.json()) as { knowledgeBase: { id: string } }).knowledgeBase.id;
    const registered = await page.request.post("/api/auth/register", { data: { email: builderEmail, password: builderPassword, role: "builder" } });
    expect(registered.ok(), await registered.text()).toBeTruthy();
    try {
      const ingest = await page.request.post(`/api/knowledge-bases/${kbId}/ingest`, { data: { sourceId: "holidays", documents: [{ content: "Holiday policy: everyone gets 25 days." }] } });
      expect(ingest.ok(), await ingest.text()).toBeTruthy();

      await page.goto("/");
      await sidebarItem(page, "Knowledge").click();
      await page.getByRole("button", { name: new RegExp(name) }).first().click({ timeout: 30_000 });
      const access = page.getByTestId("kb-document-access");
      await expect(access.getByLabel("Document access")).toHaveValue("everyone");
      await page.screenshot({ path: path.join(SHOT_DIR, "01-document-access-everyone.png"), fullPage: true });

      // Switching asks first, then says the existing source is hidden until it has a list.
      page.once("dialog", (dialog) => void dialog.accept());
      await access.getByLabel("Document access").selectOption("per_document");
      const warning = page.getByTestId("kb-sources-without-access");
      await expect(warning).toContainText("1 source has no access set");
      await page.screenshot({ path: path.join(SHOT_DIR, "02-sources-without-access.png"), fullPage: true });
      await warning.getByLabel("Add to access").selectOption("everyone");
      await warning.getByRole("button", { name: "Apply to 1 source" }).click();
      await expect(warning).toHaveCount(0);

      // An HR-only upload: the access list is required.
      const uploadSection = page.locator("section.kb-section").filter({ has: page.getByRole("heading", { name: "Upload a document" }) });
      await uploadSection.getByPlaceholder("auto-generated if empty").fill("salaries");
      await uploadSection.getByPlaceholder("Paste text, markdown, HTML, CSV, or JSON here…").fill("Salary bands for HR only: band A is secret.");
      await expect(uploadSection.getByRole("button", { name: "Upload & ingest" })).toBeDisabled();
      await uploadSection.getByLabel("Group name").fill("hr");
      await uploadSection.getByRole("button", { name: "Add group" }).click();
      await page.screenshot({ path: path.join(SHOT_DIR, "03-upload-with-access.png"), fullPage: true });
      await uploadSection.getByRole("button", { name: "Upload & ingest" }).click();
      await expect(page.locator(".kb-success")).toContainText("under source salaries", { timeout: 30_000 });

      // The sources table shows each list, and an admin edits one.
      const salariesRow = page.locator("table.kb-table tr").filter({ hasText: "salaries" });
      await expect(salariesRow).toContainText("Group: hr");
      await salariesRow.getByRole("button", { name: "Edit access for salaries" }).click();
      await salariesRow.getByLabel("Group name").fill("payroll");
      await salariesRow.getByRole("button", { name: "Add group" }).click();
      await page.screenshot({ path: path.join(SHOT_DIR, "04-edit-source-access.png"), fullPage: true });
      await salariesRow.getByRole("button", { name: "Save access" }).click();
      await expect(page.locator("table.kb-table tr").filter({ hasText: "salaries" })).toContainText("Group: hr, Group: payroll");

      // The builder sees only the document open to everyone, and is told why.
      const builderContext = await browser.newContext({ baseURL });
      const builderPage = await builderContext.newPage();
      try {
        await signIn(builderPage, builderEmail, builderPassword);
        await builderPage.goto("/");
        await sidebarItem(builderPage, "Knowledge").click();
        await builderPage.getByRole("button", { name: new RegExp(name) }).first().click({ timeout: 30_000 });
        await expect(builderPage.getByTestId("kb-document-access-note")).toBeVisible();
        const chunks = builderPage.locator(".kb-chunk-list").last();
        await expect(chunks).toContainText("Holiday policy");
        await expect(chunks).not.toContainText("Salary bands");
        await builderPage.screenshot({ path: path.join(SHOT_DIR, "05-builder-view.png"), fullPage: true });
        const search = await builderPage.request.post(`/api/knowledge-bases/${kbId}/search`, { data: { query: "salary bands", topK: 10 } });
        expect(await search.text()).not.toContain("Salary bands");
      } finally {
        await builderContext.close();
      }
    } finally {
      await page.request.delete(`/api/knowledge-bases/${kbId}`);
    }
  });
});
