/**
 * Phase 13.1 — PostgresStore: Knowledge bases and their chunks/search.
 * Plain functions over a PgContext; PostgresStore delegates here.
 *
 * Chunk order: SQLite lists chunks in rowid (insertion) order; Postgres lists them by `seq`, the identity column v40
 * adds (a batch is inserted in its given order, so `seq` follows it). Every chunk of a batch has the batch's time as
 * created_at, as on SQLite.
 *
 * Keyword search: SQLite ranks with FTS5 bm25(); Postgres matches the v19 `content_tsv` column (to_tsvector
 * 'english') with websearch_to_tsquery and ranks with ts_rank_cd. Both min-max normalise to 0..1, best first. The
 * query is tokenised the same way on both (lower-case [a-z0-9] runs of 2+ characters, any of them may match).
 */
import { randomUUID } from "node:crypto";
import type { AccessOrigin } from "@ai-orchestrator/shared";
import { documentAccessOf, type KnowledgeBaseChunkRecord, type KnowledgeBaseRecord } from "../database.js";
import { SourceAccessConflictError, type KnowledgeBaseReadOptions, type KnowledgeBaseSourceAccessRow, type Store } from "../store.js";
import { kbRestrictedSql, kbVisibleSql, restrictedField, ssoGroupsOf } from "../kb-access-sql.js";
import { parseJsonSafe, toNum, toStr } from "./helpers.js";
import type { PgContext } from "./context.js";
import { clampLimit, LIMIT_MAX } from "../store-limits.js";

interface KnowledgeBaseRow {
  id: string;
  name: string;
  description: string | null;
  project_id: string | null;
  embedder_id: string;
  embedder_config_json: string | null;
  dimensions: number;
  chunk_count: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  document_access: string | null;
}

interface KnowledgeBaseChunkRow {
  id: string;
  knowledge_base_id: string;
  source_id: string | null;
  chunk_index: number;
  content: string;
  metadata_json: string | null;
  vector_json: string;
  created_at: string;
  /** v74 — 1 when written by sensitive work. */
  sensitive?: number | string | null;
  /** v85 — the restricted mark of a read made for an asker. */
  restricted?: number | string | null;
}

/** v74 — `{ sensitive: true }` for a chunk written by sensitive work, else nothing. */
function sensitiveField(value: unknown): { sensitive?: true } {
  return Number(value ?? 0) === 1 ? { sensitive: true } : {};
}

const KB_COLUMNS = `id, name, description, project_id, embedder_id, embedder_config_json, dimensions, chunk_count, created_by, created_at, updated_at, document_access`;

function mapKnowledgeBase(row: KnowledgeBaseRow): KnowledgeBaseRecord {
  return {
    id: toStr(row.id),
    name: toStr(row.name),
    description: row.description ? toStr(row.description) : null,
    projectId: row.project_id ? toStr(row.project_id) : null,
    embedderId: toStr(row.embedder_id),
    embedderConfig: row.embedder_config_json ? ((parseJsonSafe(row.embedder_config_json) as Record<string, unknown>) ?? {}) : {},
    dimensions: toNum(row.dimensions),
    chunkCount: toNum(row.chunk_count),
    createdBy: row.created_by ? toStr(row.created_by) : null,
    createdAt: toStr(row.created_at),
    updatedAt: toStr(row.updated_at),
    documentAccess: documentAccessOf(row.document_access)
  };
}

function metadataOf(raw: string | null): Record<string, unknown> | null {
  return raw ? (parseJsonSafe(raw) as Record<string, unknown>) : null;
}

function mapKnowledgeBaseChunk(row: KnowledgeBaseChunkRow): KnowledgeBaseChunkRecord {
  return {
    id: toStr(row.id),
    knowledgeBaseId: toStr(row.knowledge_base_id),
    sourceId: row.source_id ? toStr(row.source_id) : null,
    chunkIndex: toNum(row.chunk_index),
    content: toStr(row.content),
    metadata: metadataOf(row.metadata_json),
    vector: parseJsonSafe(row.vector_json) as number[],
    createdAt: toStr(row.created_at),
    ...sensitiveField(row.sensitive),
    ...restrictedField(row.restricted)
  };
}

