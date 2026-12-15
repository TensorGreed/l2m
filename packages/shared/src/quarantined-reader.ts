import { canonicalJson } from "./audit-manifest";
import { PROVENANCE_LABELS, type DataLabels, type ProvenanceLabel } from "./data-labels";
import { sha256Hex } from "./sha256";

/**
 * The Quarantined Reader node (`quarantined_reader`): a model with no tools reads one input and answers with fields
 * whose every possible value the workflow author chose in advance (a field list). The node's output holds only those
 * validated fields, never the model's text.
 *
 * Labels: the output keeps its input's labels, except that an admin may allow a reader whose fields are all *closed*
 * (values from a fixed list or a tiny non-linguistic alphabet: choices, yes/no, bounded numbers, dates, ISO codes,
 * UUIDs, bounded lists and groups of those) to have outside content (`untrusted_external`) in its output count as the
 * user's, while the whole output stays within `READER_LIFT_MAX_CHARS`. The allowance is bound to the field list it
 * was made for (a hash, like a trigger's input trust): editing the fields resets it. `sensitive`, `trusted` and data
 * classes are never removed. An open field (free text, email, URL, identifier, a number without both bounds) keeps
 * the whole output outside content, allowed or not.
 */

// ---------------------------------------------------------------------------
// Field list
// ---------------------------------------------------------------------------

export const READER_FIELD_TYPES = [
  "choice",
  "yes_no",
  "number",
  "integer",
  "date",
  "date_time",
  "currency",
  "country",
  "uuid",
  "identifier",
  "email",
  "url",
  "text",
  "list",
  "group"
] as const;
export type ReaderFieldType = (typeof READER_FIELD_TYPES)[number];

/**
 * Types whose values the source can still write freely, words included: a reader with one of these never lifts. An
 * identifier's alphabet (letters, digits, `._:-`) spells words, so it is open like text.
 */
export const READER_OPEN_FIELD_TYPES: ReadonlySet<ReaderFieldType> = new Set(["text", "email", "url", "identifier"]);
/**
 * The most characters a lifted output may hold (its JSON, keys included, at the longest every field allows). Lists
 * of closed values cannot carry long text into content that counts as the user's.
 */
export const READER_LIFT_MAX_CHARS = 1000;

export const READER_MAX_FIELDS = 50;
/** Top-level fields are depth 1; each group or list adds one. */
export const READER_MAX_DEPTH = 3;
export const READER_MAX_OPTIONS = 100;
export const READER_MAX_OPTION_LENGTH = 100;
export const READER_MAX_LIST_ITEMS = 50;
export const READER_MAX_TEXT_LENGTH = 4000;
export const READER_DEFAULT_TEXT_LENGTH = 1000;
export const READER_MAX_DESCRIPTION_LENGTH = 500;
export const READER_MAX_INSTRUCTIONS_LENGTH = 4000;
export const READER_DEFAULT_MAX_RETRIES = 1;
export const READER_MAX_RETRIES = 3;
/** `identifier`: short, no spaces. */
export const READER_IDENTIFIER_PATTERN = "^[A-Za-z0-9._:-]{1,64}$";
const IDENTIFIER_RE = new RegExp(READER_IDENTIFIER_PATTERN);
const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Names an output object would shadow: `__proto__` and every member of `Object.prototype` (`toString`, `valueOf`, ...).
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(["__proto__", "prototype", ...Object.getOwnPropertyNames(Object.prototype)]);

/** What a value may be. A field is a spec with a name; a list's items are a spec without one. */
export type ReaderValueSpec =
  | { type: "choice"; options: string[] }
  | { type: "yes_no" }
  | { type: "number" | "integer"; min?: number; max?: number }
  | { type: "date" | "date_time" | "currency" | "country" | "uuid" | "identifier" | "email" | "url" }
  | { type: "text"; maxLength?: number }
  | { type: "list"; items: ReaderValueSpec; maxItems: number }
  | { type: "group"; fields: ReaderField[] };

export type ReaderField = ReaderValueSpec & {
  name: string;
  /** Shown to the model beside the field. */
  description?: string;
  /** Required: the answer must give a value (not null). Otherwise null or a missing field reads as "not found". */
  required?: boolean;
};

