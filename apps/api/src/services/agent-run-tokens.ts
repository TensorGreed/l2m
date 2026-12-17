/**
 * v86 — run tokens for external agent runs.
 *
 * A token looks like `l2m_run_<prefix>.<secret>`. Only the prefix (the row's key, for lookup) and the sha256 of the
 * secret are stored, the same scheme gateway client tokens use; the full token is returned once, when the run starts.
 * A token is bound to one run, one gateway client and the agent's project (`projectId`: the gateway serves it only on
 * toolsets in that project, whatever else the client may reach). It expires on its own, never after the client does,
 * and stops working when the run ends or the client is unlinked (both delete its row), and while the client is
 * revoked, expired, deleted or has its static token turned off (checked on every resolve).
 *
 * The gateway calls `resolveAgentRunToken` with a presented bearer token: one indexed lookup by prefix, then a
 * constant-time comparison of the secret's hash, then the expiry, the run's status, the link and the client.
 */
import crypto from "node:crypto";
import { nanoid } from "nanoid";
import { AGENT_RUN_TOKEN_PREFIX, type AgentRun } from "@ai-orchestrator/shared";
import type { AgentRunTokenWrite, ExternalAgentStore } from "../db/external-agent-store.js";
import { hashSecret } from "./api-key-service.js";

const PREFIX_ID_LENGTH = 16;
const SECRET_BYTES = 32;
const PREFIX_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** Whether a bearer value is shaped like a run token (the gateway tries it as one before a client token). */
export function isAgentRunToken(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(AGENT_RUN_TOKEN_PREFIX);
}

/** The prefix and secret of a well-formed run token, or null. */
export function parseAgentRunToken(token: string): { prefix: string; secret: string } | null {
  if (!isAgentRunToken(token)) return null;
  const rest = token.slice(AGENT_RUN_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  const prefix = rest.slice(0, dot);
  const secret = rest.slice(dot + 1);
  return PREFIX_PATTERN.test(prefix) && SECRET_PATTERN.test(secret) ? { prefix, secret } : null;
}

/** A new token for a run: the full token (shown once) and what the store keeps. */
export function mintAgentRunToken(clientId: string, projectId: string, expiresAt: string): { token: string; stored: AgentRunTokenWrite } {
  const prefix = nanoid(PREFIX_ID_LENGTH);
  const secret = crypto.randomBytes(SECRET_BYTES).toString("base64url");
  return {
    token: `${AGENT_RUN_TOKEN_PREFIX}${prefix}.${secret}`,
    stored: { prefix, hash: hashSecret(secret), clientId, projectId, expiresAt }
  };
}

export type AgentRunTokenResolution =
  /** `projectId`: serve the token only on toolsets in this project. */
  | { ok: true; run: AgentRun; clientId: string; projectId: string; expiresAt: string }
  /**
   * `malformed`: not a run token. `unknown`: no such token, or the secret does not match. `expired`: past its expiry.
   * `ended`: the run is no longer running. `unlinked`: the client is no longer linked to the run's agent.
   * `client_revoked`: the client was revoked or deleted. `client_expired`: the client expired. `client_disabled`: the
   * client's static token is turned off (it signs in with an issuer identity or a CA pin only).
   */
  | { ok: false; reason: AgentRunTokenRefusal };

export type AgentRunTokenRefusal = "malformed" | "unknown" | "expired" | "ended" | "unlinked" | "client_revoked" | "client_expired" | "client_disabled";

/** Resolves a presented run token to its run and client. `now` in ms. */
export async function resolveAgentRunToken(store: Pick<ExternalAgentStore, "findAgentRunToken">, token: string, now: number = Date.now()): Promise<AgentRunTokenResolution> {
  const parsed = parseAgentRunToken(token);
  if (!parsed) return { ok: false, reason: "malformed" };
  const found = await store.findAgentRunToken(parsed.prefix);
  const candidate = Buffer.from(hashSecret(parsed.secret), "hex");
  const expected = Buffer.from(found?.tokenHash ?? "", "hex");
  if (!found || expected.length !== candidate.length || !crypto.timingSafeEqual(expected, candidate)) return { ok: false, reason: "unknown" };
  if (Date.parse(found.expiresAt) <= now) return { ok: false, reason: "expired" };
  if (found.run.status !== "running") return { ok: false, reason: "ended" };
  if (!found.linked) return { ok: false, reason: "unlinked" };
  if (!found.client || found.client.revokedAt) return { ok: false, reason: "client_revoked" };
  if (found.client.expiresAt && Date.parse(found.client.expiresAt) <= now) return { ok: false, reason: "client_expired" };
  if (!found.client.tokenEnabled) return { ok: false, reason: "client_disabled" };
  return { ok: true, run: found.run, clientId: found.clientId, projectId: found.projectId, expiresAt: found.expiresAt };
}
