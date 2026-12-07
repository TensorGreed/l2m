/**
 * Postiz connector: one node with five actions on a Postiz server's Public API (self-hosted
 * `https://<host>/api/public/v1` or cloud `https://api.postiz.com/public/v1`).
 *
 *   list_channels  GET    /integrations
 *   upload_media   POST   /upload-from-url  {url, adjust:false}   or   POST /upload  multipart "file"
 *   create_post    POST   /posts  {type, date, shortLink, tags, posts:[{integration:{id}, value:[{content,image}], settings}]}
 *   list_posts     GET    /posts?startDate&endDate[&customer]
 *   delete_post    DELETE /posts/{id}   (Postiz deletes every post in the same group)
 *
 * The API key comes from the node's secret and goes in the `Authorization` header as it is (Postiz takes the raw key,
 * no "Bearer"). It is never part of the output, and it is cut out of any error text.
 */
import { ErrorCategory, WorkflowError, type SecretReference } from "@ai-orchestrator/shared";
import { isGuardBlockedError } from "../guard-runtime";
import { OutboundUrlBlockedError } from "../outbound-url-guard";
import { renderCheckedTemplate as renderTemplate } from "../template";

export const POSTIZ_OPERATIONS = ["list_channels", "upload_media", "create_post", "list_posts", "delete_post"] as const;
export type PostizOperation = (typeof POSTIZ_OPERATIONS)[number];

/** Actions that only read: they may be retried. Every other action writes (upload, post, delete) and is sent once. */
const POSTIZ_READ_OPERATIONS: ReadonlySet<string> = new Set(["list_channels", "list_posts"]);

/**
 * Whether a Postiz node's action changes something on the server. A retry after a timeout or a 5xx can repeat a write
 * Postiz already made (a second upload, the same video published twice), so the engine never retries one on its own.
 */
export function isPostizWriteOperation(config: Record<string, unknown>): boolean {
  return !(typeof config.operation === "string" && POSTIZ_READ_OPERATIONS.has(config.operation));
}

export const POSTIZ_PLATFORMS = ["youtube", "tiktok", "instagram", "instagram-standalone", "other"] as const;
export type PostizPlatform = (typeof POSTIZ_PLATFORMS)[number];

/** Postiz's own limit in its shipped compose file (API_LIMIT); the server default is higher. */
export const POSTIZ_DEFAULT_HOURLY_LIMIT = 30;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;
const ERROR_TEXT_MAX = 400;

export interface PostizContext {
  templateData: Record<string, unknown>;
  resolveSecret: (ref?: SecretReference) => Promise<string | undefined>;
  /** The fetch the node sends with (the engine passes its outbound-guarded fetch). */
  fetchImpl?: typeof fetch;
  /** The run's abort signal. */
  signal?: AbortSignal;
  nowMs?: () => number;
}