export async function createKnowledgeBase(ctx: PgContext, input: Parameters<Store["createKnowledgeBase"]>[0]): Promise<void> {
  const now = new Date().toISOString();
  await ctx.execute(
    `INSERT INTO knowledge_bases (
       id, name, description, project_id, embedder_id, embedder_config_json,
       dimensions, chunk_count, created_by, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $9)`,
    [
      input.id,
      input.name,
      input.description ?? null,
      input.projectId ?? null,
      input.embedderId,
      input.embedderConfig ? JSON.stringify(input.embedderConfig) : null,
      input.dimensions ?? 0,
      input.createdBy ?? null,
      now
    ]
  );
}

/** True when the patch had a field to set (as SQLite: also when no row has that id). */
export async function updateKnowledgeBase(ctx: PgContext, id: string, patch: Parameters<Store["updateKnowledgeBase"]>[1]): Promise<boolean> {
  const fields: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown) => {
    params.push(value);
    fields.push(`${column} = $${params.length}`);
  };
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.description !== undefined) set("description", patch.description);
  if (patch.embedderConfig !== undefined) set("embedder_config_json", JSON.stringify(patch.embedderConfig));
  if (patch.dimensions !== undefined) set("dimensions", patch.dimensions);
  if (patch.documentAccess !== undefined) set("document_access", documentAccessOf(patch.documentAccess));
  if (fields.length === 0) return false;
  set("updated_at", new Date().toISOString());
  params.push(id);
  await ctx.execute(`UPDATE knowledge_bases SET ${fields.join(", ")} WHERE id = $${params.length}`, params);
  return true;
}

export async function deleteKnowledgeBase(ctx: PgContext, id: string): Promise<boolean> {
  await ctx.withTransaction(async (client) => {
    await client.query(`DELETE FROM knowledge_base_source_access WHERE knowledge_base_id = $1`, [id]);
    await client.query(`DELETE FROM knowledge_base_chunks WHERE knowledge_base_id = $1`, [id]);
    await client.query(`DELETE FROM knowledge_bases WHERE id = $1`, [id]);
  });
  return true;
}

export async function getKnowledgeBase(ctx: PgContext, id: string): Promise<KnowledgeBaseRecord | null> {
  const row = await ctx.queryOne<KnowledgeBaseRow>(`SELECT ${KB_COLUMNS} FROM knowledge_bases WHERE id = $1`, [id]);
  return row ? mapKnowledgeBase(row) : null;
}

export async function listKnowledgeBases(ctx: PgContext, filter: { projectId?: string } = {}): Promise<KnowledgeBaseRecord[]> {
  const rows = filter.projectId
    ? await ctx.query<KnowledgeBaseRow>(`SELECT ${KB_COLUMNS} FROM knowledge_bases WHERE project_id = $1 ORDER BY name COLLATE "C", created_at, id COLLATE "C"`, [filter.projectId])
    : await ctx.query<KnowledgeBaseRow>(`SELECT ${KB_COLUMNS} FROM knowledge_bases ORDER BY name COLLATE "C", created_at, id COLLATE "C"`);
  return rows.map(mapKnowledgeBase);
}

/**
 * Bulk insert of pre-embedded chunks. The dimensions lock on the first insert when still 0; later inserts must match.
 * One transaction holding the knowledge base row, so two concurrent first inserts cannot lock different dimensions.
 */
