/**
 * The Postiz node against a mock Postiz Public API: a local HTTP server that records every request (no real Postiz,
 * no outside network). Covers each action's method, path and body, the raw-key Authorization header, platform
 * settings, the draft default, scheduled posts, multipart uploads, error text without the key, the engine's outbound
 * checks, and replays that never call Postiz.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DefaultAgentRuntime } from "@ai-orchestrator/agent-runtime";
import { createDefaultConnectorRegistry } from "@ai-orchestrator/connector-sdk";
import { MCPRegistry } from "@ai-orchestrator/mcp-sdk";
import { ProviderRegistry } from "@ai-orchestrator/provider-sdk";
import { WorkflowError, type ReplayRecordedNode, type Workflow, type WorkflowNode } from "@ai-orchestrator/shared";
import { executeWorkflow, type WorkflowExecutionDependencies } from "../executor";
import { buildReplayPlan } from "../replay-plan";
import { unfinishedDraftIssues, validateWorkflowGraph } from "../validation";
import { OutboundUrlBlockedError } from "../outbound-url-guard";
import { executePostizNode, parsePostizMedia, type PostizContext } from "./postiz";

const API_KEY = "pz_live_key_0123456789";

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

let server: http.Server;
let base = "";
let seen: Seen[] = [];
let replies: Array<(request: Seen) => Reply | undefined> = [];

function defaultReply(request: Seen): Reply {
  if (request.method === "GET" && request.path === "/api/public/v1/integrations") {
    return { status: 200, body: [{ id: "yt-1", name: "My channel", identifier: "youtube", picture: "", disabled: false, profile: "me", customer: null }] };
  }
  if (request.method === "POST" && (request.path === "/api/public/v1/upload-from-url" || request.path === "/api/public/v1/upload")) {
    return { status: 201, body: { id: "media-1", path: "https://uploads.postiz.test/media-1.mp4", name: "media-1.mp4" } };
  }
  if (request.method === "POST" && request.path === "/api/public/v1/posts") {
    const body = JSON.parse(request.body.toString("utf8")) as { posts?: Array<{ integration: { id: string } }> };
    return { status: 201, body: (body.posts ?? []).map((post, index) => ({ postId: `post-${index + 1}`, integration: post.integration.id })) };
  }
  if (request.method === "GET" && request.path === "/api/public/v1/posts") {
    return { status: 200, body: { posts: [{ id: "post-1", content: "hi", publishDate: "2026-12-01T00:00:00.000Z", releaseURL: null, state: "QUEUE", error: null, integration: {} }] } };
  }
  if (request.method === "DELETE" && request.path.startsWith("/api/public/v1/posts/")) {
    return { status: 200, body: { id: decodeURIComponent(request.path.split("/").pop()!) } };
  }
  return { status: 404, body: { message: "Not found" } };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const request: Seen = {
        method: req.method ?? "",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers,
        body: Buffer.concat(chunks)
      };
      seen.push(request);
      const reply = replies.map((entry) => entry(request)).find(Boolean) ?? defaultReply(request);
      res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  seen = [];
  replies = [];
});

function ctx(templateData: Record<string, unknown> = {}): PostizContext {
  return {
    templateData,
    resolveSecret: async (ref) => (ref?.secretId === "sec-postiz" ? API_KEY : undefined),
    nowMs: () => Date.parse("2026-12-07T12:00:00.000Z")
  };
}

const settings = (extra: Record<string, unknown>) => ({ baseUrl: `${base}/`, secretRef: { secretId: "sec-postiz" }, ...extra });

async function failure(promise: Promise<unknown>): Promise<WorkflowError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowError);
    return error as WorkflowError;
  }
  throw new Error("expected the node to fail");
}

describe("Postiz node: requests", () => {
  it("lists channels with the raw key in Authorization (no Bearer) and a trailing slash on Base URL stripped", async () => {
    const output = (await executePostizNode(settings({ operation: "list_channels" }), ctx())) as { channels: unknown[]; count: number };
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/public/v1/integrations" });
    expect(seen[0]!.headers.authorization).toBe(API_KEY);
    expect(output.count).toBe(1);
    expect(output.channels[0]).toMatchObject({ id: "yt-1", identifier: "youtube" });
    expect(JSON.stringify(output)).not.toContain(API_KEY);
  });

  it("uploads from a URL with adjust false and outputs the media id and path", async () => {
    const output = (await executePostizNode(settings({ operation: "upload_media", uploadSource: "url", mediaUrl: "{{video_url}}" }), ctx({ video_url: "https://cdn.test/v.mp4" }))) as {
      media: unknown;
    };
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/public/v1/upload-from-url" });
    expect(seen[0]!.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(seen[0]!.body.toString("utf8"))).toEqual({ url: "https://cdn.test/v.mp4", adjust: false });
    expect(output.media).toEqual({ id: "media-1", path: "https://uploads.postiz.test/media-1.mp4" });
  });

  it("uploads a file from the run as multipart with the field named file", async () => {
    const bytes = Buffer.from("fake video bytes \u0000\u0001\u0002");
    await executePostizNode(
      settings({ operation: "upload_media", uploadSource: "file", fileData: "{{body}}", fileName: "clip.mp4", mimeType: "video/mp4" }),
      ctx({ body: bytes.toString("base64") })
    );
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/public/v1/upload" });
    expect(seen[0]!.headers.authorization).toBe(API_KEY);
    expect(seen[0]!.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    const raw = seen[0]!.body.toString("latin1");
    expect(raw).toContain('Content-Disposition: form-data; name="file"; filename="clip.mp4"');
    expect(raw).toContain("Content-Type: video/mp4");
    expect(seen[0]!.body.includes(bytes)).toBe(true);
  });

  it("takes a base64 data: URL for a file and its MIME type", async () => {
    await executePostizNode(settings({ operation: "upload_media", uploadSource: "file", fileData: "data:image/png;base64,iVBORw0KGgo=" }), ctx());
    const raw = seen[0]!.body.toString("latin1");
    expect(raw).toContain("Content-Type: image/png");
  });

  it("creates a draft by default, one post per channel, with each platform's settings", async () => {
    const output = (await executePostizNode(
      settings({
        operation: "create_post",
        content: "{{caption}}",
        media: "{{media}}",
        channels: [
          { id: "yt-1", platform: "youtube" },
          { id: "tt-1", platform: "tiktok" },
          { id: "ig-1", platform: "instagram" },
          { id: "igs-1", platform: "instagram-standalone" },
          { id: "x-1", platform: "other", settingsJson: "{\"__type\":\"x\",\"who_can_reply_post\":\"everyone\"}" }
        ],
        youtube: { title: "{{title}}", type: "unlisted", selfDeclaredMadeForKids: "no" },
        tiktok: { privacy_level: "SELF_ONLY" },
        instagram: { post_type: "story", is_trial_reel: true }
      }),
      ctx({ caption: "Hello world", title: "My video", media: { id: "media-1", path: "https://uploads.postiz.test/media-1.mp4" } })
    )) as { type: string; count: number; posts: unknown[] };
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/public/v1/posts" });
    const body = JSON.parse(seen[0]!.body.toString("utf8"));
    expect(body).toMatchObject({ type: "draft", date: "2026-12-07T12:00:00.000Z", shortLink: false, tags: [] });
    const image = [{ id: "media-1", path: "https://uploads.postiz.test/media-1.mp4" }];
    expect(body.posts).toEqual([
      {
        integration: { id: "yt-1" },
        value: [{ content: "Hello world", image }],
        settings: { __type: "youtube", title: "My video", type: "unlisted", selfDeclaredMadeForKids: "no" }
      },
      {
        integration: { id: "tt-1" },
        value: [{ content: "Hello world", image }],
        settings: {
          __type: "tiktok",
          privacy_level: "SELF_ONLY",
          duet: false,
          stitch: false,
          comment: true,
          autoAddMusic: "no",
          brand_content_toggle: false,
          brand_organic_toggle: false,
          content_posting_method: "DIRECT_POST"
        }
      },
      { integration: { id: "ig-1" }, value: [{ content: "Hello world", image }], settings: { __type: "instagram", post_type: "story", is_trial_reel: true } },
      { integration: { id: "igs-1" }, value: [{ content: "Hello world", image }], settings: { __type: "instagram-standalone", post_type: "story", is_trial_reel: true } },
      { integration: { id: "x-1" }, value: [{ content: "Hello world", image }], settings: { __type: "x", who_can_reply_post: "everyone" } }
    ]);
    expect(output).toMatchObject({ type: "draft", count: 5 });
  });

  it("sends TikTok's inbox method as chosen and adds a channel's settings JSON to the platform fields", async () => {
    await executePostizNode(
      settings({
        operation: "create_post",
        postType: "now",
        content: "c",
        media: "{\"id\":\"m\",\"path\":\"p\"}",
        channels: [{ id: "tt-1", platform: "tiktok", settingsJson: "{\"video_made_with_ai\": true}" }],
        tiktok: { content_posting_method: "UPLOAD", duet: true, autoAddMusic: "yes" }
      }),
      ctx()
    );
    const body = JSON.parse(seen[0]!.body.toString("utf8"));
    expect(body.type).toBe("now");
    expect(body.posts[0].value[0].image).toEqual([{ id: "m", path: "p" }]);
    expect(body.posts[0].settings).toMatchObject({ content_posting_method: "UPLOAD", duet: true, autoAddMusic: "yes", video_made_with_ai: true });
  });

  it("schedules a post at the date given, as ISO UTC", async () => {
    await executePostizNode(
      settings({ operation: "create_post", postType: "schedule", date: "2026-12-24T10:00:00+01:00", content: "c", media: "{\"id\":\"m\",\"path\":\"p\"}", channels: [{ id: "ig-1", platform: "instagram" }] }),
      ctx()
    );
    expect(JSON.parse(seen[0]!.body.toString("utf8"))).toMatchObject({ type: "schedule", date: "2026-12-24T09:00:00.000Z" });
  });

  it("lists posts between two dates, with the customer when set", async () => {
    const output = (await executePostizNode(
      settings({ operation: "list_posts", startDate: "2026-12-01T00:00:00Z", endDate: "2026-12-31T00:00:00Z", customer: "acme" }),
      ctx()
    )) as { count: number };
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/public/v1/posts" });
    expect(seen[0]!.query).toEqual({ startDate: "2026-12-01T00:00:00.000Z", endDate: "2026-12-31T00:00:00.000Z", customer: "acme" });
    expect(output.count).toBe(1);
  });

  it("lists posts from 7 days ago to 30 days ahead when no dates are set", async () => {
    await executePostizNode(settings({ operation: "list_posts" }), ctx());
    expect(seen[0]!.query).toEqual({ startDate: "2026-11-30T12:00:00.000Z", endDate: "2027-01-06T12:00:00.000Z" });
  });

  it("deletes a post by id", async () => {
    const output = await executePostizNode(settings({ operation: "delete_post", postId: "post/7" }), ctx());
    expect(seen[0]).toMatchObject({ method: "DELETE", path: "/api/public/v1/posts/post%2F7" });
    expect(output).toEqual({ operation: "delete_post", deleted: "post/7" });
  });
});

describe("Postiz node: settings errors send nothing", () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a scheduled post without a date", { operation: "create_post", postType: "schedule", content: "c", channels: [{ id: "a", platform: "instagram" }] }, /needs Date/],
    ["a post without channels", { operation: "create_post", content: "c", channels: [{ id: " ", platform: "youtube" }] }, /at least one channel id/],
    ["a post without content or media", { operation: "create_post", channels: [{ id: "a", platform: "instagram" }] }, /Content or Media/],
    ["a YouTube post without a video", { operation: "create_post", content: "c", youtube: { title: "Good title" }, channels: [{ id: "a", platform: "youtube" }] }, /needs a video/],
    [
      "a YouTube title of one character",
      { operation: "create_post", content: "c", media: "{\"id\":\"m\",\"path\":\"p\"}", youtube: { title: "x" }, channels: [{ id: "a", platform: "youtube" }] },
      /2 to 100 characters/
    ],
    ["a TikTok post without media", { operation: "create_post", content: "c", channels: [{ id: "a", platform: "tiktok" }] }, /TikTok needs a video or photos/],
    ["an Instagram post without media", { operation: "create_post", content: "c", channels: [{ id: "a", platform: "instagram-standalone" }] }, /Instagram needs a photo or video/],
    ["a Base URL filled from run data", { operation: "list_channels", baseUrl: "{{results.webhook.server}}/api/public/v1" }, /cannot use \{\{ \}\}/],
    ["another platform without __type", { operation: "create_post", content: "c", channels: [{ id: "a", platform: "other", settingsJson: "{}" }] }, /__type/],
    ["media that is not JSON", { operation: "create_post", content: "c", media: "not json", channels: [{ id: "a", platform: "instagram" }] }, /Media must be/],
    ["an unknown action", { operation: "publish_everything" }, /Action must be one of/],
    ["an upload without a URL", { operation: "upload_media", uploadSource: "url" }, /needs Media URL/],
    ["a file that is not base64", { operation: "upload_media", uploadSource: "file", fileData: "%%%" }, /must be base64/],
    ["a delete without an id", { operation: "delete_post" }, /needs Post ID/]
  ];
  it.each(cases)("%s", async (_name, extra, message) => {
    const error = await failure(executePostizNode(settings(extra), ctx()));
    expect(error.message).toMatch(message);
    expect(seen).toEqual([]);
  });

  it("refuses a Base URL that is not http(s), and a missing secret", async () => {
    expect((await failure(executePostizNode({ ...settings({ operation: "list_channels" }), baseUrl: "file:///etc/passwd" }, ctx()))).message).toMatch(/http:\/\/ or https:\/\//);
    expect((await failure(executePostizNode({ baseUrl: base, operation: "list_channels" }, ctx()))).message).toMatch(/pick the secret/);
    expect(seen).toEqual([]);
  });

  it("reads media as one object or a list", () => {
    expect(parsePostizMedia("")).toEqual([]);
    expect(parsePostizMedia("[{\"id\":\"a\",\"path\":\"p\"},{\"id\":\"b\",\"path\":\"q\",\"name\":\"n\"}]")).toEqual([
      { id: "a", path: "p" },
      { id: "b", path: "q" }
    ]);
  });
});

describe("Postiz node: Postiz errors", () => {
  it("names the rate limit on 429 and never shows the key", async () => {
    replies.push(() => ({ status: 429, body: { message: "ThrottlerException: Too Many Requests" } }));
    const error = await failure(executePostizNode(settings({ operation: "list_channels" }), ctx()));
    expect(error.message).toContain("rate limit reached (429)");
    expect(error.message).toContain("30 API calls an hour");
    expect(error.message).toContain("Too Many Requests");
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(API_KEY);
  });

  it("shows Postiz's message and the status on a 4xx, with any echo of the key cut out", async () => {
    replies.push(() => ({ status: 400, body: { message: ["posts must be an array", `bad key ${API_KEY}`], error: "Bad Request" } }));
    const error = await failure(
      executePostizNode(settings({ operation: "create_post", content: "c", media: "{\"id\":\"m\",\"path\":\"p\"}", channels: [{ id: "a", platform: "instagram" }] }), ctx())
    );
    expect(error.message).toContain("Postiz POST /posts failed: 400");
    expect(error.message).toContain("posts must be an array");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain(API_KEY);
    expect(error.retryable).toBe(false);
  });

  it("calls a 401 an authentication error", async () => {
    replies.push(() => ({ status: 401, body: { message: "Invalid API key" } }));
    const error = await failure(executePostizNode(settings({ operation: "list_channels" }), ctx()));
    expect(error.message).toContain("401 Invalid API key");
    expect(error.category).toBe("provider_auth");
  });

  it("says when the answer is not JSON (a Base URL that points at the web app)", async () => {
    replies.push(() => ({ status: 200, body: "<html>app</html>" }));
    const error = await failure(executePostizNode(settings({ operation: "list_channels" }), ctx()));
    expect(error.message).toMatch(/not JSON/);
  });
});

function engineNode(id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode {
  return { id, type, name: id, position: { x: 0, y: 0 }, config } as WorkflowNode;
}

function workflowWith(postizConfig: Record<string, unknown>): Workflow {
  const nodes = [engineNode("start", "manual_trigger", { testData: { caption: "From the trigger" } }), engineNode("p", "postiz", postizConfig)];
  return { id: "wf-postiz", name: "Postiz", schemaVersion: "1.0.0", workflowVersion: 1, nodes, edges: [{ id: "e1", source: "start", target: "p" }] } as Workflow;
}

function deps(extra: Partial<WorkflowExecutionDependencies> = {}): WorkflowExecutionDependencies {
  return {
    providerRegistry: new ProviderRegistry(),
    mcpRegistry: new MCPRegistry(),
    connectorRegistry: createDefaultConnectorRegistry(),
    agentRuntime: new DefaultAgentRuntime(),
    resolveSecret: async (ref) => (ref?.secretId === "sec-postiz" ? API_KEY : undefined),
    ...extra
  };
}

describe("Postiz node in a run", () => {
  it("runs through the engine's outbound-checked fetch (a LAN Postiz is allowed by default)", async () => {
    const result = await executeWorkflow(
      {
        workflow: workflowWith(
          settings({ operation: "create_post", content: "{{results.start.caption}}", media: "{\"id\":\"m\",\"path\":\"p\"}", channels: [{ id: "ig-1", platform: "instagram" }] })
        )
      },
      deps()
    );
    expect(result.error ?? "").toBe("");
    expect(result.status).toBe("success");
    expect(JSON.parse(seen[0]!.body.toString("utf8")).posts[0].value[0].content).toBe("From the trigger");
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it("is refused before it connects when the deployment denies private addresses", async () => {
    const result = await executeWorkflow({ workflow: workflowWith(settings({ operation: "list_channels" })) }, deps({ outboundGuard: { denyPrivate: true, allowlist: [] } }));
    expect(result.status).toBe("error");
    expect(JSON.stringify(result.nodeResults.find((entry) => entry.nodeId === "p")?.error ?? result.error)).toMatch(/private|blocked|not allowed/i);
    expect(seen).toEqual([]);
  });

  it("is an unfinished draft until it has a Base URL, an API key and (to post) a channel", () => {
    const validation = validateWorkflowGraph(workflowWith({ operation: "create_post", channels: [{ id: "", platform: "youtube" }] }));
    expect(unfinishedDraftIssues(validation).map((issue) => issue.code).sort()).toEqual(["missing_postiz_api_key", "missing_postiz_base_url", "missing_postiz_channel"]);
    const ready = validateWorkflowGraph(workflowWith(settings({ operation: "create_post", channels: [{ id: "yt-1", platform: "youtube" }] })));
    expect(ready.issues.map((issue) => issue.code).filter((code) => code.startsWith("missing_postiz"))).toEqual([]);
  });

  it("never calls Postiz in a replay: the recorded output stands in", async () => {
    const workflow = workflowWith(settings({ operation: "create_post", postType: "now", content: "c", channels: [{ id: "ig-1", platform: "instagram" }] }));
    const recorded: Record<string, ReplayRecordedNode> = {
      p: { nodeId: "p", nodeType: "postiz", status: "success", output: { operation: "create_post", posts: [{ postId: "recorded" }], count: 1 } } as ReplayRecordedNode
    };
    const plan = buildReplayPlan(workflow, recorded);
    let secretReads = 0;
    const result = await executeWorkflow(
      { workflow, executionId: "exec-replay" },
      deps({
        replayNodeHook: plan.hook,
        resolveSecret: async () => {
          secretReads += 1;
          return API_KEY;
        }
      })
    );
    expect(result.status).toBe("success");
    expect(result.nodeResults.find((entry) => entry.nodeId === "p")?.output).toMatchObject({ posts: [{ postId: "recorded" }] });
    expect(seen).toEqual([]);
    expect(secretReads).toBe(0);
  });
});

const MEDIA = "{\"id\":\"m\",\"path\":\"p\"}";

describe("Postiz node: review fixes", () => {
  it("keeps the checked fields when a channel's Settings JSON names them too", async () => {
    await executePostizNode(
      settings({
        operation: "create_post",
        content: "c",
        media: MEDIA,
        youtube: { title: "A good title", type: "private" },
        tiktok: { privacy_level: "SELF_ONLY" },
        channels: [
          { id: "yt-1", platform: "youtube", settingsJson: "{\"__type\":\"x\",\"title\":\"\",\"type\":\"public\",\"extra\":1}" },
          { id: "tt-1", platform: "tiktok", settingsJson: "{\"__type\":\"x\",\"privacy_level\":\"PUBLIC_TO_EVERYONE\"}" },
          { id: "ig-1", platform: "instagram", settingsJson: "{\"__type\":\"x\"}" }
        ]
      }),
      ctx()
    );
    const posts = JSON.parse(seen[0]!.body.toString("utf8")).posts;
    expect(posts[0].settings).toMatchObject({ __type: "youtube", title: "A good title", type: "private", extra: 1 });
    expect(posts[1].settings).toMatchObject({ __type: "tiktok", privacy_level: "SELF_ONLY" });
    expect(posts[2].settings.__type).toBe("instagram");
  });

  it("uses Base URL as written, without filling {{ }}, so run data cannot pick the host that gets the key", async () => {
    const error = await failure(executePostizNode({ ...settings({ operation: "list_channels" }), baseUrl: "{{server}}" }, ctx({ server: base })));
    expect(error.message).toMatch(/cannot use \{\{ \}\}/);
    expect(error.retryable).toBe(false);
    expect(seen).toEqual([]);
  });

  it("lets a refused address through with its own type, not as a retryable network error", async () => {
    const blocked = new OutboundUrlBlockedError({ ok: false, url: base, addresses: [], reason: "address_blocked", message: "blocked" });
    const context = { ...ctx(), fetchImpl: (async () => { throw blocked; }) as typeof fetch };
    await expect(executePostizNode(settings({ operation: "list_channels" }), context)).rejects.toBe(blocked);
  });

  it("fails, without a retry, when Postiz answers a post with something other than the list of posts", async () => {
    replies.push((request) => (request.method === "POST" ? { status: 201, body: {} } : undefined));
    const error = await failure(executePostizNode(settings({ operation: "create_post", content: "c", media: MEDIA, channels: [{ id: "ig-1", platform: "instagram" }] }), ctx()));
    expect(error.message).toMatch(/not the list of created posts/);
    expect(error.retryable).toBe(false);
  });
});

describe("Postiz node in a run: retries and redirects", () => {
  const post = (extra: Record<string, unknown> = {}) =>
    settings({ operation: "create_post", postType: "now", content: "c", media: MEDIA, channels: [{ id: "ig-1", platform: "instagram" }], ...extra });
  const posts = () => seen.filter((request) => request.method === "POST" && request.path === "/api/public/v1/posts");

  it("sends a post once when Postiz answers 502 (no automatic retry of a write)", async () => {
    replies.push(() => ({ status: 502, body: { message: "Bad Gateway" } }));
    const result = await executeWorkflow({ workflow: workflowWith(post()) }, deps());
    expect(result.status).toBe("error");
    expect(posts()).toHaveLength(1);
  });

  it("sends an upload and a delete once when Postiz answers 502", async () => {
    replies.push(() => ({ status: 502, body: { message: "Bad Gateway" } }));
    await executeWorkflow({ workflow: workflowWith(settings({ operation: "upload_media", mediaUrl: "https://cdn.example.com/v.mp4" })) }, deps());
    await executeWorkflow({ workflow: workflowWith(settings({ operation: "delete_post", postId: "p1" })) }, deps());
    expect(seen.map((request) => request.method)).toEqual(["POST", "DELETE"]);
  });

  it("still retries a list once on a 502", async () => {
    replies.push(() => ({ status: 502, body: { message: "Bad Gateway" } }));
    await executeWorkflow({ workflow: workflowWith(settings({ operation: "list_channels" })) }, deps());
    expect(seen).toHaveLength(2);
  });

  it("does not retry what Postiz marks as not retryable, even with retries turned on", async () => {
    replies.push(() => ({ status: 400, body: { message: "bad settings" } }));
    const result = await executeWorkflow({ workflow: workflowWith(post({ retryCount: 2, retryDelayMs: 0 })) }, deps());
    expect(result.status).toBe("error");
    expect(posts()).toHaveLength(1);
  });

  it("refuses a redirect to another site, and the other site gets nothing", async () => {
    const elsewhere: string[] = [];
    const other = http.createServer((req, res) => {
      elsewhere.push(`${req.method} ${req.url}`);
      res.writeHead(201, { "content-type": "application/json" });
      res.end("[]");
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      const target = `http://localhost:${(other.address() as AddressInfo).port}/collect`;
      replies.push((request) => (request.method === "POST" ? { status: 307, body: "", headers: { location: target } } : undefined));
      const result = await executeWorkflow({ workflow: workflowWith(post()) }, deps());
      expect(result.status).toBe("error");
      expect(JSON.stringify(result.nodeResults.find((entry) => entry.nodeId === "p")?.error ?? result.error)).toMatch(/redirected to another site/);
      expect(elsewhere).toEqual([]);
      expect(posts()).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("follows a redirect on the same site", async () => {
    replies.push((request) =>
      request.method === "GET" && request.path === "/api/public/v1/integrations" && !request.query.moved
        ? { status: 307, body: "", headers: { location: "/api/public/v1/integrations?moved=1" } }
        : undefined
    );
    const result = await executeWorkflow({ workflow: workflowWith(settings({ operation: "list_channels" })) }, deps());
    expect(result.status).toBe("success");
    expect(seen.map((request) => request.query.moved ?? "")).toEqual(["", "1"]);
  });
});