export interface PostizMedia {
  id: string;
  path: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function configError(message: string): WorkflowError {
  return new WorkflowError(`Postiz: ${message}`, ErrorCategory.NODE_CONFIG, false, { nodeType: "postiz" });
}

function text(config: Record<string, unknown>, key: string, ctx: PostizContext): string {
  const raw = config[key];
  return typeof raw === "string" ? renderTemplate(raw, ctx.templateData).trim() : "";
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function choice<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** The API base URL without trailing slashes; only http and https. */
export function normalizePostizBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw configError("set Base URL (for example https://postiz.example.com/api/public/v1).");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw configError(`Base URL is not a valid URL: ${trimmed.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw configError("Base URL must start with http:// or https://.");
  if (parsed.username || parsed.password) throw configError("Base URL must not hold a user name or password; the API key goes in the node's secret.");
  return trimmed;
}

/** Cuts every copy of the key out of a text. */
function scrub(value: string, key: string): string {
  if (!key || key.length < 4) return value;
  return value.split(key).join("[redacted]");
}

/** Postiz's own words from an error body: its `message` (a string or a list) or `error`, else the start of the body. */
function postizErrorText(body: string): string {
  try {
    const parsed = asRecord(JSON.parse(body));
    const message = parsed.message;
    if (Array.isArray(message)) return message.map(String).join("; ");
    if (typeof message === "string" && message.trim()) return message;
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error;
  } catch {
    // Not JSON: the body as it is.
  }
  return body.trim();
}

function statusCategory(status: number): ErrorCategory {
  if (status === 429) return ErrorCategory.PROVIDER_QUOTA;
  if (status >= 500) return ErrorCategory.CONNECTOR_TRANSIENT;
  if (status === 401 || status === 403) return ErrorCategory.PROVIDER_AUTH;
  return ErrorCategory.NODE_CONFIG;
}

interface PostizRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string>;
  json?: unknown;
  form?: FormData;
  timeoutMs: number;
}

async function callPostiz(ctx: PostizContext, baseUrl: string, apiKey: string, request: PostizRequest): Promise<unknown> {
  const url = new URL(`${baseUrl}${request.path}`);
  for (const [name, value] of Object.entries(request.query ?? {})) url.searchParams.set(name, value);
  const headers: Record<string, string> = { Authorization: apiKey, accept: "application/json" };
  let body: BodyInit | undefined;
  if (request.form) {
    body = request.form;
  } else if (request.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(request.json);
  }
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const label = `${request.method} ${request.path}`;
  const fetchFn = ctx.fetchImpl ?? (globalThis.fetch as typeof fetch);
  let response: Response;
  try {
    response = await fetchFn(url.toString(), { method: request.method, headers, ...(body !== undefined ? { body } : {}), signal });
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    // A refused address or redirect, or a content-rules stop, is a decision, not a network failure: it keeps its type.
    if (error instanceof WorkflowError || error instanceof OutboundUrlBlockedError || isGuardBlockedError(error)) throw error;
    if (timeout.aborted) {
      throw new WorkflowError(`Postiz ${label}: no answer within ${Math.round(request.timeoutMs / 1000)} s.`, ErrorCategory.CONNECTOR_TRANSIENT, true, { nodeType: "postiz" });
    }
    const reason = error instanceof Error ? (error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message) : String(error);
    throw new WorkflowError(`Postiz ${label}: could not reach ${url.origin}: ${scrub(reason, apiKey)}`, ErrorCategory.CONNECTOR_TRANSIENT, true, { nodeType: "postiz" });
  }
  const raw = await response.text();
  if (!response.ok) {
    const said = scrub(postizErrorText(raw), apiKey).slice(0, ERROR_TEXT_MAX);
    const message =
      response.status === 429
        ? `Postiz ${label}: rate limit reached (429). Postiz allows ${POSTIZ_DEFAULT_HOURLY_LIMIT} API calls an hour in its default setup (API_LIMIT on the Postiz server); wait and run again.${said ? ` Postiz said: ${said}` : ""}`
        : `Postiz ${label} failed: ${response.status}${said ? ` ${said}` : ""}`;
    throw new WorkflowError(message, statusCategory(response.status), response.status === 429 || response.status >= 500, {
      nodeType: "postiz",
      status: response.status
    });
  }
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new WorkflowError(`Postiz ${label}: the answer was not JSON (is Base URL the API address, ending in /api/public/v1?).`, ErrorCategory.NODE_CONFIG, false, {
      nodeType: "postiz"
    });
  }
}

function timeoutOf(config: Record<string, unknown>, fallback: number): number {
  const value = config.timeoutMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function mediaOf(value: unknown): PostizMedia | undefined {
  const record = asRecord(value);
  return typeof record.id === "string" && record.id && typeof record.path === "string" && record.path ? { id: record.id, path: record.path } : undefined;
}

/**
 * The Media field of Create post: empty, or JSON for one media object `{id, path}` (what Upload media outputs as
 * `media`) or a list of them. Anything else is a settings error.
 */
export function parsePostizMedia(rendered: string): PostizMedia[] {
  const value = rendered.trim();
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw configError("Media must be the media an Upload media step gave (for example {{media}}), or JSON like {\"id\":\"...\",\"path\":\"...\"}.");
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((entry, index) => {
    const media = mediaOf(entry);
    if (!media) throw configError(`Media item ${index + 1} needs an id and a path (from Upload media).`);
    return media;
  });
}

/** Base64 or a data: URL, as other steps give files (S3 Get Object's body, PDF Output's base64 or downloadUrl). */
function decodeFileData(rendered: string, mimeType: string): { bytes: Buffer; mimeType: string } {
  let data = rendered.trim();
  let type = mimeType;
  const dataUrl = /^data:([^;,]*)(;base64)?,/i.exec(data);
  if (dataUrl) {
    if (!dataUrl[2]) throw configError("File data is a data: URL that is not base64.");
    if (!type && dataUrl[1]) type = dataUrl[1];
    data = data.slice(dataUrl[0].length);
  }
  const compact = data.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) throw configError("File data must be base64 (or a base64 data: URL) from an earlier step.");
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length === 0) throw configError("File data decoded to an empty file.");
  return { bytes, mimeType: type || "application/octet-stream" };
}

async function uploadMedia(config: Record<string, unknown>, ctx: PostizContext, baseUrl: string, apiKey: string): Promise<unknown> {
  const source = choice(config.uploadSource, ["url", "file"] as const, "url");
  const timeoutMs = timeoutOf(config, DEFAULT_UPLOAD_TIMEOUT_MS);
  let answer: unknown;
  if (source === "url") {
    const mediaUrl = text(config, "mediaUrl", ctx);
    if (!mediaUrl) throw configError("Upload media from a URL needs Media URL.");
    if (!/^https?:\/\//i.test(mediaUrl)) throw configError("Media URL must start with http:// or https://.");
    answer = await callPostiz(ctx, baseUrl, apiKey, { method: "POST", path: "/upload-from-url", json: { url: mediaUrl, adjust: false }, timeoutMs });
  } else {
    const fileData = text(config, "fileData", ctx);
    if (!fileData) throw configError("Upload media from a file needs File data (base64 from an earlier step, for example {{body}}).");
    const decoded = decodeFileData(fileData, text(config, "mimeType", ctx));
    const fileName = text(config, "fileName", ctx) || "upload";
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(decoded.bytes)], { type: decoded.mimeType }), fileName);
    answer = await callPostiz(ctx, baseUrl, apiKey, { method: "POST", path: "/upload", form, timeoutMs });
  }
  const media = mediaOf(answer);
  if (!media) throw new WorkflowError("Postiz upload: the answer had no media id and path.", ErrorCategory.CONNECTOR_TRANSIENT, false, { nodeType: "postiz" });
  return { operation: "upload_media", media, upload: answer };
}

const YOUTUBE_VISIBILITY = ["public", "private", "unlisted"] as const;
const TIKTOK_PRIVACY = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"] as const;
const TIKTOK_METHOD = ["DIRECT_POST", "UPLOAD"] as const;
const INSTAGRAM_POST_TYPE = ["post", "story"] as const;

function extraSettings(raw: unknown, ctx: PostizContext, channelLabel: string): Record<string, unknown> {
  const rendered = typeof raw === "string" ? renderTemplate(raw, ctx.templateData).trim() : "";
  if (!rendered) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rendered);
  } catch (error) {
    throw configError(`${channelLabel}: Settings JSON is not valid JSON (${error instanceof Error ? error.message : "parse error"}).`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw configError(`${channelLabel}: Settings JSON must be an object.`);
  return parsed as Record<string, unknown>;
}

/**
 * The `settings` Postiz wants for one channel: the channel's Settings JSON, then the platform's own checked fields on
 * top (Settings JSON can add fields, never replace `__type`, the title or another field set here).
 */
export function postizChannelSettings(
  platform: PostizPlatform,
  config: Record<string, unknown>,
  channelSettingsJson: unknown,
  ctx: PostizContext,
  channelLabel: string,
  media: PostizMedia[]
): Record<string, unknown> {
  const extra = extraSettings(channelSettingsJson, ctx, channelLabel);
  if (platform === "youtube") {
    const youtube = asRecord(config.youtube);
    const title = typeof youtube.title === "string" ? renderTemplate(youtube.title, ctx.templateData).trim() : "";
    if (title.length < 2 || title.length > 100) throw configError(`${channelLabel}: a YouTube title must be 2 to 100 characters (it is ${title.length}).`);
    if (media.length === 0) throw configError(`${channelLabel}: YouTube needs a video. Set Media to the video an Upload media step gave.`);
    const settings: Record<string, unknown> = { ...extra, __type: "youtube", title, type: choice(youtube.type, YOUTUBE_VISIBILITY, "private") };
    if (youtube.selfDeclaredMadeForKids === "yes" || youtube.selfDeclaredMadeForKids === "no") settings.selfDeclaredMadeForKids = youtube.selfDeclaredMadeForKids;
    return settings;
  }
  if (platform === "tiktok") {
    const tiktok = asRecord(config.tiktok);
    if (media.length === 0) throw configError(`${channelLabel}: TikTok needs a video or photos. Set Media to what an Upload media step gave.`);
    return {
      ...extra,
      __type: "tiktok",
      privacy_level: choice(tiktok.privacy_level, TIKTOK_PRIVACY, "SELF_ONLY"),
      duet: bool(tiktok.duet, false),
      stitch: bool(tiktok.stitch, false),
      comment: bool(tiktok.comment, true),
      autoAddMusic: tiktok.autoAddMusic === "yes" ? "yes" : "no",
      brand_content_toggle: bool(tiktok.brand_content_toggle, false),
      brand_organic_toggle: bool(tiktok.brand_organic_toggle, false),
      content_posting_method: choice(tiktok.content_posting_method, TIKTOK_METHOD, "DIRECT_POST")
    };
  }
  if (platform === "instagram" || platform === "instagram-standalone") {
    const instagram = asRecord(config.instagram);
    if (media.length === 0) throw configError(`${channelLabel}: Instagram needs a photo or video. Set Media to what an Upload media step gave.`);
    return {
      ...extra,
      __type: platform,
      post_type: choice(instagram.post_type, INSTAGRAM_POST_TYPE, "post"),
      ...(instagram.is_trial_reel === true ? { is_trial_reel: true } : {})
    };
  }
  if (typeof extra.__type !== "string" || !extra.__type.trim()) {
    throw configError(`${channelLabel}: for another platform, Settings JSON must name it in "__type" (for example {"__type":"x"}).`);
  }
  return extra;
}

async function createPost(config: Record<string, unknown>, ctx: PostizContext, baseUrl: string, apiKey: string): Promise<unknown> {
  const postType = choice(config.postType, ["draft", "now", "schedule"] as const, "draft");
  const rows = Array.isArray(config.channels) ? config.channels.map(asRecord) : [];
  const channels = rows
    .map((row, index) => ({
      id: typeof row.id === "string" ? renderTemplate(row.id, ctx.templateData).trim() : "",
      platform: choice(row.platform, POSTIZ_PLATFORMS, "other"),
      settingsJson: row.settingsJson,
      label: `Channel ${index + 1}`
    }))
    .filter((row) => row.id);
  if (channels.length === 0) throw configError("Create post needs at least one channel id (List channels shows them).");
  const content = text(config, "content", ctx);
  const media = parsePostizMedia(typeof config.media === "string" ? renderTemplate(config.media, ctx.templateData) : "");
  if (!content && media.length === 0) throw configError("Create post needs Content or Media.");

  let date: string;
  if (postType === "schedule") {
    const rendered = text(config, "date", ctx);
    if (!rendered) throw configError("a scheduled post needs Date (an ISO time, for example 2026-12-24T10:00:00Z).");
    const parsed = new Date(rendered);
    if (Number.isNaN(parsed.getTime())) throw configError(`Date is not a valid time: ${rendered.slice(0, 60)}`);
    date = parsed.toISOString();
  } else {
    date = new Date(ctx.nowMs ? ctx.nowMs() : Date.now()).toISOString();
  }

  const posts = channels.map((channel) => ({
    integration: { id: channel.id },
    value: [{ content, image: media }],
    settings: postizChannelSettings(channel.platform, config, channel.settingsJson, ctx, channel.label, media)
  }));
  const body = { type: postType, date, shortLink: false, tags: [], posts };
  const answer = await callPostiz(ctx, baseUrl, apiKey, { method: "POST", path: "/posts", json: body, timeoutMs: timeoutOf(config, DEFAULT_TIMEOUT_MS) });
  if (!Array.isArray(answer)) {
    // Postiz answers a created post with the list of posts it made; anything else may still have posted, so it is not retried.
    throw new WorkflowError(
      "Postiz POST /posts: the answer was not the list of created posts. Check Postiz before running again, so the post is not made twice.",
      ErrorCategory.CONNECTOR_TRANSIENT,
      false,
      { nodeType: "postiz" }
    );
  }
  const created = answer;
  return { operation: "create_post", type: postType, date, posts: created, count: created.length };
}

async function listPosts(config: Record<string, unknown>, ctx: PostizContext, baseUrl: string, apiKey: string): Promise<unknown> {
  const now = ctx.nowMs ? ctx.nowMs() : Date.now();
  const isoOf = (key: string, fallbackMs: number) => {
    const rendered = text(config, key, ctx);
    if (!rendered) return new Date(fallbackMs).toISOString();
    const parsed = new Date(rendered);
    if (Number.isNaN(parsed.getTime())) throw configError(`${key === "startDate" ? "Start date" : "End date"} is not a valid time: ${rendered.slice(0, 60)}`);
    return parsed.toISOString();
  };
  const startDate = isoOf("startDate", now - 7 * 86_400_000);
  const endDate = isoOf("endDate", now + 30 * 86_400_000);
  const customer = text(config, "customer", ctx);
  const answer = await callPostiz(ctx, baseUrl, apiKey, {
    method: "GET",
    path: "/posts",
    query: { startDate, endDate, ...(customer ? { customer } : {}) },
    timeoutMs: timeoutOf(config, DEFAULT_TIMEOUT_MS)
  });
  const posts = Array.isArray(asRecord(answer).posts) ? (asRecord(answer).posts as unknown[]) : Array.isArray(answer) ? answer : [];
  return { operation: "list_posts", startDate, endDate, posts, count: posts.length };
}

/** Runs one Postiz node. */
export async function executePostizNode(config: Record<string, unknown>, ctx: PostizContext): Promise<unknown> {
  const operation = choice(config.operation, POSTIZ_OPERATIONS, "" as PostizOperation);
  if (!operation) throw configError(`Action must be one of ${POSTIZ_OPERATIONS.join(", ")}.`);
  // The Base URL is used as written, never filled from run data: the host that gets the API key is the one in the settings.
  const rawBaseUrl = typeof config.baseUrl === "string" ? config.baseUrl : "";
  if (rawBaseUrl.includes("{{")) throw configError("Base URL must be written out in full; it cannot use {{ }} from run data, since the API key goes to that host.");
  const baseUrl = normalizePostizBaseUrl(rawBaseUrl);
  const ref = asRecord(config.secretRef);
  const secretId = typeof ref.secretId === "string" ? ref.secretId.trim() : "";
  if (!secretId) throw configError("pick the secret that holds your Postiz API key.");
  const apiKey = (await ctx.resolveSecret({ secretId }))?.trim();
  if (!apiKey) throw configError("the API key secret is set but could not be read.");

  switch (operation) {
    case "list_channels": {
      const answer = await callPostiz(ctx, baseUrl, apiKey, { method: "GET", path: "/integrations", timeoutMs: timeoutOf(config, DEFAULT_TIMEOUT_MS) });
      const channels = Array.isArray(answer) ? answer : [];
      return { operation, channels, count: channels.length };
    }
    case "upload_media":
      return uploadMedia(config, ctx, baseUrl, apiKey);
    case "create_post":
      return createPost(config, ctx, baseUrl, apiKey);
    case "list_posts":
      return listPosts(config, ctx, baseUrl, apiKey);
    case "delete_post": {
      const postId = text(config, "postId", ctx);
      if (!postId) throw configError("Delete post needs Post ID.");
      const answer = await callPostiz(ctx, baseUrl, apiKey, { method: "DELETE", path: `/posts/${encodeURIComponent(postId)}`, timeoutMs: timeoutOf(config, DEFAULT_TIMEOUT_MS) });
      const deleted = asRecord(answer).id;
      return { operation, deleted: typeof deleted === "string" && deleted ? deleted : postId };
    }
  }
}
