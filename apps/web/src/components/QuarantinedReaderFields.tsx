/**
 * Config fields of the Quarantined Reader node: the input, the author's instructions, the field list (with an import
 * of a JSON Schema subset), retries, and the admin-only switch that lets its output count as the user's. Kept out of
 * NodeConfigModal so the modal only routes here.
 */

import { useState } from "react";
import {
  READER_DEFAULT_MAX_RETRIES,
  READER_MAX_INSTRUCTIONS_LENGTH,
  READER_MAX_LIST_ITEMS,
  READER_MAX_RETRIES,
  READER_OPEN_FIELD_TYPES,
  readerFieldsFromJsonSchema,
  readerFieldsToJsonSchema,
  readerFieldsIssues,
  READER_LIFT_MAX_CHARS,
  readerLiftRefusal,
  readerOutputTrustOf,
  readerOutputTrustState,
  readerSchemaHash,
  type ReaderField,
  type ReaderFieldType,
  type ReaderValueSpec
} from "@ai-orchestrator/shared";
import { setReaderOutputTrust } from "../lib/api";
import { READER_TYPE_OPTIONS, nextFieldName, readerStatus, specOfType, withFieldType, withReaderTrustKeys } from "../lib/quarantined-reader";

type Config = Record<string, unknown>;
type SetConfig = (update: (current: Config) => Config) => void;

const numberOrUndefined = (text: string): number | undefined => {
  if (!text.trim()) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
};

