---
title: "MCP sampling explained: status, shapes and migration"
sidebarTitle: "MCP sampling explained"
description: "MCP sampling in depth: its Deprecated status in 2026-07-28, the request and result shapes in each revision, human review, and what to build instead."
level: advanced
about: sampling
related: [sampling, elicitation, mcp-client, mcp-server, human-in-the-loop, json-rpc]
---

# MCP sampling explained

<Term id="sampling">Sampling</Term> lets an <Term id="mcp-server">MCP server</Term> ask the client to run a model completion for it. In the current specification, 2026-07-28, Sampling is **Deprecated**: it still works and stays in the specification for at least twelve months, but new implementations should not adopt it, and the suggested migration is to "integrate directly with LLM provider APIs". The same revision also changes how a sampling request travels: it is no longer a request the server sends, but an entry in an `input_required` result that the client answers by retrying the original call.

The [glossary entry](/glossary/sampling) covers the basics in a few lines. This guide covers the exact status, the message shapes per revision, what is deprecated twice over, review, a runnable round trip, and what to build instead.

## The status in 2026-07-28

The 2026-07-28 changelog lists, under Deprecated, item 1: "Deprecate the Roots, Sampling, and Logging features" (SEP-2577). It adds that "These features remain fully functional during the deprecation window but new implementations should not add support for them." The Sampling page itself opens with a warning in normative words: "New implementations **SHOULD NOT** adopt it; existing implementations **SHOULD** migrate to integrating directly with LLM provider APIs."

What "Deprecated" means is set by the feature lifecycle policy that the same revision adopted (SEP-2596):

- **Deprecated in:** `2026-07-28`, according to the deprecated features registry.
- **Earliest removal:** "First revision released on or after 2027-07-28". The registry adds that this date marks when a feature becomes *eligible* for removal; "the actual removal is a Core Maintainer decision taken during release preparation and may happen later." The policy also says "A feature may remain Deprecated indefinitely."
- **SDKs:** once a deprecating revision is current, Tier 1 SDKs "Must mark the corresponding API surface deprecated" in their next release. The type declarations of the TypeScript SDK `@modelcontextprotocol/server` 2.4.0 do this: sampling types such as `CreateMessageRequest` carry `@deprecated`, with the advice "Migrate to calling LLM provider APIs directly." Removal from the specification "does not oblige an SDK to drop the feature from releases".

So for a server you are writing now, do not start with sampling. For a server that uses it, plan the move. For a client that supports it, keep answering requests during the window, under the rules below.

## How a request travels, revision by revision

| | 2024-11-05 to 2025-06-18 | 2025-11-25 | 2026-07-28 |
|---|---|---|---|
| Client declares support | `sampling` capability in `initialize` | Same, plus `sampling.tools` and `sampling.context` | `sampling` in `_meta` `io.modelcontextprotocol/clientCapabilities`, on each request |
| Server asks | A JSON-RPC request `sampling/createMessage` with its own `id` | Same | An entry in `inputRequests` of an `InputRequiredResult` |
| Client answers | A JSON-RPC response with that `id` | Same | `inputResponses` on a retry of the original request, with a new `id` |
| Tools during sampling | Not defined | `tools` and `toolChoice` added (SEP-1577) | Same, deprecated with the feature |
| User says no | Client SHOULD return an error (example code `-1`) | Same | No error message needed: the client does not retry |

Content types grew over time too: 2024-11-05 describes "text or image-based interactions", and 2025-03-26 added audio.

In 2025-11-25 the server sends a request in the middle of handling the client's call, so it needs a channel back to the client: stdout on stdio, or an SSE stream on Streamable HTTP. The client answers with a response to that request:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "sampling/createMessage",
  "params": { "messages": [{ "role": "user", "content": { "type": "text", "text": "What is the capital of France?" } }],
              "systemPrompt": "You are a helpful assistant.", "maxTokens": 100 } }
```

In 2026-07-28 that no longer exists. The transports overview puts it bluntly: "servers do not initiate JSON-RPC requests and clients do not send JSON-RPC responses." Instead the server ends its answer to `tools/call` (or `resources/read`, or `prompts/get`, the only three requests that may carry it) with `resultType: "input_required"`. The sampling request sits inside it, keyed by a name the server chooses, without `jsonrpc` or `id`:

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "resultType": "input_required",
    "inputRequests": { "capital_of_france": { "method": "sampling/createMessage",
        "params": { "messages": [{ "role": "user", "content": { "type": "text", "text": "What is the capital of France?" } }],
                    "maxTokens": 100 } } },
    "requestState": "AEAD-protected blob" } }
```

The client runs the completion, then sends `tools/call` again with a new id, the same arguments, `inputResponses` keyed the same way (each value a `CreateMessageResult`: `role`, `content`, `model`, `stopReason`) and the `requestState` exactly as received. The Multi Round-Trip Requests (MRTR) page explains the point: the retry carries everything, so "the server processing the retry does not need any information beyond what is directly present in the retry request." No session, no sticky routing, no open stream while a person reviews the prompt.

## Fields worth knowing