export async function addKnowledgeBaseChunks(ctx: PgContext, input: Parameters<Store["addKnowledgeBaseChunks"]>[0]): Promise<{ inserted: number; dimensions: number }> {
  return ctx.withTransaction(async (client) => {
    const kbRow = (await client.query<KnowledgeBaseRow>(`SELECT ${KB_COLUMNS} FROM knowledge_bases WHERE id = $1 FOR UPDATE`, [input.knowledgeBaseId])).rows[0];
    if (!kbRow) throw new Error(`Knowledge base not found: ${input.knowledgeBaseId}`);
    const kb = mapKnowledgeBase(kbRow);
    if (input.chunks.length === 0) return { inserted: 0, dimensions: kb.dimensions };

    const expectedDims = kb.dimensions > 0 ? kb.dimensions : input.chunks[0]!.vector.length;
    for (const c of input.chunks) {
      if (c.vector.length !== expectedDims) {
        throw new Error(`Vector dimension mismatch: expected ${expectedDims}, got ${c.vector.length} (chunk ${c.chunkIndex})`);
      }
    }

    const now = new Date().toISOString();
    // v85 — the access check and rows under the knowledge base's row lock, with the chunks.
    if (input.access) {
      const keys = [...new Set(input.access.keys)].sort();
      for (const sourceId of new Set(input.chunks.map((c) => c.sourceId ?? null))) {
        if (sourceId === null) throw new Error("Every chunk added with an access list needs a source id");
        const hasChunks = (await client.query(`SELECT 1 FROM knowledge_base_chunks WHERE knowledge_base_id = $1 AND source_id = $2 LIMIT 1`, [input.knowledgeBaseId, sourceId])).rows.length > 0;
        if (hasChunks && input.access.existing === "require_same") {
          const current = (await client.query<{ access_key: string }>(
            `SELECT access_key FROM knowledge_base_source_access WHERE knowledge_base_id = $1 AND source_id = $2 ORDER BY access_key COLLATE "C"`,
            [input.knowledgeBaseId, sourceId]
          )).rows.map((row) => toStr(row.access_key));
          if (current.length !== keys.length || current.some((key, index) => key !== keys[index])) throw new SourceAccessConflictError(sourceId);
          continue;
        }
        await setSourceAccess(client, { knowledgeBaseId: input.knowledgeBaseId, sourceId, keys, origin: input.access.origin, createdBy: input.access.createdBy ?? null }, now);
      }
    }
    await client.query(
      `INSERT INTO knowledge_base_chunks (id, knowledge_base_id, source_id, chunk_index, content, metadata_json, vector_json, created_at, sensitive)
       SELECT c.id, $1, c.source_id, c.chunk_index, c.content, c.metadata_json, c.vector_json, $2::timestamptz, $9::integer
         FROM unnest($3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[])
              WITH ORDINALITY AS c(id, source_id, chunk_index, content, metadata_json, vector_json, ord)
        ORDER BY c.ord`,
      [
        input.knowledgeBaseId,
        now,
        input.chunks.map((c) => c.id ?? `kbc_${randomUUID()}`),
        input.chunks.map((c) => c.sourceId ?? null),
        input.chunks.map((c) => c.chunkIndex),
        input.chunks.map((c) => c.content),
        input.chunks.map((c) => (c.metadata ? JSON.stringify(c.metadata) : null)),
        input.chunks.map((c) => JSON.stringify(c.vector)),
        input.sensitive === true ? 1 : 0
      ]
    );
    await client.query(
      `UPDATE knowledge_bases
          SET dimensions = CASE WHEN dimensions = 0 THEN $1 ELSE dimensions END,
              chunk_count = (SELECT COUNT(*) FROM knowledge_base_chunks WHERE knowledge_base_id = $2),
              updated_at = $3
        WHERE id = $2`,
      [expectedDims, input.knowledgeBaseId, now]
    );
    return { inserted: input.chunks.length, dimensions: expectedDims };
  });
}

