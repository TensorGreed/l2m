---
title: "MCP elicitation explained: forms, URLs and retries"
sidebarTitle: "MCP elicitation explained"
description: "MCP elicitation in depth: form and URL mode, the request and result shapes per revision, the schema limits, the three actions and the security rules."
level: advanced
about: elicitation
related: [elicitation, mcp-client, mcp-server, mcp-host, human-in-the-loop, sampling]
---

# MCP elicitation explained

<Term id="elicitation">Elicitation</Term> lets an <Term id="mcp-server">MCP server</Term> ask the person using the client for input while it handles a request, such as a tool call. In **form mode** the server sends a message and a small, flat schema, and the answer comes back as data. In **URL mode** the server sends a link for the person to open in a browser, for steps such as a third-party sign-in or a payment that must not pass through the client. In the current specification, 2026-07-28, elicitation is not deprecated, but it travels differently: the server returns an `input_required` result, and the client sends the original request again with the answer.

The [glossary entry](/glossary/elicitation) gives the short version; this guide goes into the shapes, rules and a runnable round trip.

## Status in 2026-07-28

The 2026-07-28 changelog deprecates "the Roots, Sampling, and Logging features" (Deprecated, item 1). Elicitation is not in that list or in the deprecated features registry. What changed is how it travels, and one piece of URL mode:

- **Major change 7** introduces Multi Round-Trip Requests (MRTR), "which replaces the previous approach of sending server-initiated requests, such as `roots/list`, `sampling/createMessage`, or `elicitation/create`."
- **Minor change 11** removes "the `notifications/elicitation/complete` notification and the `elicitationId` field of URL mode elicitation requests, both introduced in `2025-11-25`". The client now learns the outcome by retrying, and "Servers needing to correlate an elicitation across retries encode their own identifier in `requestState`."

URL mode still carries a note: it "was introduced in the `2025-11-25` version of the MCP specification. Its design and implementation may change in future protocol revisions."

## Shapes, revision by revision

| | 2025-06-18 | 2025-11-25 | 2026-07-28 |
|---|---|---|---|
| Client declares support | `elicitation: {}` in `initialize` | `elicitation` with `form` and/or `url`; `{}` means form only | The same object, in `_meta` `io.modelcontextprotocol/clientCapabilities` on each request |
| Server asks | JSON-RPC request `elicitation/create` with its own `id` | Same, with `mode` | An entry in `inputRequests` of an `InputRequiredResult` |
| Client answers | JSON-RPC response to that `id` | Same | `inputResponses` on a retry of the original request, with a new `id` |
| Modes | Form only (no `mode` field) | `form` and `url` | `form` and `url` |
| URL mode extras | None | `elicitationId`, `notifications/elicitation/complete`, error `-32042` | Removed; `requestState` instead |
| Enums | `enum` plus optional `enumNames` | Titled and untitled, single and multi-select; `enumNames` kept as `LegacyTitledEnumSchema` | Same as 2025-11-25 |