const SPEC_KEYS: Record<ReaderFieldType, readonly string[]> = {
  choice: ["options"],
  yes_no: [],
  number: ["min", "max"],
  integer: ["min", "max"],
  date: [],
  date_time: [],
  currency: [],
  country: [],
  uuid: [],
  identifier: [],
  email: [],
  url: [],
  text: ["maxLength"],
  list: ["items", "maxItems"],
  group: ["fields"]
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Control, format (bidi overrides, zero-width), line/paragraph separator and non-ASCII space characters: text an
 * admin reviews must look like what it is.
 */
function hasHiddenCharacters(value: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u.test(value);
}

/** Text without hidden characters, in Unicode NFC (so two options that look the same are the same string). */
function isVisibleText(value: string): boolean {
  return !hasHiddenCharacters(value) && value === value.normalize("NFC");
}

function specIssues(value: Record<string, unknown>, path: string, depth: number, issues: string[], asItem: boolean): void {
  const type = value.type;
  if (typeof type !== "string" || !(READER_FIELD_TYPES as readonly string[]).includes(type)) {
    issues.push(`${path}: type must be one of ${READER_FIELD_TYPES.join(", ")}`);
    return;
  }
  const fieldType = type as ReaderFieldType;
  const allowed = new Set(["type", ...SPEC_KEYS[fieldType], ...(asItem ? [] : ["name", "description", "required"])]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) issues.push(`${path}: unknown setting '${key.slice(0, 40)}'`);
  switch (fieldType) {
    case "choice": {
      const options = value.options;
      if (!Array.isArray(options) || options.length === 0 || options.length > READER_MAX_OPTIONS) {
        issues.push(`${path}: a choice needs 1 to ${READER_MAX_OPTIONS} options`);
        return;
      }
      if (options.some((option) => typeof option !== "string" || option.length === 0 || option.length > READER_MAX_OPTION_LENGTH || !isVisibleText(option))) {
        issues.push(`${path}: each option is text of 1 to ${READER_MAX_OPTION_LENGTH} characters, without hidden or special space characters`);
      }
      if (new Set(options).size !== options.length) issues.push(`${path}: options must be different from each other`);
      return;
    }
    case "number":
    case "integer": {
      for (const key of ["min", "max"] as const) {
        if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) issues.push(`${path}: ${key} must be a number`);
      }
      if (typeof value.min === "number" && typeof value.max === "number" && value.min > value.max) issues.push(`${path}: min must not be above max`);
      return;
    }
    case "text": {
      const max = value.maxLength;
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > READER_MAX_TEXT_LENGTH)) {
        issues.push(`${path}: maxLength must be a whole number from 1 to ${READER_MAX_TEXT_LENGTH}`);
      }
      return;
    }
    case "list": {
      const max = value.maxItems;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > READER_MAX_LIST_ITEMS) {
        issues.push(`${path}: a list needs maxItems, a whole number from 1 to ${READER_MAX_LIST_ITEMS}`);
      }
      if (depth >= READER_MAX_DEPTH) {
        issues.push(`${path}: lists and groups nest at most ${READER_MAX_DEPTH} levels deep`);
        return;
      }
      if (!isRecord(value.items)) {
        issues.push(`${path}: a list needs the type of its items`);
        return;
      }
      if (value.items.type === "list") {
        issues.push(`${path}: a list's items cannot be lists`);
        return;
      }
      specIssues(value.items, `${path}[]`, depth + 1, issues, true);
      return;
    }
    case "group": {
      if (depth >= READER_MAX_DEPTH) {
        issues.push(`${path}: lists and groups nest at most ${READER_MAX_DEPTH} levels deep`);
        return;
      }
      fieldListIssues(value.fields, `${path}.`, depth + 1, issues);
      return;
    }
    default:
      return;
  }
}

function fieldListIssues(value: unknown, prefix: string, depth: number, issues: string[]): void {
  const where = prefix ? prefix.slice(0, -1) : "fields";
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(`${where}: add at least one field`);
    return;
  }
  if (value.length > READER_MAX_FIELDS) {
    issues.push(`${where}: at most ${READER_MAX_FIELDS} fields`);
    return;
  }
  const names = new Set<string>();
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      issues.push(`${where}: field ${index + 1} is not a field`);
      return;
    }
    const name = entry.name;
    if (typeof name !== "string" || !FIELD_NAME_RE.test(name) || RESERVED_FIELD_NAMES.has(name)) {
      issues.push(`${where}: field ${index + 1} needs a name of letters, digits and _ (up to 64, not starting with a digit)`);
      return;
    }
    if (names.has(name)) issues.push(`${prefix}${name}: the name is used twice`);
    names.add(name);
    const path = `${prefix}${name}`;
    if (
      entry.description !== undefined &&
      (typeof entry.description !== "string" || entry.description.length > READER_MAX_DESCRIPTION_LENGTH || hasHiddenCharacters(entry.description.replace(/\n/g, " ")))
    ) {
      issues.push(`${path}: description is text of at most ${READER_MAX_DESCRIPTION_LENGTH} characters, without hidden characters`);
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") issues.push(`${path}: required must be true or false`);
    specIssues(entry, path, depth, issues, false);
  });
}