/** The settings of one value type (no name): options, bounds, length, a list's items. */
function SpecSettings({ spec, onChange, path, depth }: { spec: ReaderValueSpec; onChange: (next: ReaderValueSpec) => void; path: string; depth: number }) {
  switch (spec.type) {
    case "choice":
      return (
        <label className="cfg-field">
          <span className="cfg-label">Options (one per line)</span>
          <textarea
            className="cfg-input"
            rows={Math.min(6, Math.max(2, spec.options.length))}
            aria-label={`${path} options`}
            value={spec.options.join("\n")}
            onChange={(event) => onChange({ ...spec, options: event.target.value.split("\n") })}
            onBlur={() => onChange({ ...spec, options: spec.options.map((option) => option.trim()).filter(Boolean) })}
          />
        </label>
      );
    case "number":
    case "integer":
      return (
        <div className="reader-inline">
          <label className="cfg-field">
            <span className="cfg-label">Min</span>
            <input className="cfg-input" type="number" aria-label={`${path} min`} value={spec.min ?? ""} onChange={(event) => onChange({ ...spec, min: numberOrUndefined(event.target.value) })} />
          </label>
          <label className="cfg-field">
            <span className="cfg-label">Max</span>
            <input className="cfg-input" type="number" aria-label={`${path} max`} value={spec.max ?? ""} onChange={(event) => onChange({ ...spec, max: numberOrUndefined(event.target.value) })} />
          </label>
        </div>
      );
    case "text":
      return (
        <label className="cfg-field">
          <span className="cfg-label">Max length</span>
          <input className="cfg-input" type="number" min={1} max={4000} aria-label={`${path} max length`} value={spec.maxLength ?? ""} onChange={(event) => onChange({ ...spec, maxLength: numberOrUndefined(event.target.value) })} />
        </label>
      );
    case "list":
      return (
        <div className="reader-nested">
          <div className="reader-inline">
            <label className="cfg-field">
              <span className="cfg-label">Items are</span>
              <select
                className="cfg-input"
                aria-label={`${path} item type`}
                value={spec.items.type}
                onChange={(event) => onChange({ ...spec, items: specOfType(event.target.value as ReaderFieldType, spec.items) })}
              >
                {READER_TYPE_OPTIONS.filter((option) => option.value !== "list" && (option.value !== "group" || depth < 2)).map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="cfg-field">
              <span className="cfg-label">Max items</span>
              <input
                className="cfg-input"
                type="number"
                min={1}
                max={READER_MAX_LIST_ITEMS}
                aria-label={`${path} max items`}
                value={spec.maxItems}
                onChange={(event) => onChange({ ...spec, maxItems: numberOrUndefined(event.target.value) ?? 0 })}
              />
            </label>
          </div>
          <SpecSettings spec={spec.items} onChange={(items) => onChange({ ...spec, items })} path={`${path}[]`} depth={depth + 1} />
        </div>
      );
    case "group":
      return (
        <div className="reader-nested">
          <FieldList fields={spec.fields} onChange={(fields) => onChange({ ...spec, fields })} prefix={`${path}.`} depth={depth + 1} />
        </div>
      );
    default:
      return null;
  }
}

function FieldRow({ field, onChange, onRemove, path, depth }: { field: ReaderField; onChange: (next: ReaderField) => void; onRemove: () => void; path: string; depth: number }) {
  const open = READER_OPEN_FIELD_TYPES.has(field.type);
  return (
    <div className="reader-field" data-testid="reader-field">
      <div className="reader-inline">
        <label className="cfg-field">
          <span className="cfg-label">Name</span>
          <input className="cfg-input" aria-label={`${path} name`} value={field.name} onChange={(event) => onChange({ ...field, name: event.target.value })} />
        </label>
        <label className="cfg-field">
          <span className="cfg-label">Type</span>
          <select className="cfg-input" aria-label={`${path} type`} value={field.type} onChange={(event) => onChange(withFieldType(field, event.target.value as ReaderFieldType))}>
            {READER_TYPE_OPTIONS.filter((option) => option.value !== "group" || depth < 3).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="cfg-field reader-required">
          <input type="checkbox" aria-label={`${path} required`} checked={field.required === true} onChange={(event) => onChange({ ...field, required: event.target.checked || undefined } as ReaderField)} />
          <span>Required</span>
        </label>
        <button type="button" className="header-btn danger" aria-label={`Remove ${path}`} onClick={onRemove}>
          Remove
        </button>
      </div>
      {open ? <div className="cfg-help">Open: the source can write anything here, so the output stays outside content.</div> : null}
      <SpecSettings spec={field} onChange={(spec) => onChange({ ...spec, name: field.name, ...(field.description ? { description: field.description } : {}), ...(field.required ? { required: true } : {}) } as ReaderField)} path={path} depth={depth} />
      <label className="cfg-field">
        <span className="cfg-label">Description (optional)</span>
        <input
          className="cfg-input"
          aria-label={`${path} description`}
          value={field.description ?? ""}
          onChange={(event) => {
            const { description: _old, ...rest } = field;
            onChange((event.target.value ? { ...rest, description: event.target.value } : rest) as ReaderField);
          }}
        />
      </label>
    </div>
  );
}

function FieldList({ fields, onChange, prefix, depth }: { fields: ReaderField[]; onChange: (next: ReaderField[]) => void; prefix: string; depth: number }) {
  return (
    <div className="reader-field-list">
      {fields.map((field, index) => (
        <FieldRow
          key={index}
          field={field}
          path={`${prefix}${field.name || `field ${index + 1}`}`}
          depth={depth}
          onChange={(next) => onChange(fields.map((entry, at) => (at === index ? next : entry)))}
          onRemove={() => onChange(fields.filter((_, at) => at !== index))}
        />
      ))}
      <div className="cfg-inline-actions">
        <button type="button" className="header-btn" onClick={() => onChange([...fields, { name: nextFieldName(fields), type: "choice", options: ["yes", "no"] }])}>
          Add field
        </button>
      </div>
    </div>
  );
}

export type ReaderTrustKeys = { readerOutputTrust: unknown; readerOutputTrustFor: unknown };

export function QuarantinedReaderFields({
  config,
  setConfig,
  nodeType,
  nodeId,
  workflowId,
  canSetTrust,
  onTrustSaved
}: {
  config: Config;
  setConfig: SetConfig;
  nodeType: string;
  nodeId: string;
  /** The saved workflow the node belongs to; the allowance is set on it, for its saved fields. */
  workflowId?: string;
  canSetTrust: boolean;
  /** The keys the server stored, for the editor's copy of the node. */
  onTrustSaved?: (keys: ReaderTrustKeys) => void;
}) {
  const fields = Array.isArray(config.fields) ? (config.fields as ReaderField[]) : [];
  const [importText, setImportText] = useState("");
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);
  const status = readerStatus(nodeType, config);
  const allowed = readerOutputTrustOf(config) === "user";
  const active = readerOutputTrustState({ type: nodeType, config }) === "active";
  const valid = readerFieldsIssues(fields).length === 0;
  const refusal = readerLiftRefusal(fields);

  const changeTrust = async (allow: boolean) => {
    if (!workflowId) return;
    setTrustBusy(true);
    setTrustError(null);
    try {
      const keys = await setReaderOutputTrust(workflowId, nodeId, allow ? { allowed: true, schemaHash: readerSchemaHash(fields) } : { allowed: false });
      setConfig((current) => withReaderTrustKeys(current, keys));
      onTrustSaved?.(keys);
    } catch (error) {
      setTrustError(error instanceof Error ? error.message : "The setting could not be changed.");
    } finally {
      setTrustBusy(false);
    }
  };

  const setFields = (next: ReaderField[]) => setConfig((current) => ({ ...current, fields: next }));
  const importSchema = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(importText);
    } catch {
      setImportErrors(["The text is not valid JSON."]);
      return;
    }
    const result = readerFieldsFromJsonSchema(parsed);
    if (!result.ok) {
      setImportErrors(result.errors);
      return;
    }
    setImportErrors([]);
    setImportText("");
    setFields(result.fields);
  };

  return (
    <>
      <label className="cfg-field">
        <span className="cfg-label">Input</span>
        <input
          className="cfg-input"
          aria-label="Reader input"
          value={typeof config.inputKey === "string" ? config.inputKey : ""}
          placeholder="text"
          onChange={(event) => setConfig((current) => ({ ...current, inputKey: event.target.value }))}
        />
        <span className="cfg-help">The field to read, such as text, body or results.fetch.body. The model sees only this.</span>
      </label>
      <label className="cfg-field">
        <span className="cfg-label">Instructions (optional)</span>
        <textarea
          className="cfg-input"
          rows={3}
          maxLength={READER_MAX_INSTRUCTIONS_LENGTH}
          aria-label="Reader instructions"
          value={typeof config.instructions === "string" ? config.instructions : ""}
          placeholder="Triage the support ticket."
          onChange={(event) => setConfig((current) => ({ ...current, instructions: event.target.value }))}
        />
        <span className="cfg-help">
          What to look for. The model has no tools and answers only with the fields below. Sent as written: {"{{ }}"} is not filled in.
        </span>
      </label>

      <fieldset className="cfg-field" data-testid="reader-fields">
        <legend className="cfg-label">Fields</legend>
        <FieldList fields={fields} onChange={setFields} prefix="" depth={1} />
        <p className={`cfg-tip reader-status reader-status-${status.tone}`} role="status" data-testid="reader-status">
          {status.text}
        </p>
      </fieldset>

      <details className="run-data-context">
        <summary>Import or copy a JSON Schema</summary>
        <label className="cfg-field">
          <span className="cfg-label">JSON Schema</span>
          <textarea className="cfg-input" rows={6} aria-label="Reader JSON Schema" value={importText} onChange={(event) => setImportText(event.target.value)} placeholder='{"type": "object", "properties": {"category": {"enum": ["billing", "bug"]}}}' />
        </label>
        {importErrors.length > 0 ? (
          <ul className="cfg-help" role="alert" data-testid="reader-import-errors">
            {importErrors.slice(0, 8).map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        ) : (
          <span className="cfg-help">Accepts enums, booleans, numbers, date, date-time, uuid, email and uri formats, arrays with maxItems and nested objects. Anything else is refused. Option texts are sent as written.</span>
        )}
        <div className="cfg-inline-actions">
          <button type="button" className="header-btn" onClick={importSchema} disabled={!importText.trim()}>
            Replace fields
          </button>
          <button type="button" className="header-btn" disabled={!valid} onClick={() => setImportText(JSON.stringify(readerFieldsToJsonSchema(fields), null, 2))}>
            Show current schema
          </button>
        </div>
      </details>

      <label className="cfg-field">
        <span className="cfg-label">Retries</span>
        <input
          className="cfg-input"
          type="number"
          min={0}
          max={READER_MAX_RETRIES}
          aria-label="Reader retries"
          value={typeof config.maxRetries === "number" ? config.maxRetries : READER_DEFAULT_MAX_RETRIES}
          onChange={(event) => setConfig((current) => ({ ...current, maxRetries: Math.min(READER_MAX_RETRIES, Math.max(0, Math.floor(Number(event.target.value) || 0))) }))}
        />
        <span className="cfg-help">An answer that does not match the fields is asked again with the field errors only, then the node fails. Nothing partial is output.</span>
      </label>

      <div className="cfg-field" data-testid="reader-trust-field">
        <span className="cfg-label">Output counts as the user&apos;s</span>
        <p className="cfg-tip" data-testid="reader-trust-state">
          {active ? "On for these fields." : allowed ? "On for an earlier version of the fields: off until an admin allows these." : "Off."}
        </p>
        {canSetTrust ? (
          <div className="cfg-inline-actions">
            {!active ? (
              <button type="button" className="insp-btn" disabled={trustBusy || !workflowId || refusal !== null} onClick={() => void changeTrust(true)}>
                Allow for these fields
              </button>
            ) : null}
            {allowed ? (
              <button type="button" className="insp-btn" disabled={trustBusy || !workflowId} onClick={() => void changeTrust(false)}>
                Turn off
              </button>
            ) : null}
          </div>
        ) : null}
        {trustError ? (
          <p className="cfg-help" role="alert" data-testid="reader-trust-error">
            {trustError}
          </p>
        ) : null}
        <p className="cfg-tip">
          Only when every field is closed and the output stays within {READER_LIFT_MAX_CHARS} characters. Tool approval rules then treat the output as the
          user&apos;s, so a write after it does not wait for approval because of outside content. It applies to the fields as saved, so save the workflow
          first; editing the fields resets it.{canSetTrust ? "" : " Only an admin can change this."}
        </p>
      </div>
    </>
  );
}