/** Every chunk of a knowledge base, in insertion order (see the module note). */
export async function listKnowledgeBaseChunks(ctx: PgContext, knowledgeBaseId: string, options: KnowledgeBaseReadOptions = {}): Promise<KnowledgeBaseChunkRecord[]> {
  if (!options.accessKeys) {
    const rows = await ctx.query<KnowledgeBaseChunkRow>(
      `SELECT id, knowledge_base_id, source_id, chunk_index, content, metadata_json, vector_json, created_at, sensitive
         FROM knowledge_base_chunks WHERE knowledge_base_id = $1 ORDER BY seq`,
      [knowledgeBaseId]
    );
    return rows.map(mapKnowledgeBaseChunk);
  }
  const rows = await ctx.query<KnowledgeBaseChunkRow>(
    `SELECT c.id, c.knowledge_base_id, c.source_id, c.chunk_index, c.content, c.metadata_json, c.vector_json, c.created_at, c.sensitive,
            ${kbRestrictedSql("c")} AS restricted
       FROM knowledge_base_chunks c WHERE c.knowledge_base_id = $1 AND ${kbVisibleSql("postgres", "c", "$2")} ORDER BY c.seq`,
    [knowledgeBaseId, [...options.accessKeys]]
  );
  return rows.map(mapKnowledgeBaseChunk);
}

/** The same tokens SQLite's FTS5 query is built from: lower-case [a-z0-9] runs of at least 2 characters. */
export function searchTokens(userQuery: string): string[] {
  return userQuery
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
}

/** websearch_to_tsquery text matching any token: each token quoted (so `or` stays a word), joined with `or`. */
export function buildWebsearchQuery(userQuery: string): string {
  return searchTokens(userQuery).map((token) => `"${token}"`).join(" or ");
}

export async function bm25SearchKnowledgeBase(ctx: PgContext, input: { knowledgeBaseId: string; query: string; topK: number } & KnowledgeBaseReadOptions): Promise<Array<{
  id: string;
  sourceId: string | null;
  chunkIndex: number;
  content: string;
  metadata: Record<string, unknown> | null;
  score: number;
  sensitive?: true;
  restricted?: true;
}>> {
  const websearch = buildWebsearchQuery(input.query);
  if (!websearch) return [];
  const limit = Math.min(Math.max(input.topK, 1), 200);
  const rows = await ctx.query<{
    id: string;
    source_id: string | null;
    chunk_index: number;
    content: string;
    metadata_json: string | null;
    raw_score: number;
    sensitive: number | string | null;
    restricted?: number | string | null;
  }>(
    // v85 — the access filter is inside the ranked query, so hidden sources never take a place in the LIMIT.
    `SELECT c.id, c.source_id, c.chunk_index, c.content, c.metadata_json, c.sensitive, ts_rank_cd(c.content_tsv, q.query) AS raw_score
            ${input.accessKeys ? `, ${kbRestrictedSql("c")} AS restricted` : ""}
       FROM knowledge_base_chunks c, websearch_to_tsquery('english', $1) AS q(query)
      WHERE c.knowledge_base_id = $2 AND c.content_tsv @@ q.query${input.accessKeys ? ` AND ${kbVisibleSql("postgres", "c", "$4")}` : ""}
      ORDER BY raw_score DESC, c.seq
      LIMIT $3`,
    input.accessKeys ? [websearch, input.knowledgeBaseId, limit, [...input.accessKeys]] : [websearch, input.knowledgeBaseId, limit]
  );
  if (rows.length === 0) return [];
  // Higher is better already; min-max normalise to [0, 1] as SQLite does with its negated bm25. ts_rank_cd is coarser
  // than bm25 and often ties: tied best rows all score 1 (SQLite's distinct bm25 values put its best row at 1 too).
  const scores = rows.map((row) => toNum(row.raw_score));
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  if (max === min) {
    return rows.map((row) => ({
      id: toStr(row.id),
      sourceId: row.source_id ? toStr(row.source_id) : null,
      chunkIndex: toNum(row.chunk_index),
      content: toStr(row.content),
      metadata: metadataOf(row.metadata_json),
      score: 1,
      ...sensitiveField(row.sensitive),
      ...restrictedField(row.restricted)
    }));
  }
  const range = max - min;
  return rows.map((row, index) => ({
    id: toStr(row.id),
    sourceId: row.source_id ? toStr(row.source_id) : null,
    chunkIndex: toNum(row.chunk_index),
    content: toStr(row.content),
    metadata: metadataOf(row.metadata_json),
    score: (scores[index]! - min) / range,
    ...sensitiveField(row.sensitive),
    ...restrictedField(row.restricted)
  }));
}