/** What is wrong with a field list (empty when it is valid). Messages name fields and settings only. */
export function readerFieldsIssues(value: unknown): string[] {
  const issues: string[] = [];
  fieldListIssues(value, "", 1, issues);
  return issues;
}

/** The field list, or null when it is not valid (see `readerFieldsIssues`). */
export function parseReaderFields(value: unknown): ReaderField[] | null {
  return readerFieldsIssues(value).length === 0 ? (value as ReaderField[]) : null;
}

// ---------------------------------------------------------------------------
// Closed or open
// ---------------------------------------------------------------------------

export type ReaderOpenReason = "text" | "email" | "url" | "identifier" | "unbounded_number";

export interface ReaderOpenField {
  /** `notes`, `address.street`, `tags[]`. */
  path: string;
  reason: ReaderOpenReason;
}

function openSpecs(spec: ReaderValueSpec, path: string, out: ReaderOpenField[]): void {
  switch (spec.type) {
    case "text":
    case "email":
    case "url":
    case "identifier":
      out.push({ path, reason: spec.type });
      return;
    case "number":
    case "integer":
      if (typeof spec.min !== "number" || typeof spec.max !== "number") out.push({ path, reason: "unbounded_number" });
      return;
    case "list":
      openSpecs(spec.items, `${path}[]`, out);
      return;
    case "group":
      for (const field of spec.fields) openSpecs(field, `${path}.${field.name}`, out);
      return;
    default:
      return;
  }
}

/**
 * The fields that keep a reader's output outside content: free text, emails, URLs (a destination the source would
 * choose), identifiers (their alphabet spells words), numbers without both a min and a max. Empty: every field is
 * closed.
 */
export function openReaderFields(fields: readonly ReaderField[]): ReaderOpenField[] {
  const out: ReaderOpenField[] = [];
  for (const field of fields) openSpecs(field, field.name, out);
  return out;
}

const OPEN_REASON_WORDS: Record<ReaderOpenReason, string> = {
  text: "text",
  email: "email",
  url: "URL",
  identifier: "identifier",
  unbounded_number: "number without min and max"
};

/** `notes (text), contact (email)`. */
export function describeOpenReaderFields(open: readonly ReaderOpenField[]): string {
  return open.map((field) => `${field.path} (${OPEN_REASON_WORDS[field.reason]})`).join(", ");
}

// The longest JSON of one value, quotes included (`null` is 4).
const LONGEST_NUMBER_JSON = 25; // -0.0000012345678901234567, -1.2345678901234567e-308
const LONGEST_DATE_TIME_JSON = 37; // "2026-12-15T10:00:00.123456789+05:30"

/**
 * The longest JSON of a whole number up to this bound. From 1e21 a bound prints in exponent form ("1e+21") while values
 * up to it print in full (-999999999999999900000) or with a long mantissa (-1.2345678901234567e+299): count those as
 * any number.
 */
function integerJsonLength(bound: number | undefined): number {
  if (typeof bound !== "number" || Math.abs(bound) >= 1e21) return LONGEST_NUMBER_JSON;
  return String(Math.trunc(bound)).length;
}

function specMaxChars(spec: ReaderValueSpec): number {
  switch (spec.type) {
    case "choice":
      return Math.max(4, ...spec.options.map((option) => JSON.stringify(option).length));
    case "yes_no":
      return 5;
    case "integer":
      return Math.max(4, integerJsonLength(spec.min), integerJsonLength(spec.max));
    case "number":
      return LONGEST_NUMBER_JSON;
    case "date":
      return 12;
    case "date_time":
      return LONGEST_DATE_TIME_JSON;
    case "currency":
      return 5;
    case "country":
      return 4;
    case "uuid":
      return 38;
    case "identifier":
      return 66;
    case "email":
      return 256;
    case "url":
      // A URL can need escaping; count it as the longest allowed, escaped.
      return 2 * 2048 + 2;
    case "text":
      return 2 + 6 * (spec.maxLength ?? READER_DEFAULT_TEXT_LENGTH);
    case "list":
      return 2 + spec.maxItems * (specMaxChars(spec.items) + 1);
    case "group":
      return objectMaxChars(spec.fields);
    default:
      return 4;
  }
}

