/**
 * Tool definitions on the MCP server detail: which tool definitions changed since an admin approved them, a word diff
 * of each description with hidden characters shown as visible tokens, and the schema and annotation changes. Runs and
 * the gateway keep using the approved definition (or, in hold mode, leave the tool out) until an admin approves the
 * change. Builders see the same review without the buttons.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { findSuspiciousCharacters, type McpToolPinning, type McpToolPinView } from "@ai-orchestrator/shared";
import { ApiError, approveMcpToolPins, fetchMcpToolPins, keepMcpToolPins, type McpToolPinsResponse } from "../lib/api";

export const TOOL_PINNING_LABEL: Record<McpToolPinning, string> = {
  off: "Off",
  pin: "Serve approved definitions",
  hold: "Hold changed and new tools"
};

const MODE_TEXT: Record<McpToolPinning, string> = {
  off: "Tool pinning is off for this server: runs use tool definitions as the server sends them.",
  pin: "Runs and the gateway use each tool's approved definition. A changed tool keeps its approved definition until an admin approves the change; a new tool is not used until an admin approves it. The server's first probe approves the tools it lists.",
  hold: "Runs and the gateway leave out tools whose definition changed, and new tools, until an admin approves them. The server's first probe approves the tools it lists."
};

const STATUS_LABEL: Record<McpToolPinView["status"], string> = {
  approved: "approved",
  pending: "changed",
  held: "new",
  new: "new"
};

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatError(err: unknown): string {
  if (err instanceof ApiError && err.status === 409) return "The definition changed again since this page loaded. Review the latest version.";
  return err instanceof Error ? err.message : String(err);
}

/** Text with characters a reader cannot see replaced by visible `U+XXXX` tokens. */
export function VisibleText({ text }: { text: string }) {
  const hits = findSuspiciousCharacters(text, 500);
  if (hits.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.index > cursor) parts.push(text.slice(cursor, hit.index));
    const width = (text.codePointAt(hit.index) ?? 0) > 0xffff ? 2 : 1;
    parts.push(
      <mark key={`${hit.index}`} className="mcp-pin-invisible" title={`Hidden character: ${hit.name}`}>
        {hit.codePoint}
      </mark>
    );
    cursor = hit.index + width;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

export type DiffPart = { kind: "same" | "added" | "removed"; text: string };

const MAX_DIFF_TOKENS = 1500;

/** Word-level diff (longest common subsequence over words and the spaces between them). */
export function diffWords(before: string, after: string): DiffPart[] {
  const a = before.split(/(\s+)/).filter((token) => token.length > 0);
  const b = after.split(/(\s+)/).filter((token) => token.length > 0);
  if (a.length > MAX_DIFF_TOKENS || b.length > MAX_DIFF_TOKENS) {
    return [
      ...(before ? [{ kind: "removed" as const, text: before }] : []),
      ...(after ? [{ kind: "added" as const, text: after }] : [])
    ];
  }
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint16Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1] + 1 : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const parts: DiffPart[] = [];
  const push = (kind: DiffPart["kind"], text: string) => {
    const last = parts[parts.length - 1];
    if (last && last.kind === kind) last.text += text;
    else parts.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("same", a[i]!);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      push("removed", a[i]!);
      i += 1;
    } else {
      push("added", b[j]!);
      j += 1;
    }
  }
  while (i < a.length) push("removed", a[i++]!);
  while (j < b.length) push("added", b[j++]!);
  return parts;
}

function WordDiff({ before, after, label }: { before: string; after: string; label?: string }) {
  const parts = useMemo(() => diffWords(before, after), [before, after]);
  return (
    <p className="mcp-pin-diff" aria-label={label}>
      {parts.map((part, index) =>
        part.kind === "same" ? (
          <span key={index}>
            <VisibleText text={part.text} />
          </span>
        ) : part.kind === "added" ? (
          <ins key={index}>
            <VisibleText text={part.text} />
          </ins>
        ) : (
          <del key={index}>
            <VisibleText text={part.text} />
          </del>
        )
      )}
    </p>
  );
}

/** A JSON pointer as a reader sees it: `/inputSchema/properties/path/description` → `inputSchema › properties › path › description`. */
function fieldLabel(path: string): string {
  if (path === "") return "definition";
  return path
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~2/g, "[").replace(/~0/g, "~"))
    .join(" › ");
}