/** Preview chunks for the UI: content and metadata, no vectors. */
export async function listKnowledgeBaseChunkPreviews(ctx: PgContext, input: { knowledgeBaseId: string; limit?: number; sourceId?: string } & KnowledgeBaseReadOptions): Promise<Array<{
  id: string; sourceId: string | null; chunkIndex: number; content: string;
  metadata: Record<string, unknown> | null; createdAt: string;
}>> {
  const limit = clampLimit(input.limit, { fallback: 50, max: LIMIT_MAX.knowledgeBaseChunkPreviews });
  const params: unknown[] = [input.knowledgeBaseId];
  let where = `knowledge_base_id = $1`;
  if (input.sourceId) {
    params.push(input.sourceId);
    where += ` AND source_id = $2`;
  }
  if (input.accessKeys) {
    params.push([...input.accessKeys]);
    where += ` AND ${kbVisibleSql("postgres", "knowledge_base_chunks", `$${params.length}`)}`;
  }
  params.push(limit);
  const rows = await ctx.query<{
    id: string; source_id: string | null; chunk_index: number; content: string;
    metadata_json: string | null; created_at: string;
  }>(
    `SELECT id, source_id, chunk_index, content, metadata_json, created_at
       FROM knowledge_base_chunks WHERE ${where} ORDER BY chunk_index, seq LIMIT $${params.length}`,
    params
  );
  return rows.map((row) => ({
    id: toStr(row.id),
    sourceId: row.source_id ? toStr(row.source_id) : null,
    chunkIndex: toNum(row.chunk_index),
    content: toStr(row.content),
    metadata: metadataOf(row.metadata_json),
    createdAt: toStr(row.created_at)
  }));
}

/** Deletes one source's chunks and returns how many there were. */
export async function deleteKnowledgeBaseChunksBySource(ctx: PgContext, input: { knowledgeBaseId: string; sourceId: string }): Promise<number> {
  return ctx.withTransaction(async (client) => {
    await client.query(`DELETE FROM knowledge_base_source_access WHERE knowledge_base_id = $1 AND source_id = $2`, [input.knowledgeBaseId, input.sourceId]);
    const deleted = await client.query(
      `DELETE FROM knowledge_base_chunks WHERE knowledge_base_id = $1 AND source_id = $2`,
      [input.knowledgeBaseId, input.sourceId]
    );
    await client.query(
      `UPDATE knowledge_bases SET chunk_count = (SELECT COUNT(*) FROM knowledge_base_chunks WHERE knowledge_base_id = $1), updated_at = $2 WHERE id = $1`,
      [input.knowledgeBaseId, new Date().toISOString()]
    );
    return deleted.rowCount ?? 0;
  });
}

/** Distinct source ids of a knowledge base with chunk counts. */
export async function listKnowledgeBaseSources(ctx: PgContext, knowledgeBaseId: string, options: KnowledgeBaseReadOptions = {}): Promise<Array<{ sourceId: string; chunkCount: number }>> {
  const rows = await ctx.query<{ source_id: string | null; cnt: string }>(
    `SELECT source_id, COUNT(*) AS cnt FROM knowledge_base_chunks
      WHERE knowledge_base_id = $1 AND source_id IS NOT NULL${options.accessKeys ? ` AND ${kbVisibleSql("postgres", "knowledge_base_chunks", "$2")}` : ""}
      GROUP BY source_id ORDER BY source_id COLLATE "C"`,
    options.accessKeys ? [knowledgeBaseId, [...options.accessKeys]] : [knowledgeBaseId]
  );
  return rows.map((row) => ({
    sourceId: row.source_id ? toStr(row.source_id) : "(unsourced)",
    chunkCount: toNum(row.cnt)
  }));
}