In 2025-11-25 the server sends a JSON-RPC request while the client's call is open:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "elicitation/create",
  "params": { "mode": "form", "message": "Please provide your GitHub username",
    "requestedSchema": { "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] } } }
```

In 2026-07-28 it sits inside the answer to the client's `tools/call`, under a key the server chooses:

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "resultType": "input_required",
    "inputRequests": { "github_login": { "method": "elicitation/create",
      "params": { "mode": "form", "message": "Please provide your GitHub username",
        "requestedSchema": { "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] } } } } } }
```

The client asks the person, then sends `tools/call` again with a different id, the same arguments, and `inputResponses: { "github_login": { "action": "accept", "content": { "name": "octocat" } } }`. If the result carried a `requestState`, the client "**MUST** echo back the exact value"; if it did not, the client "**MUST NOT** include one in the retry". Only `tools/call`, `resources/read` and `prompts/get` may return `input_required`. [MCP sampling explained](/learn/mcp/mcp-sampling-explained) walks through the same MRTR mechanics for sampling, including how to sign `requestState`.

If the client has not declared the capability, a server that needs it "**MUST** return a `MissingRequiredClientCapabilityError` (`-32021`)" (basic protocol page), and "Servers **MUST NOT** send elicitation requests with modes that are not supported by the client."

## Form mode and its schema limits

Form mode collects data through the client. The rule is deliberate: "form mode elicitation schemas are limited to flat objects whose properties are strings, numbers, booleans, or enums. The only array properties allowed are multi-select enums." Each property may be:

- **string**, with `title`, `description`, `minLength`, `maxLength`, `default` and a `format` of `email`, `uri`, `date` or `date-time`;
- **number** or **integer**, with `minimum`, `maximum` and `default`;
- **boolean**, with `default`;
- **single-select enum**: a string with `enum`, or with `oneOf` entries of `const` and `title` for display names;
- **multi-select enum**: an array whose `items` hold an `enum` or `anyOf` entries, with optional `minItems` and `maxItems`.

The top level is `type: "object"` with `properties` and an optional `required` list. The page adds that "complex nested structures, arrays other than multi-select enums, and other advanced JSON Schema features are intentionally not supported to simplify client user experience." In the 2025-11-25 and 2026-07-28 schemas, the older `enumNames` form is `LegacyTitledEnumSchema`, marked "This interface will be removed in a future version."

Both sides should check the data: "Clients **SHOULD** validate all responses against the provided schema" and "Servers **SHOULD** validate received data matches the requested schema".

One rule limits what a form may ask for: "Servers **MUST NOT** use form mode elicitation to request sensitive information such as passwords, API keys, access tokens, or payment credentials", and they "**MUST** use URL mode" for those. The page defines sensitive information as "secrets and credentials that grant access or authorize transactions"; a name or email address "is not categorically prohibited".

## The three answers

Every result has an `action`, in both modes:

- **`accept`**: the person submitted. In form mode `content` holds the data; in URL mode `content` is omitted.
- **`decline`**: an explicit no, such as a "Decline" button.
- **`cancel`**: dismissed without a choice: "User closed the dialog, clicked outside, pressed Escape, browser failed to load, etc."

Servers "**MUST** handle cases where the user declines or cancels the elicitation, or where the client fails to process the request." In 2026-07-28 a decline is not silence: when the client retries, it sends `{ "action": "decline" }` in `inputResponses`, and the server finishes the call in its own way. The MRTR page adds that a server "**MUST NOT** assume that clients will fulfill the `inputRequests` or retry the original request."

## URL mode

A URL mode request has `mode: "url"`, a `message` and a `url`. The data the person enters on that page goes to the server's site, not through the client: "Data (other than the URL itself) is **not** exposed to the client." The page's examples are an API key, a payment and a third-party OAuth flow.

Three points are easy to miss:

- **`accept` means consent, not completion.** The response "indicates that the user has consented to the interaction. It does not mean that the interaction is complete." On the retry, the server checks its `requestState` or its own records and "either returns the final result or responds with another `InputRequiredResult`." Clients SHOULD offer manual controls to retry or cancel.
- **It is not how a client signs in to the server.** That is [MCP authorization](/learn/mcp/authorization). "MCP servers **MUST NOT** rely on URL mode elicitation to authorize users for themselves", and "The MCP client's bearer token remains unchanged."
- **Third-party tokens stay on the server.** "The third-party credentials MUST NOT transit through the MCP client", and the server must not use the client's own token for the third party, which "would be token passthrough, which is forbidden".

## The security rules

The 2026-07-28 elicitation page sets these, among others.

**Clients MUST:**

- "Provide UI that makes it clear which server is requesting information";
- "Respect user privacy and provide clear decline and cancel options";
- in form mode, "allow users to review and modify their responses before sending";
- in URL mode, not pre-fetch the URL or its metadata, not open it "without explicit consent from the user", "show the full URL to the user for examination before consent", and open it "in a secure manner that does not enable the client or LLM to inspect the content or user inputs".

**Servers MUST:**

- "bind elicitation requests to the client and user identity";
- keep sensitive data out of form mode, as above;
- not put "sensitive information about the end-user, including credentials, personally identifiable information, etc." in a URL, and not send "a URL which is pre-authenticated to access a protected resource";
- in URL mode, verify that the person who opens the link is the person the request was made for, so that a link forwarded to someone else cannot bind their account to the sender (the page's phishing example);
- not trust a user's claim of identity: "Servers **MUST NOT** rely on client-provided user identification without server verification".

## A round trip in code

The file below plays both sides of 2026-07-28 elicitation in plain JavaScript (Node.js 24, no packages, no network). `book_table` asks for a party size and a time with a form. `pay_deposit` sends a URL and records, under an id it puts in `requestState`, whether the payment finished and for which user. The "person" is a list of scripted answers. Run it with `node elicit.mjs`.

```js
// elicit.mjs: 2026-07-28 elicitation, form mode and URL mode, both sides in one file.
// No SDK, no network. The "user" is a script of answers.
import { randomUUID } from 'node:crypto';

// ---------- server side ----------
const bookingForm = {
  method: 'elicitation/create',
  params: {
    mode: 'form',
    message: 'How many people, and when?',
    requestedSchema: {
      type: 'object',
      properties: {
        party: { type: 'integer', title: 'People', minimum: 1, maximum: 12 },
        time: { type: 'string', title: 'Time', enum: ['18:00', '19:30', '21:00'] },
        notes: { type: 'string', title: 'Notes', maxLength: 200 }
      },
      required: ['party', 'time']
    }
  }
};
const deposits = new Map(); // server-side state for URL mode, bound to the user

function handleToolsCall(params, user) {
  const caps = params._meta['io.modelcontextprotocol/clientCapabilities'];
  const modes = caps.elicitation && (Object.keys(caps.elicitation).length ? caps.elicitation : { form: {} });
  const need = params.name === 'book_table' ? 'form' : 'url';
  if (!modes?.[need]) {
    throw { code: -32021, message: 'Missing required client capability',
            data: { requiredCapabilities: { elicitation: { [need]: {} } } } };
  }
  const answer = params.inputResponses?.ask;
  if (params.name === 'book_table') {
    if (!answer) return { resultType: 'input_required', inputRequests: { ask: bookingForm } };
    if (answer.action === 'decline') return done('No booking made. You can phone the restaurant instead.');
    if (answer.action === 'cancel') return done('Booking stopped. Ask again when you are ready.');
    const problems = validate(bookingForm.params.requestedSchema, answer.content);
    if (problems.length) return { resultType: 'input_required', inputRequests: { ask: bookingForm } };
    return done(`Booked for ${answer.content.party} at ${answer.content.time}.`);
  }
  // pay_deposit: URL mode. The payment happens in the browser, never through the client.
  const binding = JSON.stringify([user, params.name, params.arguments]); // who, which tool, which args
  let id = params.requestState;
  if (id) {
    const entry = deposits.get(id);
    if (!entry || entry.binding !== binding || entry.expires < Date.now()) {
      throw { code: -32602, message: 'Unknown requestState' };
    }
    if (answer?.action !== 'accept') return done('No deposit paid.');
    if (entry.paid) { deposits.delete(id); return done('Deposit received.'); } // single use
  } else {
    id = randomUUID();
    deposits.set(id, { binding, paid: false, expires: Date.now() + 15 * 60_000 });
  }
  // First call, or accepted but not paid yet: (re)send the link.
  return { resultType: 'input_required', requestState: id, inputRequests: { ask: {
    method: 'elicitation/create',
    params: { mode: 'url', message: 'Pay the 20 EUR deposit on the restaurant site.',
              url: `https://pay.example.com/deposit?ref=${id}` } } } };
}
const done = (text) => ({ resultType: 'complete', content: [{ type: 'text', text }] });

// The checks both sides run on form content (the spec's subset of JSON Schema).
function validate(schema, content = {}) {
  const problems = [];
  for (const key of schema.required ?? []) if (!(key in content)) problems.push(`${key} is required`);
  for (const [key, value] of Object.entries(content)) {
    const s = schema.properties[key];
    if (!s) { problems.push(`${key} is not in the form`); continue; }
    if (s.type === 'integer' && !Number.isInteger(value)) problems.push(`${key} must be a whole number`);
    if (s.maximum !== undefined && value > s.maximum) problems.push(`${key} must be at most ${s.maximum}`);
    if (s.minimum !== undefined && value < s.minimum) problems.push(`${key} must be at least ${s.minimum}`);
    if (s.enum && !s.enum.includes(value)) problems.push(`${key} must be one of ${s.enum.join(', ')}`);
    if (s.maxLength !== undefined && String(value).length > s.maxLength) problems.push(`${key} is too long`);
  }
  return problems;
}

// ---------- client side ----------
let nextId = 1;
async function callTool(name, args, { user, answers, capabilities = { elicitation: { form: {}, url: {} } } }) {
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientCapabilities': capabilities };
  let params = { name, arguments: args, _meta };
  for (let round = 1; round <= 4; round++) {
    const id = nextId++;
    let result;
    try { result = handleToolsCall(structuredClone(params), user); }
    catch (err) { console.log(`  id ${id}: JSON-RPC error`); return `error ${err.code}: ${err.message}`; }
    console.log(`  id ${id}: ${result.resultType}`);
    if (result.resultType === 'complete') return result.content[0].text;
    const inputResponses = {};
    for (const [key, req] of Object.entries(result.inputRequests ?? {})) {
      const p = req.params;
      if (p.mode === 'url') {
        // Show the full URL and the host; open it only after consent; never prefetch it.
        console.log(`  server asks you to open ${p.url} (host ${new URL(p.url).host})`);
      }
      let reply = answers.shift()(p);
      while (p.mode !== 'url' && reply.action === 'accept') {
        const problems = validate(p.requestedSchema, reply.content);
        if (!problems.length) break;
        console.log(`  form not sent: ${problems.join('; ')}`);
        reply = answers.shift()(p);
      }
      inputResponses[key] = reply;
    }
    params = { name, arguments: args, _meta, inputResponses,
               ...(result.requestState && { requestState: result.requestState }) };
  }
  return 'stopped: too many rounds';
}

const accept = (content) => () => ({ action: 'accept', content });
console.log('1.', await callTool('book_table', {}, { user: 'ana',
  answers: [accept({ party: 20, time: '19:30' }), accept({ party: 6, time: '19:30' })] }));
console.log('2.', await callTool('book_table', {}, { user: 'ana', answers: [() => ({ action: 'decline' })] }));
console.log('3.', await callTool('book_table', {}, { user: 'ana', answers: [], capabilities: {} }));
console.log('4.', await callTool('pay_deposit', {}, { user: 'ana', answers: [
  () => ({ action: 'accept' }),
  () => { for (const d of deposits.values()) d.paid = true; return { action: 'accept' }; } // paid in the browser
] }));
```

It prints (the `ref` is a new random id on each run):

```text
  id 1: input_required
  form not sent: party must be at most 12
  id 2: complete
1. Booked for 6 at 19:30.
  id 3: input_required
  id 4: complete
2. No booking made. You can phone the restaurant instead.
  id 5: JSON-RPC error
3. error -32021: Missing required client capability
  id 6: input_required
  server asks you to open https://pay.example.com/deposit?ref=9ac56f34-3db4-4d26-b0ef-482c65a03ceb (host pay.example.com)
  id 7: input_required
  server asks you to open https://pay.example.com/deposit?ref=9ac56f34-3db4-4d26-b0ef-482c65a03ceb (host pay.example.com)
  id 8: complete
4. Deposit received.
```

What to notice:

- **Each round is a new request.** Ids 1 and 2 are separate `tools/call` requests; the form needs no server state.
- **The client stopped a bad answer.** A party of 20 breaks `maximum: 12`, so the client did not send it. The server runs the same checks and would ask again if a client skipped them.
- **A decline still comes back.** Call 2 retries with `action: "decline"`, and the server ends the call with an alternative.
- **No capability, no question.** Call 3 declares nothing, so the server answers with error `-32021` instead of sending a form.
- **URL mode takes two accepts here.** The first only means the person agreed to open the link; the payment was not finished, so the server sent the link again. The id is a random handle to a server record tied to the user, the tool and its arguments, with an expiry, and used once (MRTR server requirement 5); a forged, foreign, expired or reused id fails. State carried inside `requestState` itself must be signed (see [MCP sampling explained](/learn/mcp/mcp-sampling-explained)).

## In L2M

L2M declares form-mode elicitation only (`elicitation: {}`) and accepts flat string, number, integer and boolean fields; a multi-select field is refused. In attended runs the form appears in Chat and under **Waiting for you** on the Runs page; unattended runs, such as webhooks and schedules, decline at once. A form with field names that look like credentials is refused whatever the trigger. See [elicitation in the MCP server registry](/product/mcp-server-registry#elicitation-a-server-asks-the-person-a-question).

## Further reading

- [MCP specification 2026-07-28: Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Multi Round-Trip Requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and [Deprecated features](https://modelcontextprotocol.io/specification/2026-07-28/deprecated) (modelcontextprotocol.io)
- [MCP specification 2025-11-25: Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation) and [2025-06-18: Elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation) (modelcontextprotocol.io)
- Related guides: [MCP sampling explained](/learn/mcp/mcp-sampling-explained), [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities), [MCP authorization](/learn/mcp/authorization), [Human in the loop](/learn/agents/human-in-the-loop), [MCP roots explained](/learn/mcp/mcp-roots-explained)