- **`maxTokens`** is required, and the 2026-07-28 text says "The client **MUST** respect the `maxTokens` parameter."
- **`modelPreferences`** only advises. The client picks the model and returns its name in `model`.
- **`systemPrompt`, `includeContext`, `temperature`, `stopSequences`, `metadata`**: the client MAY modify or ignore them. For the first two, the 2026-07-28 text says it may do so "without communicating this to the server". A server cannot assume its system prompt was used.
- **`stopReason`** in the result: `endTurn`, `stopSequence`, `maxTokens` or `toolUse`, a list the specification calls non-exhaustive.
- **Messages are not kept.** The 2026-07-28 page says the list of messages "**SHOULD NOT** be retained between separate requests."
- **Tools.** With `sampling.tools` declared, a server may pass `tools` and `toolChoice`. The 2026-07-28 text says these tools are "scoped to the sampling request" and "don't need to correspond to registered tools". The server runs any tool the model asks for and sends a new sampling request with the results. A user message with tool results must contain only tool results, every `tool_use` id must have a matching result, and "Both parties **SHOULD** implement iteration limits for tool loops."

The lines on retention, ignored fields and `maxTokens` are new in 2026-07-28.

## `includeContext`: deprecated twice over

`includeContext` asks the client to attach context to the prompt: `"none"`, `"thisServer"` or `"allServers"`. The 2025-11-25 page called the last two values "soft-deprecated". 2026-07-28 reclassifies them as Deprecated under SEP-2596, and they "will be removed no later than the Sampling feature itself". The Sampling page says servers "**SHOULD** avoid using these values (e.g. can just omit `includeContext` since it defaults to `"none"`)", and SHOULD NOT use them unless the client declares `sampling.context`. The changelog puts it as "Omit the field or use `"none"`".

The specification's own example shows the risk. A client may ignore the field, for instance when "respecting this field in a particular request would require sharing sensitive information with a server". `"allServers"` would let one server read context that came from others.

## Human review

The rule has been the same since 2024-11-05: "there **SHOULD** always be a human in the loop with the ability to deny sampling requests." Applications SHOULD make requests easy to review, let users "view and edit prompts before sending", and present responses for review before they go back to the server. The security considerations add user approval controls, content validation by both sides and rate limiting.

MRTR changes where that review sits, not what it is. The client can hold the input request while a person reads it, then retry or not. The server "**MUST NOT** assume that clients will fulfill the `inputRequests` or retry the original request." And because `requestState` passes through the client, the server MUST treat it as "attacker-controlled input" and protect its integrity when it influences authorisation, resource access or business logic. The MRTR page says servers SHOULD bind it to the authenticated user, a short expiry and the originating request. See [human in the loop](/learn/agents/human-in-the-loop) for review patterns in general.

## A round trip in code

The file below plays both sides of a 2026-07-28 sampling round trip in plain JavaScript (Node.js 24, no packages, no network). The server's `summarize` tool asks for a completion and signs its `requestState` with an HMAC bound to the tool, a digest of the arguments and a 60-second expiry. The client shows each request and response to a review function, answers with a stub model, and retries. Run it with `node mrtr-sampling.mjs`. The stub returns a fixed sentence; it is not a real model's output.

```js
// mrtr-sampling.mjs: a 2026-07-28 sampling round trip, both sides in one file.
// No SDK, no network, no key. The "model" is a stub that returns fixed text.
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

// ---------- server side ----------
const KEY = 'server-only-secret';
const sign = (payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', KEY).update(body).digest('base64url')}`;
};
function verify(state) {
  const [body, mac] = String(state).split('.');
  const good = createHmac('sha256', KEY).update(body ?? '').digest('base64url');
  if (!mac || mac.length !== good.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  return JSON.parse(Buffer.from(body, 'base64url').toString());
}
const digest = (args) => createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16);

function handleToolsCall(params) {
  const { name, arguments: args, inputResponses, requestState, _meta } = params;
  if (name !== 'summarize') throw new Error('unknown tool');
  const answer = inputResponses?.summary;
  if (!answer) {
    // MUST NOT ask for sampling unless the client declared it on this request.
    if (!_meta['io.modelcontextprotocol/clientCapabilities']?.sampling) {
      return { resultType: 'complete', isError: true, content: [{ type: 'text', text: 'This tool needs sampling.' }] };
    }
    return {
      resultType: 'input_required',
      inputRequests: {
        summary: {
          method: 'sampling/createMessage',
          params: {
            messages: [{ role: 'user', content: { type: 'text', text: `Summarise in one line:\n${args.text}` } }],
            modelPreferences: { hints: [{ name: 'small' }], costPriority: 0.9 },
            maxTokens: 60
          }
        }
      },
      // Bind the state to this tool, these arguments and a short expiry.
      requestState: sign({ tool: name, args: digest(args), exp: Date.now() + 60_000 })
    };
  }
  const state = verify(requestState);
  if (!state || state.tool !== name || state.args !== digest(args) || state.exp < Date.now()) {
    throw new Error('requestState failed verification');
  }
  return { resultType: 'complete', content: [{ type: 'text', text: `Summary: ${answer.content.text}` }] };
}