// v85 — per-document access.

type Queryable = { query: PgContext["pool"]["query"] };

async function setSourceAccess(
  client: Queryable,
  input: { knowledgeBaseId: string; sourceId: string; keys: readonly string[]; origin: AccessOrigin; createdBy: string | null },
  now: string
): Promise<void> {
  await client.query(`DELETE FROM knowledge_base_source_access WHERE knowledge_base_id = $1 AND source_id = $2 AND origin = $3`, [input.knowledgeBaseId, input.sourceId, input.origin]);
  const keys = [...new Set(input.keys)];
  if (keys.length === 0) return;
  // A key the other origin holds already stays that origin's row.
  await client.query(
    `INSERT INTO knowledge_base_source_access (knowledge_base_id, source_id, access_key, origin, created_by, created_at)
     SELECT $1, $2, k, $3, $4, $5::timestamptz FROM unnest($6::text[]) AS k
     ON CONFLICT (knowledge_base_id, source_id, access_key) DO NOTHING`,
    [input.knowledgeBaseId, input.sourceId, input.origin, input.createdBy, now, keys]
  );
}

export async function setKnowledgeBaseSourceAccess(ctx: PgContext, input: Parameters<Store["setKnowledgeBaseSourceAccess"]>[0]): Promise<void> {
  const now = new Date().toISOString();
  await ctx.withTransaction(async (client) => {
    await setSourceAccess(client, { ...input, createdBy: input.createdBy ?? null }, now);
  });
}

export async function listKnowledgeBaseSourceAccess(ctx: PgContext, knowledgeBaseId: string, sourceId?: string): Promise<KnowledgeBaseSourceAccessRow[]> {
  const rows = await ctx.query<{ source_id: string; access_key: string; origin: string; created_by: string | null; created_at: string }>(
    `SELECT source_id, access_key, origin, created_by, created_at FROM knowledge_base_source_access
      WHERE knowledge_base_id = $1${sourceId !== undefined ? " AND source_id = $2" : ""}
      ORDER BY source_id COLLATE "C", access_key COLLATE "C"`,
    sourceId !== undefined ? [knowledgeBaseId, sourceId] : [knowledgeBaseId]
  );
  return rows.map((row) => ({
    sourceId: toStr(row.source_id),
    accessKey: toStr(row.access_key),
    origin: toStr(row.origin) === "source" ? "source" : "manual",
    createdBy: row.created_by ? toStr(row.created_by) : null,
    createdAt: new Date(row.created_at).toISOString()
  }));
}

const SOURCES_WITHOUT_ACCESS = `SELECT DISTINCT c.source_id FROM knowledge_base_chunks c
  WHERE c.knowledge_base_id = $1 AND c.source_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM knowledge_base_source_access a WHERE a.knowledge_base_id = c.knowledge_base_id AND a.source_id = c.source_id)`;

export async function countKnowledgeBaseSourcesWithoutAccess(ctx: PgContext, knowledgeBaseId: string): Promise<number> {
  const row = await ctx.queryOne<{ n: string }>(`SELECT COUNT(*) AS n FROM (${SOURCES_WITHOUT_ACCESS}) s`, [knowledgeBaseId]);
  return row ? toNum(row.n) : 0;
}

export async function grantKnowledgeBaseSourcesWithoutAccess(ctx: PgContext, input: Parameters<Store["grantKnowledgeBaseSourcesWithoutAccess"]>[0]): Promise<number> {
  const keys = [...new Set(input.keys)];
  const now = new Date().toISOString();
  return ctx.withTransaction(async (client) => {
    const inserted = await client.query<{ source_id: string }>(
      `INSERT INTO knowledge_base_source_access (knowledge_base_id, source_id, access_key, origin, created_by, created_at)
       SELECT $1, s.source_id, k, 'manual', $2, $3::timestamptz FROM (${SOURCES_WITHOUT_ACCESS}) s CROSS JOIN unnest($4::text[]) AS k
       ON CONFLICT (knowledge_base_id, source_id, access_key) DO NOTHING
       RETURNING source_id`,
      [input.knowledgeBaseId, input.createdBy ?? null, now, keys]
    );
    return new Set(inserted.rows.map((row) => toStr(row.source_id))).size;
  });
}

