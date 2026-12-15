import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * v83 — MCP gateway workload identity in the studio: an admin adds a trusted issuer (a local key set served by this
 * spec; no real identity provider), maps a subject to a client under Identity, the client calls /mcp/<toolset> with a
 * short-lived token from that issuer, and the client token is turned off. The token sign-in needs the API started with
 * MCP_GATEWAY_PUBLIC_URL (token audiences are checked against it); without it that test is skipped.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "ChangeThisPassword123!";
const API_URL = process.env.E2E_API_URL ?? "http://localhost:4000";
const SHOT_DIR = process.env.E2E_SCREENSHOT_DIR;

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;
let idp: Server;
let issuerUrl = "";
let gatewayBaseUrl: string | null = null;
const stamp = Date.now();
const subject = `system:serviceaccount:agents:e2e-${stamp}`;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const made: { toolsetId?: string; toolsetSlug?: string; clientId?: string; clientName?: string; token?: string; issuerId?: string } = {};

async function shot(name: string): Promise<void> {
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: false });
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/** An ES256 token from the local issuer. */
function issuerToken(claims: Record<string, unknown>, key: KeyObject = privateKey): string {
  const header = base64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "e2e-key" }));
  const body = base64url(JSON.stringify(claims));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${header}.${body}.${base64url(signature)}`;
}

async function initialize(token: string): Promise<number> {
  const response = await page.request.post(`${API_URL}/mcp/${made.toolsetSlug}`, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e-identity", version: "1" } } }
  });
  return response.status();
}

async function signIn(browser: Browser): Promise<void> {
  context = await browser.newContext();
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

test.beforeAll(async ({ browser }) => {
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "e2e-key", alg: "ES256", use: "sig" };
  idp = createServer((request, response) => {
    if (request.url === "/.well-known/openid-configuration") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ issuer: issuerUrl, jwks_uri: `${issuerUrl}/keys` }));
    } else if (request.url === "/keys") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ keys: [jwk] }));
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
  issuerUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

  await signIn(browser);
  const request = page.request;
  made.clientName = `E2E workload client ${stamp}`;
  const toolset = await request.post("/api/mcp/toolsets", { data: { name: `E2E workload toolset ${stamp}`, projectId: "default" } });
  expect(toolset.ok()).toBeTruthy();
  const created = ((await toolset.json()) as { toolset: { id: string; slug: string } }).toolset;
  made.toolsetId = created.id;
  made.toolsetSlug = created.slug;
  const client = await request.post("/api/mcp/clients", { data: { name: made.clientName, toolsetIds: [made.toolsetId], role: "viewer" } });
  expect(client.ok()).toBeTruthy();
  const issued = (await client.json()) as { client: { id: string }; token: string };
  made.clientId = issued.client.id;
  made.token = issued.token;
  gatewayBaseUrl = ((await (await request.get("/api/mcp/trusted-issuers")).json()) as { gatewayBaseUrl: string | null }).gatewayBaseUrl;
});

test.afterAll(async () => {
  const request = page.request;
  if (made.issuerId) await request.delete(`/api/mcp/trusted-issuers/${made.issuerId}?force=true`);
  if (made.clientId) await request.post(`/api/mcp/clients/${made.clientId}/revoke`);
  if (made.toolsetId) await request.delete(`/api/mcp/toolsets/${made.toolsetId}`);
  await context.close();
  await new Promise<void>((resolve) => idp.close(() => resolve()));
});

test("an admin adds a trusted issuer and tests its keys", async () => {
  await page.locator("aside.app-sidebar").getByRole("button", { name: "Clients", exact: true }).click();
  const section = page.getByRole("region", { name: "Trusted issuers" });
  await section.getByRole("button", { name: "+ Add issuer" }).click();
  const form = section.getByRole("form", { name: "Add trusted issuer" });
  await form.getByLabel("Issuer name").fill(`E2E cluster ${stamp}`);
  await form.getByLabel("Issuer URL").fill(issuerUrl);
  await form.getByRole("button", { name: "Add issuer" }).click();
  if (!gatewayBaseUrl) {
    // Without MCP_GATEWAY_PUBLIC_URL an issuer cannot be turned on.
    await expect(form.getByText(/MCP_GATEWAY_PUBLIC_URL/)).toBeVisible();
    await shot("00-trusted-issuer-needs-public-url");
    test.skip(true, "The API runs without MCP_GATEWAY_PUBLIC_URL");
  }
  const item = section.getByRole("list", { name: "Trusted issuer list" }).getByRole("listitem").filter({ hasText: `E2E cluster ${stamp}` });
  await expect(item).toBeVisible();
  await item.getByRole("button", { name: "Test" }).click();
  await expect(item.getByRole("status")).toHaveText(`1 signing key at ${issuerUrl}/keys`);
  await shot("01-trusted-issuers");
  const listed = (await (await page.request.get("/api/mcp/trusted-issuers")).json()) as { issuers: Array<{ id: string; issuer: string }> };
  made.issuerId = listed.issuers.find((entry) => entry.issuer === issuerUrl)?.id;
  expect(made.issuerId).toBeTruthy();
});

test("a workload signs in with its issuer token, then the client token is turned off", async () => {
  test.skip(!gatewayBaseUrl || !made.issuerId, "Needs MCP_GATEWAY_PUBLIC_URL and the issuer from the previous test");
  const now = Math.floor(Date.now() / 1000);
  const token = issuerToken({ iss: issuerUrl, sub: subject, aud: `${gatewayBaseUrl}/mcp/${made.toolsetSlug}`, iat: now, exp: now + 600 });
  // Not mapped to a client yet.
  expect(await initialize(token)).toBe(401);

  const row = page.getByRole("list", { name: "MCP clients" }).getByRole("listitem").filter({ hasText: made.clientName! });
  await row.getByRole("button", { name: "Identity", exact: true }).click();
  const panel = row.getByRole("form", { name: "Client workload identity" });
  await expect(panel.getByText(`${gatewayBaseUrl}/mcp/${made.toolsetSlug}`)).toBeVisible();
  await expect(panel.getByLabel("Client token")).toBeDisabled();
  await panel.getByRole("button", { name: "+ Add identity" }).click();
  await panel.getByLabel("Issuer 1").selectOption({ label: `E2E cluster ${stamp}` });
  await panel.getByLabel("Subject 1").fill(subject);
  await panel.getByRole("button", { name: "Save identities" }).click();
  await expect(panel.getByRole("status")).toHaveText("Saved");
  await expect(row.getByTestId("client-identity-summary")).toHaveText("token · 1 issuer identity");

  expect(await initialize(token)).toBe(200);
  // Audience of another service, or signed by another key: refused.
  expect(await initialize(issuerToken({ iss: issuerUrl, sub: subject, aud: "https://elsewhere.example.test", iat: now, exp: now + 600 }))).toBe(401);
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  expect(await initialize(issuerToken({ iss: issuerUrl, sub: subject, aud: `${gatewayBaseUrl}/mcp`, iat: now, exp: now + 600 }, other))).toBe(401);

  await expect(panel.getByLabel("Client token")).toBeEnabled();
  await shot("02-client-identity");
  page.once("dialog", (dialog) => void dialog.accept());
  await panel.getByLabel("Client token").click(); // controlled: it changes once the save answers
  await expect(row.getByTestId("client-identity-summary")).toHaveText("token off · 1 issuer identity");
  expect(await initialize(made.token!)).toBe(401);
  expect(await initialize(token)).toBe(200);
  await shot("03-client-token-off");
});