// ---------- client side ----------
let nextId = 1;
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
               'io.modelcontextprotocol/clientCapabilities': { sampling: {} } };

async function stubModel(params) {
  return { role: 'assistant', content: { type: 'text', text: 'Rain on Tuesday, sun after.' },
           model: 'stub-small-1', stopReason: 'endTurn' };
}

async function callTool(name, args, review, tamper = false) {
  let params = { name, arguments: args, _meta: meta };
  for (let round = 1; round <= 3; round++) {
    const id = nextId++; // every retry is a new request with a new id
    const result = handleToolsCall(structuredClone(params));
    console.log(`round ${round}, id ${id}: resultType=${result.resultType}`);
    if (result.resultType === 'complete') return result.content[0].text;
    const inputResponses = {};
    for (const [key, req] of Object.entries(result.inputRequests ?? {})) {
      if (req.method !== 'sampling/createMessage') throw new Error(`cannot answer ${req.method}`);
      if (!review('request', req.params)) return 'stopped: the user declined the request';
      const reply = await stubModel(req.params);
      if (!review('response', reply)) return 'stopped: the user declined the response';
      inputResponses[key] = reply;
    }
    const requestState = tamper ? result.requestState.replace(/^./, 'x') : result.requestState;
    params = { name, arguments: args, inputResponses, requestState, _meta: meta };
  }
  return 'stopped: too many rounds';
}

const text = 'Forecast: heavy rain Tuesday, then three dry and sunny days.';
const approveSmall = (stage, x) => stage === 'response' || x.maxTokens <= 100;
console.log(await callTool('summarize', { text }, approveSmall));
console.log(await callTool('summarize', { text }, () => false));
console.log(await callTool('summarize', { text }, approveSmall, true).catch((e) => `error: ${e.message}`));
```

It prints:

```text
round 1, id 1: resultType=input_required
round 2, id 2: resultType=complete
Summary: Rain on Tuesday, sun after.
round 1, id 3: resultType=input_required
stopped: the user declined the request
round 1, id 4: resultType=input_required
error: requestState failed verification
```

What to notice:

- **Two requests, two ids.** The first `tools/call` ends with `input_required`; the retry with id 2 completes. The server kept nothing between them.
- **Declining is just not retrying.** The second call stops at the client. Nothing is sent back, which matches the 2026-07-28 error handling: the server "is not waiting for a response".
- **A tampered `requestState` fails.** The third call changes one character and the server refuses it. A real server would answer with a JSON-RPC error; this file throws to keep it short.
- **The review sees the prompt and the cap.** This reviewer approves only requests with `maxTokens` of 100 or less. A real client would show the text to a person.

## What to build instead

The specification's suggested migration is direct: the server calls a model provider's API itself. That means the server holds its own credential, its operator pays for the tokens, and the server chooses the model. It also means the server's prompts no longer pass through the client's review, so review and limits become the server operator's job.

Two other designs can remove the model call from the server altogether. They are design choices, not migrations the specification names:

- **Return the material, not the summary.** A tool that returned a model-written summary can return the source text or structured data instead. The agent that called the tool already has a model and can summarise in its own loop, under its own limits.
- **Offer a prompt.** If the server's value is a well-made instruction, expose it as an MCP prompt that the host runs with its own model ([tools, resources and prompts](/learn/mcp/tools-resources-prompts)).

If what the server needed was an answer from a person, not a model, that is <Term id="elicitation">elicitation</Term>, which 2026-07-28 does not deprecate.

## In L2M

L2M is an <Term id="mcp-client">MCP client</Term> that still answers sampling requests, off by default and governed per server ([sampling settings](/product/mcp-server-registry#sampling-a-server-asks-the-model-for-a-completion)). With a 2026-07-28 server, it answers sampling entries in an `input_required` result under the same rules as a 2025-era request, and sends the call again with the answers and the `requestState` exactly as received. A call fails after `MCP_CLIENT_MRTR_MAX_ROUNDS` rounds (5 by default). A sampling request L2M refuses ends the call with an error, since an `input_required` round has no per-request error answer. Traces record only the `requestState`'s length and hash. When a call can sample, L2M declares `sampling` without `sampling.tools`, so servers may not send it tool-enabled requests ([MCP 2026-07-28 support](/product/mcp-2026-07-28)).

## Further reading

- [MCP specification 2026-07-28: Sampling](https://modelcontextprotocol.io/specification/2026-07-28/client/sampling) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Multi Round-Trip Requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and [Deprecated features](https://modelcontextprotocol.io/specification/2026-07-28/deprecated) (modelcontextprotocol.io)
- [Feature lifecycle and deprecation](https://modelcontextprotocol.io/community/feature-lifecycle) (modelcontextprotocol.io)
- [MCP specification 2025-11-25: Sampling](https://modelcontextprotocol.io/specification/2025-11-25/client/sampling) (modelcontextprotocol.io)
- Related guides: [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities), [Tools, resources and prompts](/learn/mcp/tools-resources-prompts), [MCP transports](/learn/mcp/transports), [Human in the loop](/learn/agents/human-in-the-loop), [MCP roots explained](/learn/mcp/mcp-roots-explained)