function objectMaxChars(fields: readonly ReaderField[]): number {
  // {"name":value,...}
  return 2 + fields.reduce((sum, field) => sum + JSON.stringify(field.name).length + 1 + specMaxChars(field) + 1, 0);
}

/**
 * The most characters the output's JSON can hold at the longest every field allows (lists full, longest options).
 * A reader whose output can count as the user's stays within `READER_LIFT_MAX_CHARS`.
 */
export function readerOutputMaxChars(fields: readonly ReaderField[]): number {
  return objectMaxChars(fields);
}

/**
 * Why an admin cannot let this reader's output count as the user's, in words; null when it can (every field closed
 * and the output small enough). Names fields only.
 */
export function readerLiftRefusal(fields: unknown): string | null {
  const parsed = parseReaderFields(fields);
  if (!parsed) return "Fix the fields first.";
  const open = openReaderFields(parsed);
  if (open.length > 0) return `Its output cannot count as the user's because of: ${describeOpenReaderFields(open)}.`;
  const size = readerOutputMaxChars(parsed);
  if (size > READER_LIFT_MAX_CHARS) {
    return `Its output can reach ${size} characters; to count as the user's it must stay within ${READER_LIFT_MAX_CHARS}. Lower list lengths, shorten options or remove fields.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fixed formats
// ---------------------------------------------------------------------------

/** ISO 4217 currency codes (active, plus the fund and precious-metal codes). */
export const ISO_4217_CODES: ReadonlySet<string> = new Set(
  (
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE " +
    "CHF CHW CLF CLP CNY COP COU CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ " +
    "GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD " +
    "MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG " +
    "QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD " +
    "TZS UAH UGX USD USN UYI UYU UYW UZS VED VES VND VUV WST XAF XAG XAU XBA XBB XBC XBD XCD XCG XDR XOF XPD XPF XPT XSU " +
    "XUA YER ZAR ZMW ZWG ZWL"
  ).split(" ")
);

/** ISO 3166-1 alpha-2 country codes (officially assigned). */
export const ISO_3166_ALPHA2_CODES: ReadonlySet<string> = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
    "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
    "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
    "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT " +
    "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
    "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG " +
    "UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
  ).split(" ")
);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,63}$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_URL_LENGTH = 2048;

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  return Boolean(match && validCalendarDate(Number(match[1]), Number(match[2]), Number(match[3])));
}

function isDateTime(value: string): boolean {
  const match = DATE_TIME_RE.exec(value);
  if (!match || !validCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return false;
  if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 60) return false;
  return Number.isFinite(Date.parse(value));
}

function isHttpUrl(value: string): boolean {
  if (value.length > MAX_URL_LENGTH || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Validating an answer
// ---------------------------------------------------------------------------

export type ReaderValidation = { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] };

const MAX_REPORTED_ERRORS = 20;

/**
 * Checks a model's answer against the field list and builds the output from scratch: only the declared fields, each
 * value checked against its type. Errors name the field and the rule it broke; they never quote the answer (a key the
 * list does not declare is counted, not named).
 */
export function validateReaderOutput(fields: readonly ReaderField[], answer: unknown): ReaderValidation {
  const errors: string[] = [];
  const value = validateObject(fields, answer, "", errors);
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, MAX_REPORTED_ERRORS) };
  return { ok: true, value: value! };
}

function validateObject(fields: readonly ReaderField[], answer: unknown, prefix: string, errors: string[]): Record<string, unknown> | undefined {
  const where = prefix ? prefix.slice(0, -1) : "the answer";
  if (!isRecord(answer)) {
    errors.push(`${where}: must be an object`);
    return undefined;
  }
  const out: Record<string, unknown> = {};
  const declared = new Set(fields.map((field) => field.name));
  const extra = Object.keys(answer).filter((key) => !declared.has(key)).length;
  if (extra > 0) errors.push(`${where}: has ${extra} field${extra === 1 ? "" : "s"} the list does not declare`);
  for (const field of fields) {
    const path = `${prefix}${field.name}`;
    const raw = Object.prototype.hasOwnProperty.call(answer, field.name) ? answer[field.name] : undefined;
    if (raw === undefined || raw === null) {
      if (field.required) errors.push(`${path}: required`);
      out[field.name] = null;
      continue;
    }
    out[field.name] = validateValue(field, raw, path, errors);
  }
  return out;
}

function validateValue(spec: ReaderValueSpec, raw: unknown, path: string, errors: string[]): unknown {
  const fail = (rule: string) => {
    errors.push(`${path}: ${rule}`);
    return null;
  };
  switch (spec.type) {
    case "choice":
      return typeof raw === "string" && spec.options.includes(raw) ? raw : fail("not one of the allowed options");
    case "yes_no":
      return typeof raw === "boolean" ? raw : fail("must be true or false");
    case "number":
    case "integer": {
      if (typeof raw !== "number" || !Number.isFinite(raw)) return fail("must be a number");
      if (spec.type === "integer" && !Number.isInteger(raw)) return fail("must be a whole number");
      if (typeof spec.min === "number" && raw < spec.min) return fail(`must be at least ${spec.min}`);
      if (typeof spec.max === "number" && raw > spec.max) return fail(`must be at most ${spec.max}`);
      return raw;
    }
    case "date":
      return typeof raw === "string" && isDate(raw) ? raw : fail("must be a date (YYYY-MM-DD)");
    case "date_time":
      return typeof raw === "string" && isDateTime(raw) ? raw : fail("must be a date and time (RFC 3339)");
    case "currency":
      return typeof raw === "string" && ISO_4217_CODES.has(raw) ? raw : fail("must be an ISO 4217 currency code");
    case "country":
      return typeof raw === "string" && ISO_3166_ALPHA2_CODES.has(raw) ? raw : fail("must be an ISO 3166 two-letter country code");
    case "uuid":
      return typeof raw === "string" && UUID_RE.test(raw) ? raw : fail("must be a UUID");
    case "identifier":
      return typeof raw === "string" && IDENTIFIER_RE.test(raw) ? raw : fail("must be an identifier (letters, digits and . _ : -, up to 64)");
    case "email":
      return typeof raw === "string" && raw.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(raw) ? raw : fail("must be an email address");
    case "url":
      return typeof raw === "string" && isHttpUrl(raw) ? raw : fail("must be an http or https URL");
    case "text": {
      const max = spec.maxLength ?? READER_DEFAULT_TEXT_LENGTH;
      if (typeof raw !== "string") return fail("must be text");
      return raw.length <= max ? raw : fail(`must be at most ${max} characters`);
    }
    case "list": {
      if (!Array.isArray(raw)) return fail("must be a list");
      if (raw.length > spec.maxItems) return fail(`must have at most ${spec.maxItems} items`);
      const before = errors.length;
      const items = raw.map((item, index) => (item === null || item === undefined ? fail(`item ${index + 1} is empty`) : validateValue(spec.items, item, `${path}[${index}]`, errors)));
      return errors.length === before ? items : null;
    }
    case "group":
      return validateObject(spec.fields, raw, `${path}.`, errors) ?? null;
    default:
      return fail("has an unknown type");
  }
}

/**
 * The answer as one JSON object, strictly: the whole answer (around whitespace) must be the object. No code fences,
 * no text around it, no repair that could invent values. The error never quotes the answer.
 */
export function parseReaderAnswer(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return { ok: false, error: "the answer must be one JSON object and nothing else" };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, error: "the answer is not valid JSON" };
  }
}

// ---------------------------------------------------------------------------
// JSON Schema (for providers with native structured output, and import)
// ---------------------------------------------------------------------------

/**
 * Which JSON Schema the answer's schema is written in:
 * - `json_schema`: the full schema (copy, import, the system prompt).
 * - `openai_strict`: OpenAI structured outputs in strict mode. Every property required, `additionalProperties: false`,
 *   nullable values as `anyOf` with `{ "type": "null" }`; no `maxLength` and no `uri` format, which strict mode does
 *   not take.
 * - `gemini`: Gemini's `responseSchema` (an OpenAPI 3.0 subset). One `type` per schema with `nullable: true`, enums of
 *   strings only, no `additionalProperties`, `pattern`, `maxLength` or formats other than `date-time`.
 * The provider's schema only guides the model; the local check against the field list is what decides.
 */
export type ReaderSchemaDialect = "json_schema" | "openai_strict" | "gemini";

function specJsonSchema(spec: ReaderValueSpec, nullable: boolean, dialect: ReaderSchemaDialect, description?: string): Record<string, unknown> {
  const typed = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const base: Record<string, unknown> = { type, ...(description && dialect !== "openai_strict" ? { description } : {}), ...extra };
    if (!nullable) return dialect === "openai_strict" && description ? { ...base, description } : base;
    if (dialect === "gemini") return { ...base, nullable: true };
    if (dialect === "openai_strict") return { anyOf: [base, { type: "null" }], ...(description ? { description } : {}) };
    return { ...base, type: [type, "null"], ...(Array.isArray(base.enum) ? { enum: [...(base.enum as unknown[]), null] } : {}) };
  };
  const full = dialect === "json_schema";
  const options = (values: Iterable<string>): Record<string, unknown> => (dialect === "gemini" ? { format: "enum", enum: [...values] } : { enum: [...values] });
  switch (spec.type) {
    case "choice":
      return typed("string", options(spec.options));
    case "yes_no":
      return typed("boolean");
    case "number":
    case "integer":
      return typed(spec.type, { ...(typeof spec.min === "number" ? { minimum: spec.min } : {}), ...(typeof spec.max === "number" ? { maximum: spec.max } : {}) });
    case "date":
      return typed("string", dialect === "gemini" ? {} : { format: "date" });
    case "date_time":
      return typed("string", { format: "date-time" });
    case "currency":
      return typed("string", dialect === "gemini" ? options(ISO_4217_CODES) : { pattern: "^[A-Z]{3}$" });
    case "country":
      return typed("string", dialect === "gemini" ? options(ISO_3166_ALPHA2_CODES) : { pattern: "^[A-Z]{2}$" });
    case "uuid":
      return typed("string", dialect === "gemini" ? {} : { format: "uuid" });
    case "identifier":
      return typed("string", dialect === "gemini" ? {} : { pattern: READER_IDENTIFIER_PATTERN });
    case "email":
      return typed("string", dialect === "gemini" ? {} : { format: "email" });
    case "url":
      return typed("string", full ? { format: "uri" } : {});
    case "text":
      return typed("string", full ? { maxLength: spec.maxLength ?? READER_DEFAULT_TEXT_LENGTH } : {});
    case "list":
      return typed("array", { items: specJsonSchema(spec.items, false, dialect), maxItems: spec.maxItems });
    case "group":
      return typed("object", objectBody(spec.fields, dialect));
    default:
      return typed("string");
  }
}

function objectBody(fields: readonly ReaderField[], dialect: ReaderSchemaDialect): Record<string, unknown> {
  return {
    properties: Object.fromEntries(fields.map((field) => [field.name, specJsonSchema(field, field.required !== true, dialect, field.description)])),
    // Every property is listed (strict structured output requires it); a field that is not required may be null.
    required: fields.map((field) => field.name),
    ...(dialect === "gemini" ? { propertyOrdering: fields.map((field) => field.name) } : { additionalProperties: false })
  };
}

/**
 * The JSON Schema of the answer, in a provider's dialect (see `ReaderSchemaDialect`; default: the full schema, every
 * property listed and `additionalProperties: false` at every level).
 */
export function readerFieldsToJsonSchema(fields: readonly ReaderField[], dialect: ReaderSchemaDialect = "json_schema"): Record<string, unknown> {
  return { type: "object", ...objectBody(fields, dialect) };
}

const IMPORT_KEYWORDS = new Set([
  "type",
  "enum",
  "format",
  "pattern",
  "minimum",
  "maximum",
  "maxLength",
  "maxItems",
  "items",
  "properties",
  "required",
  "additionalProperties",
  "description",
  "title",
  "$schema"
]);

function importSpec(schema: unknown, path: string, depth: number, errors: string[]): ReaderValueSpec | null {
  if (!isRecord(schema)) {
    errors.push(`${path}: not a schema object`);
    return null;
  }
  for (const key of Object.keys(schema)) if (!IMPORT_KEYWORDS.has(key)) errors.push(`${path}: '${key.slice(0, 40)}' is not supported`);
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((entry) => entry !== "null");
  const type = types.length === 1 ? types[0] : Array.isArray(schema.enum) ? "string" : undefined;
  const unsupported = (what: string) => {
    errors.push(`${path}: ${what} is not supported`);
    return null;
  };
  if (Array.isArray(schema.enum)) {
    const options = schema.enum.filter((entry) => entry !== null);
    if (options.some((entry) => typeof entry !== "string")) return unsupported("an enum of non-text values");
    return { type: "choice", options: options as string[] };
  }
  if (type === "boolean") return { type: "yes_no" };
  if (type === "number" || type === "integer") {
    return {
      type,
      ...(typeof schema.minimum === "number" ? { min: schema.minimum } : {}),
      ...(typeof schema.maximum === "number" ? { max: schema.maximum } : {})
    };
  }
  if (type === "string") {
    if (schema.format !== undefined) {
      const byFormat: Record<string, ReaderValueSpec> = {
        date: { type: "date" },
        "date-time": { type: "date_time" },
        uuid: { type: "uuid" },
        email: { type: "email" },
        uri: { type: "url" },
        url: { type: "url" }
      };
      const spec = typeof schema.format === "string" ? byFormat[schema.format] : undefined;
      return spec ?? unsupported(`format '${String(schema.format).slice(0, 40)}'`);
    }
    if (schema.pattern !== undefined) {
      if (schema.pattern === READER_IDENTIFIER_PATTERN) return { type: "identifier" };
      if (schema.pattern === "^[A-Z]{3}$") return { type: "currency" };
      if (schema.pattern === "^[A-Z]{2}$") return { type: "country" };
      return unsupported("a custom pattern (use a choice or a fixed format)");
    }
    return { type: "text", ...(typeof schema.maxLength === "number" ? { maxLength: schema.maxLength } : {}) };
  }
  if (type === "array") {
    if (depth >= READER_MAX_DEPTH) return unsupported("nesting this deep");
    const items = importSpec(schema.items, `${path}[]`, depth + 1, errors);
    if (!items) return null;
    return { type: "list", items, maxItems: typeof schema.maxItems === "number" ? schema.maxItems : 0 };
  }
  if (type === "object") {
    if (depth >= READER_MAX_DEPTH) return unsupported("nesting this deep");
    const fields = importFields(schema, `${path}.`, depth + 1, errors);
    return fields ? { type: "group", fields } : null;
  }
  return unsupported(`type '${String(type).slice(0, 40)}'`);
}

function importFields(schema: Record<string, unknown>, prefix: string, depth: number, errors: string[]): ReaderField[] | null {
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    errors.push(`${prefix ? prefix.slice(0, -1) : "the schema"}: additionalProperties must be false`);
  }
  if (!isRecord(schema.properties)) {
    errors.push(`${prefix ? prefix.slice(0, -1) : "the schema"}: needs properties`);
    return null;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : []);
  const fields: ReaderField[] = [];
  for (const [name, property] of Object.entries(schema.properties)) {
    const spec = importSpec(property, `${prefix}${name}`, depth, errors);
    if (!spec) continue;
    const nullable = isRecord(property) && Array.isArray(property.type) && property.type.includes("null");
    const description = isRecord(property) && typeof property.description === "string" ? property.description : undefined;
    fields.push({ ...spec, name, ...(description ? { description } : {}), ...(required.has(name) && !nullable ? { required: true } : {}) } as ReaderField);
  }
  return fields;
}

/**
 * A field list from a pasted JSON Schema, accepting only what the field list can express (see `IMPORT_KEYWORDS`);
 * anything else is refused with a message naming it. A schema written by `readerFieldsToJsonSchema` reads back as
 * the same fields.
 */
export function readerFieldsFromJsonSchema(schema: unknown): { ok: true; fields: ReaderField[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(schema) || (schema.type !== undefined && schema.type !== "object")) return { ok: false, errors: ["the schema must describe an object"] };
  for (const key of Object.keys(schema)) if (!IMPORT_KEYWORDS.has(key)) errors.push(`the schema: '${key.slice(0, 40)}' is not supported`);
  const fields = importFields(schema, "", 1, errors);
  if (fields) errors.push(...readerFieldsIssues(fields));
  return errors.length > 0 || !fields ? { ok: false, errors: [...new Set(errors)] } : { ok: true, fields };
}

// ---------------------------------------------------------------------------
// The admin's allowance, bound to the field list
// ---------------------------------------------------------------------------

/** The node config key an admin sets: the reader's output counts as the user's. Its only value is `user`. */
export const READER_OUTPUT_TRUST_CONFIG_KEY = "readerOutputTrust";
/** The node config key binding the allowance to the field list it was made for. Only an admin's save writes it. */
export const READER_OUTPUT_TRUST_BINDING_KEY = "readerOutputTrustFor";

export interface ReaderOutputTrustBinding {
  nodeType: string;
  /** SHA-256 of the canonical JSON of the node's `fields`. */
  schemaHash: string;
}

/** The hash of a field list (any edit changes it, a reordering too). */
export function readerSchemaHash(fields: unknown): string {
  let canonical: string;
  try {
    canonical = canonicalJson(fields ?? null);
  } catch {
    canonical = "invalid";
  }
  return sha256Hex(canonical);
}

function configOf(node: { config?: unknown }): Record<string, unknown> {
  return isRecord(node.config) ? node.config : {};
}

/** The binding an allowance on this node would have now. */
export function readerOutputTrustBindingOf(node: { type: string; config?: unknown }): ReaderOutputTrustBinding {
  return { nodeType: node.type, schemaHash: readerSchemaHash(configOf(node).fields) };
}

/** The binding stored next to an allowance; undefined when absent or malformed. */
export function storedReaderOutputTrustBinding(config: unknown): ReaderOutputTrustBinding | undefined {
  if (!isRecord(config)) return undefined;
  const raw = config[READER_OUTPUT_TRUST_BINDING_KEY];
  if (!isRecord(raw) || typeof raw.nodeType !== "string" || typeof raw.schemaHash !== "string" || !/^[a-f0-9]{64}$/.test(raw.schemaHash)) return undefined;
  return { nodeType: raw.nodeType, schemaHash: raw.schemaHash };
}

/** The admin's allowance in a node's config: `user`, or undefined (absent or any other value). */
export function readerOutputTrustOf(config: unknown): "user" | undefined {
  return isRecord(config) && config[READER_OUTPUT_TRUST_CONFIG_KEY] === "user" ? "user" : undefined;
}

/**
 * `none` (no allowance), `active` (it matches the node's type and field list), or `reset` (the fields changed since
 * an admin allowed it, or it was never bound). Only `active` lifts.
 */
export function readerOutputTrustState(node: { type: string; config?: unknown }): "none" | "active" | "reset" {
  if (!readerOutputTrustOf(node.config)) return "none";
  const stored = storedReaderOutputTrustBinding(node.config);
  const now = readerOutputTrustBindingOf(node);
  return stored && stored.nodeType === now.nodeType && stored.schemaHash === now.schemaHash && node.type === "quarantined_reader" ? "active" : "reset";
}

/** The allowance that applies: `user` while it matches the field list it was made for. */
export function effectiveReaderOutputTrust(node: { type: string; config?: unknown }): "user" | undefined {
  return readerOutputTrustState(node) === "active" ? "user" : undefined;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/**
 * A reader's output labels: its input's, with outside content counted as the user's when `lift`. Only
 * `untrusted_external` changes; `sensitive`, `trusted` and every data class stay.
 */
export function readerOutputLabels(input: DataLabels, lift: boolean): DataLabels {
  if (!lift || !input.provenance.includes("untrusted_external")) return input;
  const provenance = new Set<ProvenanceLabel>(input.provenance.filter((label) => label !== "untrusted_external"));
  provenance.add("user");
  return { ...input, provenance: PROVENANCE_LABELS.filter((label) => provenance.has(label)) };
}

export type ReaderLiftReason = "admin_allowed_closed_fields" | "open_fields" | "too_large" | "not_allowed" | "fields_changed" | "no_outside_content";

/** What a reader's node result records about its labels: names and a hash only, never values. */
export interface ReaderLabelDecision {
  lifted: boolean;
  reason: ReaderLiftReason;
  schemaHash: string;
  /** The open fields' paths (names only). */
  openFields: string[];
}

/** Whether a reader with these validated fields lifts outside content in its output, and why. */
export function readerLabelDecision(node: { type: string; config?: unknown }, fields: readonly ReaderField[], input: DataLabels): ReaderLabelDecision {
  const schemaHash = readerSchemaHash(configOf(node).fields);
  const openFields = openReaderFields(fields).map((field) => field.path);
  const state = readerOutputTrustState(node);
  const decide = (lifted: boolean, reason: ReaderLiftReason): ReaderLabelDecision => ({ lifted, reason, schemaHash, openFields });
  if (state === "none") return decide(false, "not_allowed");
  if (state === "reset") return decide(false, "fields_changed");
  if (openFields.length > 0) return decide(false, "open_fields");
  if (readerOutputMaxChars(fields) > READER_LIFT_MAX_CHARS) return decide(false, "too_large");
  if (!input.provenance.includes("untrusted_external")) return decide(false, "no_outside_content");
  return decide(true, "admin_allowed_closed_fields");
}