/** Every field that differs, over exactly what the hash covers. */
function FieldChanges({ changes }: { changes: McpToolPinView["fieldChanges"] }) {
  return (
    <ul className="mcp-pin-fields" aria-label="Definition changes">
      {changes.map((change) => (
        <li key={change.path}>
          <code className="mcp-pin-field-path">{fieldLabel(change.path)}</code>
          {change.text && change.before !== null && change.after !== null ? (
            <WordDiff before={change.before} after={change.after} label={change.path === "/description" ? "Description changes" : undefined} />
          ) : (
            <p className="mcp-pin-diff">
              {change.before !== null && (
                <del>
                  <VisibleText text={change.before} />
                </del>
              )}
              {change.before !== null && change.after !== null && " → "}
              {change.after !== null && (
                <ins>
                  <VisibleText text={change.after} />
                </ins>
              )}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The hash an approval of this pin names: the pending definition, or for a tool marked new the one in use. */
function reviewHash(pin: McpToolPinView): string | null {
  return pin.pendingHash ?? (pin.status === "new" ? pin.approvedHash : null);
}

function PinReview({
  pin,
  mode,
  isAdmin,
  busy,
  onApprove,
  onKeep
}: {
  pin: McpToolPinView;
  mode: McpToolPinning;
  isAdmin: boolean;
  busy: boolean;
  onApprove: () => void;
  onKeep: () => void;
}) {
  const isNew = pin.approved === null;
  const statusText = isNew
    ? "New tool. Not used by runs or the gateway until an admin approves it."
    : pin.status === "pending"
      ? mode === "hold"
        ? "Changed. Left out of runs and the gateway until approved."
        : "Changed. Runs and the gateway use the approved definition until the change is approved."
      : "In use; nobody has reviewed it yet.";
  const fieldChanges = pin.fieldChanges ?? [];
  return (
    <li className={`mcp-pin-item is-${pin.status}`}>
      <div className="mcp-pin-item-head">
        <code>
          <VisibleText text={pin.toolName} />
        </code>
        <span className={isNew ? "mcp-flag mcp-flag-neutral" : "mcp-flag mcp-flag-warn"}>{STATUS_LABEL[pin.status]}</span>
        <span className="kb-subtle">
          {statusText} {pin.pendingSince ? `Seen ${formatDate(pin.pendingSince)}.` : ""}
        </span>
        {isAdmin && (
          <span className="mcp-pin-actions">
            <button type="button" className="pg-btn primary" onClick={onApprove} disabled={busy}>
              Approve
            </button>
            {!isNew && pin.pendingHash && (
              <button type="button" className="pg-btn ghost" onClick={onKeep} disabled={busy}>
                Keep approved
              </button>
            )}
          </span>
        )}
      </div>
      {pin.suspicious.length > 0 && (
        <p className="mcp-pin-warning" role="note">
          {pin.suspicious.length === 1 ? "1 hidden character" : `${pin.suspicious.length} hidden characters`} in this definition (
          {[...new Set(pin.suspicious.map((hit) => hit.name))].join(", ")}), shown below as code points.
        </p>
      )}
      {isNew && <p className="kb-subtle mcp-pin-note">The whole definition, as the server sends it:</p>}
      {fieldChanges.length > 0 ? (
        <FieldChanges changes={fieldChanges} />
      ) : pin.pendingHash && pin.pendingHash !== pin.approvedHash ? (
        <p className="kb-subtle mcp-pin-note">The definition changed in its structure only.</p>
      ) : (
        pin.approved?.description && (
          <p className="mcp-pin-diff">
            <VisibleText text={pin.approved.description} />
          </p>
        )
      )}
    </li>
  );
}

export function McpToolPinsPanel({
  serverId,
  isAdmin,
  version,
  onChanged
}: {
  serverId: string;
  isAdmin: boolean;
  /** Bumped by the parent after a probe or an accepted change, to reload. */
  version?: number;
  onChanged?: () => Promise<void> | void;
}) {
  const [data, setData] = useState<McpToolPinsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showApproved, setShowApproved] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchMcpToolPins(serverId));
      setError(null);
    } catch (err) {
      setError(formatError(err));
    }
  }, [serverId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const act = async (action: "approve" | "keep", pins: McpToolPinView[]) => {
    const tools = pins.flatMap((pin) => {
      const hash = action === "approve" ? reviewHash(pin) : pin.pendingHash;
      return hash ? [{ name: pin.toolName, hash }] : [];
    });
    if (tools.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const response = action === "approve" ? await approveMcpToolPins(serverId, tools) : await keepMcpToolPins(serverId, tools);
      setData(response);
      await onChanged?.();
    } catch (err) {
      setError(formatError(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!data) return error ? <div className="settings-error">{error}</div> : null;
  const review = data.pins.filter((pin) => pin.status !== "approved");
  const waiting = review.filter((pin) => pin.status === "pending" || pin.status === "held");
  const newCount = waiting.filter((pin) => pin.approved === null).length;
  const changedCount = waiting.length - newCount;
  const approved = data.pins.filter((pin) => pin.status === "approved");
  const waitingText = [
    changedCount > 0 ? `${changedCount} changed ${changedCount === 1 ? "tool" : "tools"}` : null,
    newCount > 0 ? `${newCount} new ${newCount === 1 ? "tool" : "tools"}` : null
  ]
    .filter(Boolean)
    .join(" and ");

  return (
    <section className="kb-section mcp-pins" aria-label="Tool definitions">
      <div className="mcp-pins-head">
        <h4>Tool definitions</h4>
        <span className="mcp-flag mcp-flag-neutral">{TOOL_PINNING_LABEL[data.mode]}</span>
        {data.serverMode == null && data.mode !== "off" && <span className="kb-subtle">deployment default</span>}
      </div>
      <p className="kb-subtle">{MODE_TEXT[data.mode]}</p>
      {data.perUser && data.mode !== "off" && (
        <p className="kb-subtle">
          This server uses each person's own account, so people can see different definitions. A probe approves nothing,
          and a person whose definition of a tool is not the approved one does not get that tool.
        </p>
      )}
      {error && <div className="settings-error">{error}</div>}
      {data.mode !== "off" && data.verified === false && (
        <div className="mcp-pins-banner is-waiting" role="alert">
          <strong>Not verified yet</strong>
          <span className="kb-subtle">
            Runs and the gateway use none of this server's tools until a probe records them. Probe the server (a run also
            probes it once);{" "}
            {data.perUser
              ? "it uses one person's own account, so an admin approves the tools it records."
              : "its first probe approves the tools it lists."}
          </span>
        </div>
      )}
      {waiting.length > 0 && (
        <div className="mcp-pins-banner is-waiting" role="alert">
          <strong>{`${waitingText} ${waiting.length === 1 ? "waits" : "wait"} for review`}</strong>
          {isAdmin && review.length > 1 && (
            <button type="button" className="pg-btn" onClick={() => void act("approve", review)} disabled={busy}>
              Approve all
            </button>
          )}
          {!isAdmin && <span className="kb-subtle">An admin approves changes.</span>}
        </div>
      )}
      {review.length > 0 && (
        <ul className="mcp-pin-list">
          {review.map((pin) => (
            <PinReview
              key={pin.toolName}
              pin={pin}
              mode={data.mode}
              isAdmin={isAdmin}
              busy={busy}
              onApprove={() => void act("approve", [pin])}
              onKeep={() => void act("keep", [pin])}
            />
          ))}
        </ul>
      )}
      {approved.length > 0 && (
        <button type="button" className="pg-btn ghost mcp-pins-toggle" onClick={() => setShowApproved((value) => !value)} aria-expanded={showApproved}>
          {showApproved ? "Hide" : "Show"} {approved.length} approved {approved.length === 1 ? "definition" : "definitions"}
        </button>
      )}
      {showApproved && (
        <table className="mcp-pins-table">
          <thead>
            <tr>
              <th>Tool</th>
              <th>Approved</th>
              <th>By</th>
            </tr>
          </thead>
          <tbody>
            {approved.map((pin) => (
              <tr key={pin.toolName}>
                <td>
                  <code>{pin.toolName}</code>
                </td>
                <td>{formatDate(pin.approvedAt)}</td>
                <td>{pin.approvedBy?.startsWith("system:") ? (pin.source === "baseline" ? "accepted snapshot" : "first probe") : (pin.approvedBy ?? "—")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
