/**
 * v83 — the workload-identity part of the Store contract: trusted issuers and the issuer + subject pairs that map a
 * token to a gateway client. Both stores run this SQL through the SCIM executor (`?` placeholders; Postgres numbers
 * them), so they cannot drift: SQLite in database.ts, Postgres in postgres-store.ts. The two mcp_clients columns of
 * v83 (token_enabled, cert_issuer_cas_json) are read and written with the rest of the client row.
 */
import type { McpClientCaPin, McpFederatedIdentity, McpTrustedIssuer } from "@ai-orchestrator/shared";
import { isUniqueViolation, type ScimSqlExecutor } from "./scim-store.js";

type Row = Record<string, unknown>;

export interface McpTrustedIssuerWrite {
  id: string;
  name: string;
  issuer: string;
  jwksUri: string | null;
  audiences: string[];
  subjectClaim: string;
  requireAtJwt: boolean;
  enabled: boolean;
  createdBy: string | null;
  now: string;
}

export type McpTrustedIssuerPatch = Partial<Pick<McpTrustedIssuer, "name" | "jwksUri" | "audiences" | "subjectClaim" | "requireAtJwt" | "enabled">>;

export type McpTrustedIssuerDeleteOutcome = { status: "deleted"; identities: number } | { status: "not_found" } | { status: "in_use"; identities: number };

export type McpFederatedIdentitiesReplaceOutcome =
  | { status: "replaced"; identities: McpFederatedIdentity[] }
  /** Another client already holds this issuer + subject: one workload authenticates as one client. */
  | { status: "taken"; issuerId: string; subject: string; clientId: string | null };

export interface McpIdentityStore {
  listMcpTrustedIssuers(): Promise<McpTrustedIssuer[]>;
  getMcpTrustedIssuer(id: string): Promise<McpTrustedIssuer | null>;
  /** `duplicate`: an issuer with the same `issuer` URL exists. */
  createMcpTrustedIssuer(input: McpTrustedIssuerWrite): Promise<{ status: "created"; issuer: McpTrustedIssuer } | { status: "duplicate" }>;
  updateMcpTrustedIssuer(id: string, patch: McpTrustedIssuerPatch, now: string): Promise<McpTrustedIssuer | null>;
  /**
   * Deletes the issuer. While identities name it, only `force` deletes it, together with those identities (atomically);
   * without it the answer is `in_use` and nothing changes.
   */
  deleteMcpTrustedIssuer(id: string, options: { force: boolean }): Promise<McpTrustedIssuerDeleteOutcome>;
  /** Identities of one client, of one issuer, or all of them; ordered by client, issuer and subject. */
  listMcpClientFederatedIdentities(filter?: { clientId?: string; issuerId?: string }): Promise<McpFederatedIdentity[]>;
  /** Replaces a client's identities in one transaction; nothing changes when one is held by another client. */
  replaceMcpClientFederatedIdentities(
    clientId: string,
    identities: ReadonlyArray<{ issuerId: string; subject: string }>,
    now: string
  ): Promise<McpFederatedIdentitiesReplaceOutcome>;
  /** The client an issuer + subject pair maps to, or null. */
  findMcpClientIdByFederatedIdentity(issuerId: string, subject: string): Promise<string | null>;
}

export const SQLITE_MCP_IDENTITY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mcp_trusted_issuers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    issuer TEXT NOT NULL UNIQUE,
    jwks_uri TEXT,
    audiences_json TEXT NOT NULL DEFAULT '[]',
    subject_claim TEXT NOT NULL DEFAULT 'sub',
    require_at_jwt INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mcp_client_federated_identities (
    client_id TEXT NOT NULL,
    issuer_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (issuer_id, subject)
  );
  CREATE INDEX IF NOT EXISTS idx_mcp_client_fed_client ON mcp_client_federated_identities(client_id);
