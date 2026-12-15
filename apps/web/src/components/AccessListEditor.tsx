/**
 * v85 — edits a knowledge base document's access list: Everyone, people, groups and gateway clients. Admins pick from
 * the deployment's people, groups and clients; anyone else picks Everyone, Only me, or types a group name.
 */
import { useState } from "react";
import type { KnowledgeBaseAccessOptions } from "../lib/api";
import { ACCESS_EVERYONE, addAccessKey, describeAccessKey, isAccessKey } from "../lib/knowledge-access";

export function AccessListEditor({
  value,
  onChange,
  options,
  selfKey,
  disabled,
  label = "Who can see it"
}: {
  value: string[];
  onChange: (next: string[]) => void;
  /** Admins: what the list can name. Null for anyone else. */
  options: KnowledgeBaseAccessOptions | null;
  /** The signed-in person's own key (`user:<id>`), offered as "Only me". */
  selfKey?: string;
  disabled?: boolean;
  label?: string;
}) {
  const [group, setGroup] = useState("");
  const groupKey = `group:${group.trim()}`;
  const groupValid = group.trim().length > 0 && isAccessKey(groupKey);

  return (
    <div className="kb-access-editor" data-testid="kb-access-editor">
      <span className="kb-access-label">{label}</span>
      <ul className="kb-access-chips" aria-label={label}>
        {value.length === 0 ? <li className="kb-subtle">Nobody yet: pick at least one.</li> : null}
        {value.map((key) => (
          <li key={key} className="kb-access-chip">
            <span>{describeAccessKey(key, options, selfKey)}</span>
            <button
              type="button"
              className="kb-access-remove"
              aria-label={`Remove ${describeAccessKey(key, options, selfKey)}`}
              disabled={disabled}
              onClick={() => onChange(value.filter((entry) => entry !== key))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <div className="kb-access-add">
        <select
          aria-label="Add to access"
          value=""
          disabled={disabled}
          onChange={(event) => {
            if (event.target.value) onChange(addAccessKey(value, event.target.value));
          }}
        >
          <option value="">Add…</option>
          <option value={ACCESS_EVERYONE} disabled={value.includes(ACCESS_EVERYONE)}>Everyone</option>
          {selfKey ? <option value={selfKey} disabled={value.includes(selfKey)}>Only me</option> : null}
          {options && options.groups.length > 0 ? (
            <optgroup label="Groups">
              {options.groups.map((entry) => (
                <option key={entry.key} value={entry.key} disabled={value.includes(entry.key)}>{entry.name}</option>
              ))}
            </optgroup>
          ) : null}
          {options && options.users.length > 0 ? (
            <optgroup label="People and service accounts">
              {options.users.map((entry) => (
                <option key={entry.key} value={entry.key} disabled={value.includes(entry.key)}>
                  {entry.kind === "service_account" ? `${entry.email} (service account)` : entry.email}
                </option>
              ))}
            </optgroup>
          ) : null}
          {options && options.clients.length > 0 ? (
            <optgroup label="Gateway clients">
              {options.clients.map((entry) => (
                <option key={entry.key} value={entry.key} disabled={value.includes(entry.key)}>{entry.name}</option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <input
          type="text"
          aria-label="Group name"
          placeholder="or type a group name"
          value={group}
          disabled={disabled}
          onChange={(event) => setGroup(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && groupValid) {
              event.preventDefault();
              onChange(addAccessKey(value, groupKey));
              setGroup("");
            }
          }}
        />
        <button
          type="button"
          className="kb-link-btn"
          disabled={disabled || !groupValid}
          onClick={() => {
            onChange(addAccessKey(value, groupKey));
            setGroup("");
          }}
        >
          Add group
        </button>
      </div>
    </div>
  );
}