export async function anyPerDocumentKnowledgeBase(ctx: PgContext): Promise<boolean> {
  return (await ctx.queryOne(`SELECT 1 AS one FROM knowledge_bases WHERE document_access = 'per_document' LIMIT 1`)) !== null;
}

export async function listRetrievalPrincipalGroups(ctx: PgContext, principal: string): Promise<string[]> {
  const rows = await ctx.query<{ group_name: string }>(`SELECT group_name FROM retrieval_principal_groups WHERE principal = $1 ORDER BY group_name COLLATE "C"`, [principal]);
  return rows.map((row) => toStr(row.group_name));
}

export async function listAllRetrievalPrincipalGroups(ctx: PgContext): Promise<Array<{ principal: string; groups: string[] }>> {
  const rows = await ctx.query<{ principal: string; group_name: string }>(
    `SELECT principal, group_name FROM retrieval_principal_groups ORDER BY principal COLLATE "C", group_name COLLATE "C"`
  );
  const byPrincipal = new Map<string, string[]>();
  for (const row of rows) {
    const list = byPrincipal.get(toStr(row.principal)) ?? [];
    list.push(toStr(row.group_name));
    byPrincipal.set(toStr(row.principal), list);
  }
  return [...byPrincipal].map(([principal, groups]) => ({ principal, groups }));
}

export async function setRetrievalPrincipalGroups(ctx: PgContext, input: Parameters<Store["setRetrievalPrincipalGroups"]>[0]): Promise<void> {
  const now = new Date().toISOString();
  await ctx.withTransaction(async (client) => {
    await client.query(`DELETE FROM retrieval_principal_groups WHERE principal = $1`, [input.principal]);
    const groups = [...new Set(input.groups)];
    if (groups.length === 0) return;
    await client.query(
      `INSERT INTO retrieval_principal_groups (principal, group_name, created_by, created_at)
       SELECT $1, g, $2, $3::timestamptz FROM unnest($4::text[]) AS g`,
      [input.principal, input.createdBy ?? null, now, groups]
    );
  });
}

export async function listSsoGroupsOfUser(ctx: PgContext, userId: string): Promise<Array<{ provider: string; groups: string[]; updatedAt: string }>> {
  const rows = await ctx.query<{ provider: string; attributes_json: string | null; updated_at: string | Date }>(
    `SELECT provider, attributes_json, updated_at FROM sso_identities WHERE user_id = $1 ORDER BY provider COLLATE "C", subject COLLATE "C"`,
    [userId]
  );
  return rows.map((row) => ({
    provider: toStr(row.provider),
    groups: ssoGroupsOf(row.attributes_json),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : toStr(row.updated_at)
  }));
}

export async function setExecutionRetrieval(ctx: PgContext, executionId: string, input: { askerJson: string | null; restrictedRead: boolean }): Promise<void> {
  await ctx.execute(
    `UPDATE execution_history SET retrieval_asker_json = COALESCE($1, retrieval_asker_json), restricted_read = GREATEST(restricted_read, $2) WHERE id = $3`,
    [input.askerJson, input.restrictedRead ? 1 : 0, executionId]
  );
}

export async function getExecutionRetrieval(ctx: PgContext, executionId: string): Promise<{ askerJson: string | null; restrictedRead: boolean } | null> {
  const row = await ctx.queryOne<{ retrieval_asker_json: string | null; restricted_read: number | string | null }>(
    `SELECT retrieval_asker_json, restricted_read FROM execution_history WHERE id = $1`,
    [executionId]
  );
  return row ? { askerJson: row.retrieval_asker_json ? toStr(row.retrieval_asker_json) : null, restrictedRead: Number(row.restricted_read ?? 0) === 1 } : null;
}