`;

const str = (value: unknown): string => (typeof value === "string" ? value : value instanceof Date ? value.toISOString() : String(value ?? ""));
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : str(value));

function stringList(value: unknown): string[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Byte-order ordering on both stores: SQLite compares TEXT by bytes already (BINARY); Postgres needs the "C" collation.
 * The executor's SQL is shared, so the marker is filled per store by `withCollation`.
 */
const COLLATE = "/*collate*/";

const ISSUER_COLUMNS = "id, name, issuer, jwks_uri, audiences_json, subject_claim, require_at_jwt, enabled, created_by, created_at, updated_at";

function issuerFromRow(row: Row): McpTrustedIssuer {
  return {
    id: str(row.id),
    name: str(row.name),
    issuer: str(row.issuer),
    jwksUri: strOrNull(row.jwks_uri),
    audiences: stringList(row.audiences_json),
    subjectClaim: str(row.subject_claim) || "sub",
    requireAtJwt: Number(row.require_at_jwt) === 1,
    enabled: Number(row.enabled) === 1,
    createdBy: strOrNull(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at)
  };
}

function identityFromRow(row: Row): McpFederatedIdentity {
  return { clientId: str(row.client_id), issuerId: str(row.issuer_id), subject: str(row.subject), createdAt: str(row.created_at) };
}

export function createMcpIdentitySqlStore(db: ScimSqlExecutor): McpIdentityStore {
  const getIssuer = async (id: string): Promise<McpTrustedIssuer | null> => {
    const rows = await db.all(`SELECT ${ISSUER_COLUMNS} FROM mcp_trusted_issuers WHERE id = ?`, [id]);
    return rows[0] ? issuerFromRow(rows[0]) : null;
  };
  const countIdentities = async (issuerId: string): Promise<number> => {
    const rows = await db.all(`SELECT COUNT(*) AS n FROM mcp_client_federated_identities WHERE issuer_id = ?`, [issuerId]);
    return Number(rows[0]?.n ?? 0);
  };
  const listIdentities = async (filter: { clientId?: string; issuerId?: string } = {}): Promise<McpFederatedIdentity[]> => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.clientId !== undefined) {
      where.push("client_id = ?");
      params.push(filter.clientId);
    }
    if (filter.issuerId !== undefined) {
      where.push("issuer_id = ?");
      params.push(filter.issuerId);
    }
    const rows = await db.all(
      `SELECT client_id, issuer_id, subject, created_at FROM mcp_client_federated_identities
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY client_id${COLLATE}, issuer_id${COLLATE}, subject${COLLATE}`,
      params
    );
    return rows.map(identityFromRow);
  };

  return {
    async listMcpTrustedIssuers() {
      const rows = await db.all(`SELECT ${ISSUER_COLUMNS} FROM mcp_trusted_issuers ORDER BY created_at, id${COLLATE}`);
      return rows.map(issuerFromRow);
    },

    getMcpTrustedIssuer: getIssuer,

    async createMcpTrustedIssuer(input) {
      try {
        await db.run(
          `INSERT INTO mcp_trusted_issuers (${ISSUER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            input.id,
            input.name,
            input.issuer,
            input.jwksUri,
            JSON.stringify(input.audiences),
            input.subjectClaim,
            input.requireAtJwt ? 1 : 0,
            input.enabled ? 1 : 0,
            input.createdBy,
            input.now,
            input.now
          ]
        );
      } catch (error) {
        if (isUniqueViolation(error)) return { status: "duplicate" };
        throw error;
      }
      return { status: "created", issuer: (await getIssuer(input.id))! };
    },

    async updateMcpTrustedIssuer(id, patch, now) {
      const fields: string[] = [];
      const params: unknown[] = [];
      const set = (column: string, value: unknown) => {
        fields.push(`${column} = ?`);
        params.push(value);
      };
      if (patch.name !== undefined) set("name", patch.name);
      if (patch.jwksUri !== undefined) set("jwks_uri", patch.jwksUri);
      if (patch.audiences !== undefined) set("audiences_json", JSON.stringify(patch.audiences));
      if (patch.subjectClaim !== undefined) set("subject_claim", patch.subjectClaim);
      if (patch.requireAtJwt !== undefined) set("require_at_jwt", patch.requireAtJwt ? 1 : 0);
      if (patch.enabled !== undefined) set("enabled", patch.enabled ? 1 : 0);
      set("updated_at", now);
      const changed = await db.run(`UPDATE mcp_trusted_issuers SET ${fields.join(", ")} WHERE id = ?`, [...params, id]);
      return changed > 0 ? await getIssuer(id) : null;
    },

    async deleteMcpTrustedIssuer(id, options) {
      if (options.force) {
        const [identities = 0, deleted = 0] = await db.batch([
          { sql: `DELETE FROM mcp_client_federated_identities WHERE issuer_id = ?`, params: [id] },
          { sql: `DELETE FROM mcp_trusted_issuers WHERE id = ?`, params: [id] }
        ]);
        return deleted > 0 ? { status: "deleted", identities } : { status: "not_found" };
      }
      // One statement: an identity added meanwhile on another instance keeps the issuer.
      const deleted = await db.run(
        `DELETE FROM mcp_trusted_issuers WHERE id = ? AND NOT EXISTS (SELECT 1 FROM mcp_client_federated_identities WHERE issuer_id = ?)`,
        [id, id]
      );
      if (deleted > 0) return { status: "deleted", identities: 0 };
      if (!(await getIssuer(id))) return { status: "not_found" };
      return { status: "in_use", identities: await countIdentities(id) };
    },

    listMcpClientFederatedIdentities: listIdentities,

    async replaceMcpClientFederatedIdentities(clientId, identities, now) {
      try {
        await db.batch([
          { sql: `DELETE FROM mcp_client_federated_identities WHERE client_id = ?`, params: [clientId] },
          ...identities.map((identity) => ({
            sql: `INSERT INTO mcp_client_federated_identities (client_id, issuer_id, subject, created_at) VALUES (?, ?, ?, ?)`,
            params: [clientId, identity.issuerId, identity.subject, now]
          }))
        ]);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // The batch rolled back. Name the first pair another client holds.
        for (const identity of identities) {
          const holder = await db.all(`SELECT client_id FROM mcp_client_federated_identities WHERE issuer_id = ? AND subject = ?`, [
            identity.issuerId,
            identity.subject
          ]);
          if (holder[0] && str(holder[0].client_id) !== clientId) {
            return { status: "taken", issuerId: identity.issuerId, subject: identity.subject, clientId: str(holder[0].client_id) };
          }
        }
        const first = identities[0]!;
        return { status: "taken", issuerId: first.issuerId, subject: first.subject, clientId: null };
      }
      return { status: "replaced", identities: await listIdentities({ clientId }) };
    },

    async findMcpClientIdByFederatedIdentity(issuerId, subject) {
      const rows = await db.all(`SELECT client_id FROM mcp_client_federated_identities WHERE issuer_id = ? AND subject = ?`, [issuerId, subject]);
      return rows[0] ? str(rows[0].client_id) : null;
    }
  };
}

/** The shared SQL with the collation marker replaced for one store. */
export function withCollation(executor: ScimSqlExecutor, dialect: "sqlite" | "postgres"): ScimSqlExecutor {
  const fix = (sql: string) => sql.split(COLLATE).join(dialect === "postgres" ? ` COLLATE "C"` : "");
  return {
    all: (sql, params) => executor.all(fix(sql), params),
    run: (sql, params) => executor.run(fix(sql), params),
    batch: (statements) => executor.batch(statements.map((statement) => ({ ...statement, sql: fix(statement.sql) })))
  };
}

/** v83 — `mcp_clients.cert_issuer_cas_json` as CA pins; anything that is not one reads as absent. */
export function parseStoredCaPins(value: unknown): McpClientCaPin[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      if (typeof record.pem !== "string" || typeof record.fingerprint256 !== "string") return [];
      return [{ pem: record.pem, fingerprint256: record.fingerprint256, subject: typeof record.subject === "string" ? record.subject : "" }];
    });
  } catch {
    return [];
  }
}

/** v83 — `mcp_clients.token_enabled`: on unless stored as 0 (every client from before v83 reads as on). */
export function storedTokenEnabled(value: unknown): boolean {
  return value === null || value === undefined ? true : Number(value) !== 0;
}
