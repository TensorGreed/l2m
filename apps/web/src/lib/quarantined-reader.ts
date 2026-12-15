import {
  describeOpenReaderFields,
  openReaderFields,
  readerFieldsIssues,
  readerOutputTrustOf,
  readerOutputTrustState,
  type ReaderField,
  type ReaderFieldType,
  type ReaderValueSpec
} from "@ai-orchestrator/shared";

/**
 * The Quarantined Reader in the editor: the field types as people read them, a new field of each type, the status line
 * under the field list, and the admin's allowance. Pure helpers.
 */

export const READER_TYPE_OPTIONS: Array<{ value: ReaderFieldType; label: string; open?: boolean }> = [
  { value: "choice", label: "Choice" },
  { value: "yes_no", label: "Yes / no" },
  { value: "number", label: "Number" },
  { value: "integer", label: "Whole number" },
  { value: "date", label: "Date" },
  { value: "date_time", label: "Date and time" },
  { value: "currency", label: "Currency code" },
  { value: "country", label: "Country code" },
  { value: "uuid", label: "UUID" },
  { value: "identifier", label: "Identifier" },
  { value: "list", label: "List" },
  { value: "group", label: "Group" },
  { value: "text", label: "Text (open)", open: true },
  { value: "email", label: "Email (open)", open: true },
  { value: "url", label: "URL (open)", open: true }
];

/** A spec of this type with the settings it needs, keeping what carries over from `previous`. */
export function specOfType(type: ReaderFieldType, previous?: ReaderValueSpec): ReaderValueSpec {
  switch (type) {
    case "choice":
      return { type, options: previous?.type === "choice" ? previous.options : ["yes", "no"] };
    case "number":
    case "integer": {
      const bounds = previous && (previous.type === "number" || previous.type === "integer") ? previous : { min: 0, max: 100 };
      return { type, ...(bounds.min !== undefined ? { min: bounds.min } : {}), ...(bounds.max !== undefined ? { max: bounds.max } : {}) };
    }
    case "text":
      return { type, maxLength: 500 };
    case "list":
      return { type, items: { type: "choice", options: ["a", "b"] }, maxItems: 5 };
    case "group":
      return { type, fields: [{ name: "value", type: "yes_no" }] };
    default:
      return { type } as ReaderValueSpec;
  }
}

/** A field with its type changed; its name, description and required flag stay. */
export function withFieldType(field: ReaderField, type: ReaderFieldType): ReaderField {
  return { ...specOfType(type, field), name: field.name, ...(field.description ? { description: field.description } : {}), ...(field.required ? { required: true } : {}) } as ReaderField;
}

/** A name not used yet in the list: field_1, field_2, ... */
export function nextFieldName(fields: readonly ReaderField[]): string {
  const taken = new Set(fields.map((field) => field.name));
  for (let index = fields.length + 1; ; index += 1) if (!taken.has(`field_${index}`)) return `field_${index}`;
}

export interface ReaderStatus {
  tone: "user" | "pending" | "outside" | "reset" | "invalid";
  text: string;
}

/** The line under the field list: what the reader's output counts as, and why. */
export function readerStatus(nodeType: string, config: Record<string, unknown>): ReaderStatus {
  const issues = readerFieldsIssues(config.fields);
  if (issues.length > 0) return { tone: "invalid", text: `Fix the fields: ${issues.slice(0, 3).join("; ")}.` };
  const open = openReaderFields(config.fields as ReaderField[]);
  if (open.length > 0) return { tone: "outside", text: `Output stays outside content because of: ${describeOpenReaderFields(open)}.` };
  const state = readerOutputTrustState({ type: nodeType, config });
  if (state === "active") return { tone: "user", text: "Output counts as the user's: an admin allowed it for these fields. Sensitive data stays sensitive." };
  if (state === "reset" && readerOutputTrustOf(config) && config.readerOutputTrustFor === undefined) {
    return { tone: "pending", text: "Allowed for these fields once an admin saves the workflow. Until then the output stays outside content." };
  }
  if (state === "reset") {
    return {
      tone: "reset",
      text: readerOutputTrustOf(config)
        ? "Fields changed since an admin allowed this reader, so its output stays outside content until an admin allows it again."
        : "Output stays outside content."
    };
  }
  return { tone: "outside", text: "Every field is closed. Output stays outside content unless an admin lets it count as the user's." };
}

/** The config with the admin's allowance set or removed. Its binding goes too: the admin's save binds it to the fields as saved. */
export function withReaderOutputTrust(config: Record<string, unknown>, allowed: boolean): Record<string, unknown> {
  const next = { ...config };
  if (allowed) next.readerOutputTrust = "user";
  else delete next.readerOutputTrust;
  delete next.readerOutputTrustFor;
  return next;
}
