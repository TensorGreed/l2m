/**
 * v85 — per-document access for knowledge bases in the editor: access keys (`everyone`, `user:<id>`, `group:<name>`,
 * `client:<id>`), how a key reads, and a trigger's "retrieve as" (who its runs retrieve documents for when nobody
 * signed in started them). The server checks every key again; these helpers only keep the forms honest.
 */
import type { KnowledgeBaseAccessOptions } from "./api";

export const ACCESS_EVERYONE = "everyone";
const KEY_PATTERN = /^(user|group|client):\S(?:.*\S)?$/;
const MAX_KEY_LENGTH = 200;

/** Whether `key` is an access key the server accepts. */
export function isAccessKey(key: string): boolean {
  if (key === ACCESS_EVERYONE) return true;
  // eslint-disable-next-line no-control-regex
  return key.length <= MAX_KEY_LENGTH && KEY_PATTERN.test(key) && !/[\u0000-\u001f\u007f]/.test(key);
}

/** A list with each key once, in order. */
export function addAccessKey(list: readonly string[], key: string): string[] {
  const trimmed = key.trim();
  if (!trimmed || list.includes(trimmed)) return [...list];
  return [...list, trimmed];
}

/** How a key reads: Everyone, a person's email, a group's name, a gateway client's name. */
export function describeAccessKey(key: string, options?: KnowledgeBaseAccessOptions | null, selfKey?: string): string {
  if (key === ACCESS_EVERYONE) return "Everyone";
  if (selfKey && key === selfKey) return "Only me";
  if (key.startsWith("group:")) return `Group: ${key.slice("group:".length)}`;
  if (key.startsWith("user:")) {
    const user = options?.users.find((entry) => entry.key === key);
    if (user) return user.kind === "service_account" ? `Service account: ${user.email}` : user.email;
    return `Person ${key.slice("user:".length)}`;
  }
  if (key.startsWith("client:")) {
    const client = options?.clients.find((entry) => entry.key === key);
    return `Gateway client: ${client?.name ?? key.slice("client:".length)}`;
  }
  return key;
}

/** Parses a comma-separated list of keys; malformed ones are returned apart so the form can say which. */
export function parseAccessKeys(text: string): { keys: string[]; invalid: string[] } {
  const keys: string[] = [];
  const invalid: string[] = [];
  for (const part of text.split(",")) {
    const key = part.trim();
    if (!key) continue;
    if (isAccessKey(key)) {
      if (!keys.includes(key)) keys.push(key);
    } else invalid.push(key);
  }
  return { keys, invalid };
}

/** A trigger's "retrieve as" value: `group:<name>` or `user:<service account id>`; blank when none. */
export function readRetrieveAs(config: Record<string, unknown>): string {
  return typeof config.retrieveAs === "string" ? config.retrieveAs : "";
}

/** Whether a retrieve-as value is one the server accepts (a group, or a user id it checks is a service account). */
export function isRetrieveAsValue(value: string): boolean {
  return (value.startsWith("group:") || value.startsWith("user:")) && isAccessKey(value);
}

/**
 * The config with the trigger's retrieve-as set (or removed when blank). Its binding is dropped, so an admin's save
 * binds the setting to the trigger as it is then.
 */
export function withRetrieveAs(config: Record<string, unknown>, value: string): Record<string, unknown> {
  const next = { ...config };
  const trimmed = value.trim();
  if (trimmed) next.retrieveAs = trimmed;
  else delete next.retrieveAs;
  delete next.retrieveAsFor;
  return next;
}
