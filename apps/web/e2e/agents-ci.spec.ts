import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * CI for any agent, the Agents page: create an agent, link the gateway client it uses, turn Record runs on, record a
 * run through the gateway with a run token (as `l2m agent record` does), see the run with its tool calls, save it as
 * golden and see the golden set; the Run in CI tab shows the commands. The suite signs in once and shares the browser
 * context. With E2E_SCREENSHOT_DIR set, each main view is captured in the light and the dark theme.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "ChangeThisPassword123!";
const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR;

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;
const stamp = Date.now();
const made: {
  serverId?: string;
  toolsetId?: string;
  toolsetSlug?: string;
  clientId?: string;
  clientName?: string;
  agentId?: string;
  agentName?: string;
  runId?: string;
  /** A second client, recorded from the MCP Clients page with one switch. */
  soloClientId?: string;
  soloClientName?: string;
} = {};
let rpcId = 1;
let sessionId: string | undefined;

async function shot(name: string): Promise<void> {
  if (!SHOT_DIR) return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    // Let the theme's colour transitions finish before the capture.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${theme}.png`, fullPage: false });
  }
}

function sidebarItem(label: string) {
  return page.locator("aside.app-sidebar").getByRole("button", { name: label, exact: true });
}

async function signIn(browser: Browser): Promise<void> {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  await expect
    .poll(async () => (await page.request.get(`${API_URL}/health`).catch(() => null))?.ok() ?? false, { timeout: 60_000 })
    .toBeTruthy();
  const login = await page.request.post("/api/auth/login", { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  expect(login.ok()).toBeTruthy();
  await page.addInitScript(() => window.localStorage.setItem("l2m:welcome-dismissed", "1"));
  await page.goto("/");
  await expect(page.locator("aside.app-sidebar")).toBeVisible({ timeout: 60_000 });
}

type RpcBody = { result?: { tools?: Array<{ name: string }>; isError?: boolean }; error?: { code: number; message: string } };

/** One JSON-RPC call to the gateway as the agent: the run token is its bearer. */
async function asAgent(request: APIRequestContext, token: string, method: string, params?: Record<string, unknown>): Promise<RpcBody> {
  const response = await request.post(`${API_URL}/mcp/${made.toolsetSlug}`, {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {})
    },
    data: { jsonrpc: "2.0", id: (rpcId += 1), method, ...(params ? { params } : {}) }
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  if (!sessionId) sessionId = response.headers()["mcp-session-id"];
  return (await response.json()) as RpcBody;
}

async function openAgents(): Promise<void> {
  await page.reload();
  await sidebarItem("Agents").click();
  await expect(page.getByRole("heading", { name: "Agents", level: 2 })).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  await signIn(browser);
  const request = page.request;
  made.clientName = `E2E agent client ${stamp}`;
  made.agentName = `E2E support bot ${stamp}`;
  const server = await request.post("/api/mcp/servers", { data: { name: `E2E agent tools ${stamp}`, adapterId: "mock-mcp", probeEnabled: false } });
  expect(server.ok()).toBeTruthy();
  made.serverId = ((await server.json()) as { server: { id: string } }).server.id;
  expect((await request.post(`/api/mcp/servers/${made.serverId}/probe`)).ok()).toBeTruthy();
  const toolset = await request.post("/api/mcp/toolsets", { data: { name: `E2E agent toolset ${stamp}`, projectId: "default", members: [{ kind: "server", serverId: made.serverId }] } });
  expect(toolset.ok()).toBeTruthy();
  const created = ((await toolset.json()) as { toolset: { id: string; slug: string } }).toolset;
  made.toolsetId = created.id;
  made.toolsetSlug = created.slug;
  const client = await request.post("/api/mcp/clients", { data: { name: made.clientName, toolsetIds: [made.toolsetId], role: "builder" } });
  expect(client.ok()).toBeTruthy();
  made.clientId = ((await client.json()) as { client: { id: string } }).client.id;
  made.soloClientName = `E2E solo client ${stamp}`;
  const solo = await request.post("/api/mcp/clients", { data: { name: made.soloClientName, toolsetIds: [made.toolsetId], role: "builder" } });
  expect(solo.ok()).toBeTruthy();
  made.soloClientId = ((await solo.json()) as { client: { id: string } }).client.id;
});

test.afterAll(async () => {
  const request = page.request;
  if (made.agentId) {
    const sets = (await (await request.get(`/api/agents/${made.agentId}/golden-sets`)).json()) as { items: Array<{ id: string }> };
    for (const set of sets.items ?? []) await request.delete(`/api/agent-golden-sets/${set.id}`);
    const golden = (await (await request.get(`/api/agents/${made.agentId}/golden-runs?limit=500`)).json()) as { items: Array<{ id: string }> };
    for (const item of golden.items ?? []) await request.delete(`/api/agent-golden-runs/${item.id}`);
    await request.delete(`/api/agents/${made.agentId}`);
  }
  const agents = (await (await request.get("/api/agents")).json()) as { items: Array<{ id: string; clients: Array<{ clientId: string }> }> };
  for (const agent of agents.items ?? []) if (agent.clients.some((link) => link.clientId === made.soloClientId)) await request.delete(`/api/agents/${agent.id}`);
  if (made.clientId) await request.post(`/api/mcp/clients/${made.clientId}/revoke`);
  if (made.soloClientId) await request.post(`/api/mcp/clients/${made.soloClientId}/revoke`);
  if (made.toolsetId) await request.delete(`/api/mcp/toolsets/${made.toolsetId}`);
  if (made.serverId) await request.delete(`/api/mcp/servers/${made.serverId}`);
  await context.close();
});

test("creates an agent from the Agents page", async () => {
  await openAgents();
  await page.getByRole("button", { name: "New agent" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New agent" });
  await dialog.getByLabel("Name").fill(made.agentName!);
  await dialog.getByLabel(/Description/).fill("Answers refund questions with the CRM tools.");
  await expect(dialog.getByLabel("Project")).toHaveValue("default");
  await shot("01-new-agent-dialog");
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("heading", { name: made.agentName! })).toBeVisible();
  const agents = (await (await page.request.get("/api/agents")).json()) as { items: Array<{ id: string; name: string }> };
  made.agentId = agents.items.find((agent) => agent.name === made.agentName)?.id;
  expect(made.agentId).toBeTruthy();
  // A new agent opens on its clients, with nothing linked yet.
  await expect(page.getByRole("tab", { name: "Clients" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("No client linked yet. Pick one below.")).toBeVisible();
});

test("links the gateway client and turns Record runs on", async () => {
  const picker = page.getByRole("combobox", { name: "Link a client" });
  await picker.selectOption({ label: made.clientName! });
  await shot("02-clients-picker");
  await page.getByRole("button", { name: "Link", exact: true }).click();
  const linked = page.getByRole("list", { name: "Linked clients" });
  await expect(linked.getByText(made.clientName!)).toBeVisible();
  const toggle = linked.getByRole("switch", { name: "Record runs" });
  await expect(toggle).not.toBeChecked();
  await expect(linked.getByText(/Runs from l2m agent record are always recorded/)).toBeVisible();
  await linked.locator("label.agents-switch").click();
  await expect(toggle).toBeChecked();
  await expect
    .poll(async () => ((await (await page.request.get(`/api/agents/${made.agentId}`)).json()) as { clients: Array<{ recordRuns: boolean }> }).clients[0]?.recordRuns)
    .toBe(true);
  await shot("03-clients-linked");
});

test("records a run through the gateway and shows it with its tool calls", async () => {
  // What `l2m agent record` does: start a run, let the agent call its tools with the run token, end the run.
  const request = page.request;
  const started = await request.post(`/api/agents/${made.agentId}/runs`, { data: { input: { task: "Refund order 7" }, label: "e2e" } });
  expect(started.status()).toBe(201);
  const { run, token } = (await started.json()) as { run: { id: string }; token: string };
  made.runId = run.id;
  await asAgent(request, token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e-agent", version: "1" } });
  const tool = (await asAgent(request, token, "tools/list")).result!.tools!.map((entry) => entry.name).find((name) => name.endsWith("__calculator"));
  expect(tool).toBeTruthy();
  expect((await asAgent(request, token, "tools/call", { name: tool, arguments: { expression: "6*7" } })).result?.isError).toBeFalsy();
  const ended = await request.post(`/api/agent-runs/${run.id}/end`, { data: { exitCode: 0, output: { answer: "Refunded order 7." } } });
  expect(ended.ok()).toBeTruthy();
  await expect.poll(async () => ((await (await request.get(`/api/agent-runs/${run.id}`)).json()) as { cassetteId: string | null }).cassetteId).toBeTruthy();

  await openAgents();
  await page.getByRole("tab", { name: "Runs" }).click();
  const row = page.getByRole("row").filter({ hasText: run.id });
  await expect(row).toContainText("success");
  await row.getByRole("button", { name: run.id }).click();
  const timeline = page.getByRole("list", { name: "Tool calls in order" });
  await expect(timeline.getByRole("listitem")).toHaveCount(1);
  await expect(timeline).toContainText("calculator");
  await expect(page.getByLabel("Run input")).toContainText("Refund order 7");
  await expect(page.getByLabel("Run output")).toContainText("Refunded order 7.");
  await page.getByRole("combobox", { name: "Kind" }).selectOption("record");
  await expect(row).toBeVisible();
  await shot("04-runs");
});

test("saves the run as golden and shows the golden set", async () => {
  const row = page.getByRole("row").filter({ hasText: made.runId! });
  await row.getByRole("button", { name: "Save as golden" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved as a golden run" })).toBeVisible();
  await expect(row.getByText("golden", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Golden sets" }).click();
  const cases = page.getByRole("list", { name: "Cases" });
  await expect(cases.getByRole("listitem")).toHaveCount(1);
  await expect(cases).toContainText("calculator");
  await expect(page.getByText(/No replay jobs yet/)).toBeVisible();
  await shot("05-golden-set");
});

test("shows the commands to run this in CI, with no secret", async () => {
  await page.getByRole("tab", { name: "Run in CI" }).click();
  const origin = new URL(page.url()).origin;
  await expect(page.getByLabel("Download the CLI", { exact: true })).toHaveText(`curl -fsSLO ${origin}/cli/l2m.mjs`);
  await expect(page.getByLabel("Record a run", { exact: true })).toHaveText(`node l2m.mjs agent record --agent ${made.agentId} --input task.json -- <your agent command>`);
  await expect(page.getByLabel("Write the task", { exact: true })).toHaveText(`echo '{"task": "Describe the task for your agent here"}' > task.json`);
  await expect(page.getByLabel("Replay the golden set", { exact: true })).toContainText("node l2m.mjs agent replay --set ");
  await expect(page.getByLabel("Replay the golden set", { exact: true })).not.toContainText("<golden set id>");
  await expect(page.getByLabel("How to run this in CI")).not.toContainText("l2m_run_");
  await shot("06-run-in-ci");
});

test("records a client's runs with one switch on the MCP Clients page", async () => {
  await page.locator("aside.app-sidebar").getByRole("button", { name: "Clients", exact: true }).click();
  const row = page.locator("li.mcp-rule", { hasText: made.soloClientName! });
  const toggle = row.getByRole("switch", { name: "Record runs" });
  await expect(toggle).not.toBeChecked();
  await row.locator("label.agents-switch").click();
  await expect(row.getByRole("status")).toHaveText(`Created the agent "${made.soloClientName}". Its runs show on the Agents page.`);
  await expect(toggle).toBeChecked();
  await expect(row.getByText(/^Agent:/)).toContainText(made.soloClientName!);
  await row.scrollIntoViewIfNeeded();
  await shot("07-clients-page-switch");
  // The agent it made is on the Agents page, with the client linked and Record runs on.
  const agents = (await (await page.request.get("/api/agents")).json()) as { items: Array<{ name: string; projectId: string; clients: Array<{ clientId: string; recordRuns: boolean }> }> };
  const made7 = agents.items.find((agent) => agent.clients.some((link) => link.clientId === made.soloClientId));
  expect(made7).toMatchObject({ name: made.soloClientName, projectId: "default", clients: [{ clientId: made.soloClientId, recordRuns: true }] });
  // Off keeps the agent and only stops recording.
  await row.locator("label.agents-switch").click();
  await expect(toggle).not.toBeChecked();
  await expect(row.getByText(/^Agent:/)).toContainText(made.soloClientName!);
});
