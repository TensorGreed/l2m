/**
 * v85 — the SQL both stores add to a knowledge base read made for an asker (`accessKeys`): one statement reads the
 * knowledge base's mode, the source lists and the chunks, so a list or mode an admin changes applies to the next search.
 *
 * `chunk` is the chunks table's alias; `keys` is the placeholder of the asker's keys (SQLite: a JSON array text bound
 * to `?`, read with json_each; Postgres: a text[] parameter).
 */
export type KbAccessDialect = "sqlite" | "postgres";

function keyMatch(dialect: KbAccessDialect, keys: string): string {
  return dialect === "sqlite" ? `a.access_key IN (SELECT value FROM json_each(${keys}))` : `a.access_key = ANY(${keys}::text[])`;
}

function perDocument(chunk: string): string {
  return `COALESCE((SELECT kb.document_access FROM knowledge_bases kb WHERE kb.id = ${chunk}.knowledge_base_id), 'everyone') = 'per_document'`;
}

/** True for a chunk the asker may read: an `everyone` knowledge base, or a source whose list holds one of the keys. */
export function kbVisibleSql(dialect: KbAccessDialect, chunk: string, keys: string): string {
  return `(NOT ${perDocument(chunk)} OR EXISTS (SELECT 1 FROM knowledge_base_source_access a
     WHERE a.knowledge_base_id = ${chunk}.knowledge_base_id AND a.source_id = ${chunk}.source_id AND ${keyMatch(dialect, keys)}))`;
}

/** 1 for a chunk of a per-document knowledge base whose source's list lacks `everyone`, else 0. */
export function kbRestrictedSql(chunk: string): string {
  return `CASE WHEN ${perDocument(chunk)} AND NOT EXISTS (SELECT 1 FROM knowledge_base_source_access e
     WHERE e.knowledge_base_id = ${chunk}.knowledge_base_id AND e.source_id = ${chunk}.source_id AND e.access_key = 'everyone') THEN 1 ELSE 0 END`;
}

/** `{ restricted: true }` for a row the restricted expression marked, else nothing. */
export function restrictedField(value: unknown): { restricted?: true } {
  return Number(value ?? 0) === 1 ? { restricted: true } : {};
}

/** The groups a stored single sign-on identity's attributes carry (`attributes_json.groups`), as strings. */
export function ssoGroupsOf(attributesJson: unknown): string[] {
  if (attributesJson === null || attributesJson === undefined) return [];
  let parsed: unknown = attributesJson;
  if (typeof attributesJson === "string") {
    try {
      parsed = JSON.parse(attributesJson);
    } catch {
      return [];
    }
  }
  const groups = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).groups : undefined;
  if (!Array.isArray(groups)) return [];
  return [...new Set(groups.filter((group): group is string => typeof group === "string" && group.trim().length > 0).map((group) => group.trim()))];
}
